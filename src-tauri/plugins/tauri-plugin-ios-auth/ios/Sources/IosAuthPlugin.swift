import Foundation
import SwiftRs
import Tauri
import UIKit
import WebKit

private struct OpenAuthSessionArgs: Decodable {
  let title: String
  let url: String
  let clearBrowsingData: Bool
  let interceptHosts: [String]
}

private struct PollAuthSessionArgs: Decodable {
  let urls: [String]
}

private struct PollAuthSessionResponse: Encodable {
  let alive: Bool
  let currentUrl: String
  let cookiesByUrl: [String: [IosCookieItemPayload]]
}

private struct NavigateAuthSessionArgs: Decodable {
  let url: String
}

private struct SetAuthTitleArgs: Decodable {
  let title: String
}

private struct BytesArgs: Decodable {
  let dataBase64: String
}

private struct BytesResponse: Encodable {
  let dataBase64: String
}

private struct SetSystemBarsThemeArgs: Decodable {
  let dark: Bool
}

private struct ShareFileArgs: Decodable {
  let filePath: String
  let mimeType: String
  let title: String
}

private struct SafeAreaInsetsResponse: Encodable {
  let top: Double
  let right: Double
  let bottom: Double
  let left: Double
}

class IosAuthPlugin: Plugin {
  private weak var hostWebView: WKWebView?
  private var activeController: AuthWebViewController?

  @objc public override func load(webview: WKWebView) {
    super.load(webview: webview)
    self.hostWebView = webview
    DispatchQueue.main.async { [weak self, weak webview] in
      guard let webview = webview else { return }
      // 禁用 WKWebView 原生边缘侧滑历史，避免与应用内返回栈及课表横向手势冲突
      webview.allowsBackForwardNavigationGestures = false
      self?.pushSafeAreaInsetsToWebView(webview)
    }
  }

  private func activeKeyWindow() -> UIWindow? {
    if let window = hostWebView?.window {
      return window
    }
    if let window = manager.viewController?.viewIfLoaded?.window {
      return window
    }
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    if let keyWin = scenes.flatMap({ $0.windows }).first(where: { $0.isKeyWindow }) {
      return keyWin
    }
    return scenes.flatMap({ $0.windows }).first
  }

  private func readSafeAreaInsetsPt() -> SafeAreaInsetsResponse {
    guard let insets = activeKeyWindow()?.safeAreaInsets else {
      return SafeAreaInsetsResponse(top: 0, right: 0, bottom: 0, left: 0)
    }
    return SafeAreaInsetsResponse(
      top: max(0, Double(insets.top)),
      right: max(0, Double(insets.right)),
      bottom: max(0, Double(insets.bottom)),
      left: max(0, Double(insets.left))
    )
  }

  private func pushSafeAreaInsetsToWebView(_ webView: WKWebView) {
    let insets = readSafeAreaInsetsPt()
    let top = String(format: "%.2f", insets.top)
    let right = String(format: "%.2f", insets.right)
    let bottom = String(format: "%.2f", insets.bottom)
    let left = String(format: "%.2f", insets.left)
    let js =
      "(function(){var s=document.documentElement&&document.documentElement.style;if(!s)return;"
      + "s.setProperty('--native-safe-top','\(top)px');"
      + "s.setProperty('--native-safe-right','\(right)px');"
      + "s.setProperty('--native-safe-bottom','\(bottom)px');"
      + "s.setProperty('--native-safe-left','\(left)px');})();"
    webView.evaluateJavaScript(js, completionHandler: nil)
  }

  private func resolvePresenter(for invoke: Invoke) -> UIViewController? {
    if let presenter = invoke.presentingViewController() {
      return presenter
    }
    guard var controller = manager.viewController ?? activeKeyWindow()?.rootViewController else {
      return nil
    }
    while let presented = controller.presentedViewController, !presented.isBeingDismissed {
      controller = presented
    }
    return controller
  }

