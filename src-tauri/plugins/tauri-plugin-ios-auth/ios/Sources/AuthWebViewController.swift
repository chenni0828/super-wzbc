import Foundation
import UIKit
import WebKit

struct IosCookieItemPayload: Encodable {
  let name: String
  let value: String
  let domain: String
  let path: String
  let secure: Bool
  let httpOnly: Bool
}

/// iOS 原生全屏模态授权与校内页 WKWebView 控制器：
/// - 顶部栏展示实时状态标题，支持关闭、网页后退、刷新及细加载进度条；
/// - 完整拦截 target="_blank" / window.open 校内与学习通新窗口；
/// - 通过 KVO 实时同步 SPA Hash 路由 URL（如 `#/Student`、`#/ManageCenter`）；
/// - 支持调起微信 / 企业微信 / 钉钉 / 学习通等第三方登录 URL Scheme；
/// - Cookie 直接通过 WKHTTPCookieStore 读取，完整保留 HttpOnly / Secure / Domain / Path。
final class AuthWebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
  private let initialTitle: String
  private let initialUrl: String
  private let clearBrowsingData: Bool
  private let interceptHosts: [String]
  private let onClosed: () -> Void

  private let stateLock = NSLock()
  private var _isAlive = true
  private var _currentUrl: String
  private var destroyed = false

  private let toolbarView = UIView()
  private let titleLabel = UILabel()
  private let progressView = UIProgressView(progressViewStyle: .bar)
  private let dividerView = UIView()
  private var webView: WKWebView!

  private var urlObservation: NSKeyValueObservation?
  private var progressObservation: NSKeyValueObservation?

  var isAlive: Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return _isAlive
  }

  var currentUrl: String {
    stateLock.lock()
    defer { stateLock.unlock() }
    return _currentUrl
  }

  init(
    initialTitle: String,
    initialUrl: String,
    clearBrowsingData: Bool,
    interceptHosts: [String],
    onClosed: @escaping () -> Void
  ) {
    self.initialTitle = initialTitle
    self.initialUrl = initialUrl
    self.clearBrowsingData = clearBrowsingData
    self.interceptHosts = interceptHosts
    self.onClosed = onClosed
    self._currentUrl = initialUrl
    super.init(nibName: nil, bundle: nil)
    self.modalPresentationStyle = .fullScreen
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    setupUI()
    startInitialLoad()
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    if isBeingDismissed || presentingViewController == nil {
      cleanup()
    }
  }

  deinit {
    cleanup()
  }

  func navigate(to urlString: String) {
    guard !destroyed, isAlive, let url = URL(string: urlString) else { return }
    setCurrentUrl(urlString)
    webView.load(URLRequest(url: url))
  }

  func updateTitle(_ title: String) {
    guard !destroyed, isAlive else { return }
    titleLabel.text = title
  }

  func close() {
    guard !destroyed else { return }
    if presentingViewController != nil {
      dismiss(animated: true) { [weak self] in
        self?.cleanup()
      }
    } else {
      cleanup()
    }
  }

  func readCookies(
    for urlStrings: [String],
    completion: @escaping ([String: [IosCookieItemPayload]]) -> Void
  ) {
    guard !destroyed, isAlive, !urlStrings.isEmpty else {
      completion([:])
      return
    }
    let cookieStore = webView.configuration.websiteDataStore.httpCookieStore
    cookieStore.getAllCookies { cookies in
      let now = Date()
      var result: [String: [IosCookieItemPayload]] = [:]

      for rawUrl in urlStrings {
        guard let url = URL(string: rawUrl), let host = url.host?.lowercased(), !host.isEmpty else {
          continue
        }
        let reqPath = url.path.isEmpty ? "/" : url.path
        let isHttps = url.scheme?.lowercased() == "https"
        var matched: [IosCookieItemPayload] = []

        for cookie in cookies {
          if let exp = cookie.expiresDate, exp < now {
            continue
          }
          if cookie.isSecure && !isHttps {
            continue
          }
          if !Self.domainMatches(host: host, cookieDomain: cookie.domain) {
            continue
          }
          if !Self.pathMatches(reqPath: reqPath, cookiePath: cookie.path) {
            continue
          }
          matched.append(
            IosCookieItemPayload(
              name: cookie.name,
              value: cookie.value,
              domain: cookie.domain.isEmpty ? host : cookie.domain,
              path: cookie.path.isEmpty ? "/" : cookie.path,
              secure: cookie.isSecure,
              httpOnly: cookie.isHTTPOnly
            )
          )
        }

        if !matched.isEmpty {
          result[rawUrl] = matched
        }
      }

      completion(result)
    }
  }

  private func setupUI() {
    view.backgroundColor = .systemBackground

    toolbarView.translatesAutoresizingMaskIntoConstraints = false
    toolbarView.backgroundColor = .systemBackground

    let closeBtn = createIconButton(symbol: "✕", accessibilityLabel: "关闭授权页")
    closeBtn.addTarget(self, action: #selector(handleCloseTapped), for: .touchUpInside)

    let backBtn = createIconButton(symbol: "←", accessibilityLabel: "返回上一页")
    backBtn.addTarget(self, action: #selector(handleBackTapped), for: .touchUpInside)

    let reloadBtn = createIconButton(symbol: "↻", accessibilityLabel: "刷新页面")
    reloadBtn.addTarget(self, action: #selector(handleReloadTapped), for: .touchUpInside)

    titleLabel.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.text = initialTitle
    titleLabel.textColor = .label
    titleLabel.font = .systemFont(ofSize: 14, weight: .semibold)
    titleLabel.lineBreakMode = .byTruncatingTail
    titleLabel.numberOfLines = 1
    titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    titleLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

    let stack = UIStackView(arrangedSubviews: [closeBtn, backBtn, titleLabel, reloadBtn])
    stack.translatesAutoresizingMaskIntoConstraints = false
    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = 4
    toolbarView.addSubview(stack)

    progressView.translatesAutoresizingMaskIntoConstraints = false
    progressView.isHidden = true
    progressView.progress = 0
    progressView.trackTintColor = .clear
    progressView.progressTintColor = .label

    dividerView.translatesAutoresizingMaskIntoConstraints = false
    dividerView.backgroundColor = .separator

    let config = WKWebViewConfiguration()
    config.websiteDataStore = .default()
    if #available(iOS 14.0, *) {
      config.defaultWebpagePreferences.allowsContentJavaScript = true
    } else {
      config.preferences.javaScriptEnabled = true
    }
    config.preferences.javaScriptCanOpenWindowsAutomatically = true
    config.allowsInlineMediaPlayback = true

    webView = WKWebView(frame: .zero, configuration: config)
    webView.translatesAutoresizingMaskIntoConstraints = false
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.allowsBackForwardNavigationGestures = true
    webView.backgroundColor = .systemBackground
    webView.scrollView.backgroundColor = .systemBackground

    view.addSubview(toolbarView)
    view.addSubview(progressView)
    view.addSubview(dividerView)
    view.addSubview(webView)

    let safeArea = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      toolbarView.topAnchor.constraint(equalTo: safeArea.topAnchor),
      toolbarView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      toolbarView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      toolbarView.heightAnchor.constraint(equalToConstant: 48),

      stack.topAnchor.constraint(equalTo: toolbarView.topAnchor, constant: 4),
      stack.bottomAnchor.constraint(equalTo: toolbarView.bottomAnchor, constant: -4),
      stack.leadingAnchor.constraint(equalTo: toolbarView.leadingAnchor, constant: 8),
      stack.trailingAnchor.constraint(equalTo: toolbarView.trailingAnchor, constant: -8),

      progressView.topAnchor.constraint(equalTo: toolbarView.bottomAnchor),
      progressView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      progressView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      progressView.heightAnchor.constraint(equalToConstant: 2),

      dividerView.topAnchor.constraint(equalTo: progressView.bottomAnchor),
      dividerView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      dividerView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      dividerView.heightAnchor.constraint(equalToConstant: 0.5),

      webView.topAnchor.constraint(equalTo: dividerView.bottomAnchor),
      webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])

    urlObservation = webView.observe(\.url, options: [.new]) { [weak self] view, _ in
      guard let self = self, let urlStr = view.url?.absoluteString, !urlStr.isEmpty else {
        return
      }
      self.setCurrentUrl(urlStr)
    }

    progressObservation = webView.observe(\.estimatedProgress, options: [.new]) { [weak self] view, _ in
      guard let self = self, !self.destroyed else { return }
      let progress = Float(view.estimatedProgress)
      DispatchQueue.main.async {
        if progress > 0 && progress < 1 {
          self.progressView.isHidden = false
          self.progressView.setProgress(progress, animated: true)
        } else {
          self.progressView.isHidden = true
          self.progressView.setProgress(0, animated: false)
        }
      }
    }
  }

  private func startInitialLoad() {
    guard let url = URL(string: initialUrl) else { return }
    if clearBrowsingData {
      let store = WKWebsiteDataStore.default()
      let allTypes = WKWebsiteDataStore.allWebsiteDataTypes()
      store.removeData(ofTypes: allTypes, modifiedSince: .distantPast) { [weak self] in
        DispatchQueue.main.async {
          guard let self = self, !self.destroyed, self.isAlive else { return }
          self.setCurrentUrl(self.initialUrl)
          self.webView.load(URLRequest(url: url))
        }
      }
    } else {
      setCurrentUrl(initialUrl)
      webView.load(URLRequest(url: url))
    }
  }

  private func createIconButton(symbol: String, accessibilityLabel: String) -> UIButton {
    let button = UIButton(type: .system)
    button.translatesAutoresizingMaskIntoConstraints = false
    button.setTitle(symbol, for: .normal)
    button.setTitleColor(.label, for: .normal)
    button.titleLabel?.font = .systemFont(ofSize: 17, weight: .medium)
    button.accessibilityLabel = accessibilityLabel
    NSLayoutConstraint.activate([
      button.widthAnchor.constraint(equalToConstant: 40),
      button.heightAnchor.constraint(equalToConstant: 40),
    ])
    return button
  }

  @objc private func handleCloseTapped() {
    close()
  }

  @objc private func handleBackTapped() {
    if !destroyed && webView.canGoBack {
      webView.goBack()
    } else {
      close()
    }
  }

  @objc private func handleReloadTapped() {
    if !destroyed {
      webView.reload()
    }
  }

  private func setCurrentUrl(_ url: String) {
    stateLock.lock()
    _currentUrl = url
    stateLock.unlock()
  }

  private func shouldInterceptInApp(_ url: URL) -> Bool {
    guard let host = url.host?.lowercased(), !host.isEmpty else { return false }
    return interceptHosts.contains { allowed in
      let normalized = allowed.trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
        .trimmingCharacters(in: CharacterSet(charactersIn: "."))
      return !normalized.isEmpty && (host == normalized || host.hasSuffix(".\(normalized)"))
    }
  }

  private func handleExternalScheme(_ url: URL) {
    UIApplication.shared.open(url, options: [:]) { [weak self] opened in
      if !opened {
        DispatchQueue.main.async {
          self?.showUnsupportedAppHint()
        }
      }
    }
  }

  private func showUnsupportedAppHint() {
    guard !destroyed, presentedViewController == nil else { return }
    let alert = UIAlertController(
      title: "无法打开第三方客户端",
      message: "未检测到对应客户端，请直接使用账号密码继续登录。",
      preferredStyle: .alert
    )
    alert.addAction(UIAlertAction(title: "知道了", style: .default))
    present(alert, animated: true)
  }

  private func cleanup() {
    if destroyed { return }
    destroyed = true
    stateLock.lock()
    _isAlive = false
    stateLock.unlock()

    urlObservation?.invalidate()
    urlObservation = nil
    progressObservation?.invalidate()
    progressObservation = nil

    if let wv = webView {
      wv.stopLoading()
      wv.navigationDelegate = nil
      wv.uiDelegate = nil
    }
    onClosed()
  }

  // MARK: - WKNavigationDelegate

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.allow)
      return
    }
    let scheme = url.scheme?.lowercased() ?? ""
    if scheme == "http" || scheme == "https" {
      if navigationAction.targetFrame == nil {
        if shouldInterceptInApp(url) {
          setCurrentUrl(url.absoluteString)
          webView.load(navigationAction.request)
        } else {
          UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        decisionHandler(.cancel)
        return
      }
      if navigationAction.targetFrame?.isMainFrame == true {
        setCurrentUrl(url.absoluteString)
      }
      decisionHandler(.allow)
      return
    }

    if scheme == "about" || scheme == "javascript" || scheme == "data" || scheme == "blob" {
      decisionHandler(.allow)
      return
    }

    handleExternalScheme(url)
    decisionHandler(.cancel)
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    if let url = webView.url?.absoluteString, !url.isEmpty {
      setCurrentUrl(url)
    }
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    if let url = webView.url?.absoluteString, !url.isEmpty {
      setCurrentUrl(url)
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    if let url = webView.url?.absoluteString, !url.isEmpty {
      setCurrentUrl(url)
    }
  }

  // MARK: - WKUIDelegate

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url {
      let scheme = url.scheme?.lowercased() ?? ""
      if scheme == "http" || scheme == "https" {
        if shouldInterceptInApp(url) {
          setCurrentUrl(url.absoluteString)
          webView.load(navigationAction.request)
        } else {
          UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
      } else {
        handleExternalScheme(url)
      }
    }
    return nil
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping () -> Void
  ) {
    guard !destroyed, presentedViewController == nil else {
      completionHandler()
      return
    }
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler() })
    present(alert, animated: true)
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (Bool) -> Void
  ) {
    guard !destroyed, presentedViewController == nil else {
      completionHandler(false)
      return
    }
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
    alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
    present(alert, animated: true)
  }

  // MARK: - Cookie Matching Helpers

  private static func domainMatches(host: String, cookieDomain: String) -> Bool {
    let trimmed = cookieDomain
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
      .trimmingCharacters(in: CharacterSet(charactersIn: "."))
    if trimmed.isEmpty {
      return true
    }
    return host == trimmed || host.hasSuffix(".\(trimmed)")
  }

  private static func pathMatches(reqPath: String, cookiePath: String) -> Bool {
    let normalized = cookiePath.isEmpty ? "/" : cookiePath
    if normalized == "/" {
      return true
    }
    if reqPath == normalized {
      return true
    }
    guard reqPath.hasPrefix(normalized) else {
      return false
    }
    if normalized.hasSuffix("/") {
      return true
    }
    let nextIdx = reqPath.index(reqPath.startIndex, offsetBy: normalized.count)
    return nextIdx < reqPath.endIndex && reqPath[nextIdx] == "/"
  }
}