  @objc public func getSafeAreaInsets(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve(SafeAreaInsetsResponse(top: 0, right: 0, bottom: 0, left: 0))
        return
      }
      let insets = self.readSafeAreaInsetsPt()
      if let wv = self.hostWebView {
        self.pushSafeAreaInsetsToWebView(wv)
      }
      invoke.resolve(insets)
    }
  }

  @objc public func setSystemBarsTheme(_ invoke: Invoke) {
    let args: SetSystemBarsThemeArgs
    do {
      args = try invoke.parseArgs(SetSystemBarsThemeArgs.self)
    } catch {
      invoke.reject("解析系统栏主题参数失败：\(error.localizedDescription)")
      return
    }

    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      let style: UIUserInterfaceStyle = args.dark ? .dark : .light
      let bgColor: UIColor = args.dark ? .black : .white
      if let window = self.activeKeyWindow() {
        window.overrideUserInterfaceStyle = style
        window.backgroundColor = bgColor
      }
      if let wv = self.hostWebView {
        wv.backgroundColor = bgColor
        wv.scrollView.backgroundColor = bgColor
      }
      self.activeController?.overrideUserInterfaceStyle = style
      invoke.resolve()
    }
  }

  @objc public func openAuthSession(_ invoke: Invoke) {
    let args: OpenAuthSessionArgs
    do {
      args = try invoke.parseArgs(OpenAuthSessionArgs.self)
    } catch {
      invoke.reject("解析授权弹窗参数失败：\(error.localizedDescription)")
      return
    }

    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.reject("iOS 授权插件实例已释放")
        return
      }

      let presentNewController = {
        guard let presenter = self.resolvePresenter(for: invoke) else {
          invoke.reject("当前 iOS 视图控制器未就绪，无法启动授权窗口")
          return
        }
        weak var createdRef: AuthWebViewController?
        let controller = AuthWebViewController(
          initialTitle: args.title,
          initialUrl: args.url,
          clearBrowsingData: args.clearBrowsingData,
          interceptHosts: args.interceptHosts
        ) { [weak self] in
          if let self = self, let ref = createdRef, self.activeController === ref {
            self.activeController = nil
          }
        }
        if let style = self.activeKeyWindow()?.overrideUserInterfaceStyle, style != .unspecified {
          controller.overrideUserInterfaceStyle = style
        }
        createdRef = controller
        self.activeController = controller
        presenter.present(controller, animated: true) {
          invoke.resolve()
        }
      }

      if let existing = self.activeController {
        self.activeController = nil
        if existing.presentingViewController != nil {
          existing.dismiss(animated: false) {
            presentNewController()
          }
        } else {
          existing.close()
          presentNewController()
        }
      } else {
        presentNewController()
      }
    }
  }

  @objc public func pollAuthSession(_ invoke: Invoke) {
    let args: PollAuthSessionArgs
    do {
      args = try invoke.parseArgs(PollAuthSessionArgs.self)
    } catch {
      invoke.reject("解析 Cookie 轮询参数失败：\(error.localizedDescription)")
      return
    }

    DispatchQueue.main.async { [weak self] in
      guard let self = self, let controller = self.activeController, controller.isAlive else {
        invoke.resolve(PollAuthSessionResponse(alive: false, currentUrl: "", cookiesByUrl: [:]))
        return
      }
      let currentUrl = controller.currentUrl
      if args.urls.isEmpty {
        invoke.resolve(
          PollAuthSessionResponse(alive: true, currentUrl: currentUrl, cookiesByUrl: [:])
        )
        return
      }
      controller.readCookies(for: args.urls) { cookiesByUrl in
        invoke.resolve(
          PollAuthSessionResponse(
            alive: controller.isAlive,
            currentUrl: controller.currentUrl,
            cookiesByUrl: cookiesByUrl
          )
        )
      }
    }
  }

  @objc public func navigateAuthSession(_ invoke: Invoke) {
    let args: NavigateAuthSessionArgs
    do {
      args = try invoke.parseArgs(NavigateAuthSessionArgs.self)
    } catch {
      invoke.reject("解析导航参数失败：\(error.localizedDescription)")
      return
    }

    DispatchQueue.main.async { [weak self] in
      self?.activeController?.navigate(to: args.url)
      invoke.resolve()
    }
  }

  @objc public func setAuthTitle(_ invoke: Invoke) {
    let args: SetAuthTitleArgs
    do {
      args = try invoke.parseArgs(SetAuthTitleArgs.self)
    } catch {
      invoke.reject("解析标题参数失败：\(error.localizedDescription)")
      return
    }

    DispatchQueue.main.async { [weak self] in
      self?.activeController?.updateTitle(args.title)
      invoke.resolve()
    }
  }

  @objc public func closeAuthSession(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      let controller = self?.activeController
      self?.activeController = nil
      controller?.close()
      invoke.resolve()
    }
  }

  @objc public func clearWebViewData(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      let controller = self?.activeController
      self?.activeController = nil
      controller?.close()

      let store = WKWebsiteDataStore.default()
      let allTypes = WKWebsiteDataStore.allWebsiteDataTypes()
      store.removeData(ofTypes: allTypes, modifiedSince: .distantPast) {
        invoke.resolve()
      }
    }
  }

  @objc public func protectBytes(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(BytesArgs.self)
      guard let plain = Data(base64Encoded: args.dataBase64) else {
        invoke.reject("待加密会话数据 Base64 格式非法")
        return
      }
      let sealed = try KeychainCipher.protect(plain)
      invoke.resolve(BytesResponse(dataBase64: sealed.base64EncodedString()))
    } catch {
      invoke.reject(error.localizedDescription)
    }
  }

  @objc public func unprotectBytes(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(BytesArgs.self)
      guard let sealed = Data(base64Encoded: args.dataBase64) else {
        invoke.reject("待解密会话数据 Base64 格式非法")
        return
      }
      let plain = try KeychainCipher.unprotect(sealed)
      invoke.resolve(BytesResponse(dataBase64: plain.base64EncodedString()))
    } catch {
      invoke.reject(error.localizedDescription)
    }
  }

  @objc public func shareFile(_ invoke: Invoke) {
    let args: ShareFileArgs
    do {
      args = try invoke.parseArgs(ShareFileArgs.self)
    } catch {
      invoke.reject("解析文件分享参数失败：\(error.localizedDescription)")
      return
    }

    let fileURL = URL(fileURLWithPath: args.filePath)
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDir),
      !isDir.boolValue
    else {
      invoke.reject("待分享的文件不存在")
      return
    }
    let fileSize =
      (try? FileManager.default.attributesOfItem(atPath: fileURL.path)[.size] as? NSNumber)?
      .intValue ?? 0
    guard fileSize > 0 else {
      invoke.reject("待分享的文件为空")
      return
    }

    DispatchQueue.main.async { [weak self] in
      guard let self = self, let presenter = self.resolvePresenter(for: invoke) else {
        invoke.reject("当前 iOS 视图控制器未就绪，无法调起系统分享")
        return
      }

      let activityVC = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
      if let popover = activityVC.popoverPresentationController {
        popover.sourceView = presenter.view
        popover.sourceRect = CGRect(
          x: presenter.view.bounds.midX,
          y: presenter.view.bounds.midY,
          width: 0,
          height: 0
        )
        popover.permittedArrowDirections = []
      }
      presenter.present(activityVC, animated: true) {
        invoke.resolve()
      }
    }
  }
}

@_cdecl("init_plugin_ios_auth")
public func initPlugin() -> Plugin {
  return IosAuthPlugin()
}
