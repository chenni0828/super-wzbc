import CryptoKit
import Foundation
import Security

/// 基于 iOS Keychain + CryptoKit AES-256-GCM 的本地字节级加解密器。
/// - 密钥仅保存在当前应用的默认 Keychain 容器（不显式设置 kSecAttrAccessGroup，
///   兼容个人免费 Apple ID / Sideloadly / AltStore / SideStore 重签场景，避免 -34018 权限错误）；
/// - 设为 ThisDeviceOnly，不随 iCloud 钥匙串或设备备份迁移；
/// - 密文二进制格式与 Android KeystoreCipher 保持一致：
///   [1 字节版本号 0x01][12 字节 GCM Nonce][密文 + 16 字节 GCM Auth Tag]
enum KeychainCipherError: LocalizedError {
  case invalidSealedLength
  case unsupportedVersion(UInt8)
  case keyNotFound
  case keychainFailure(OSStatus, String)
  case randomGenerationFailed(OSStatus)
  case invalidKeyLength

  var errorDescription: String? {
    switch self {
    case .invalidSealedLength:
      return "加密会话数据长度非法"
    case .unsupportedVersion(let version):
      return "不支持的会话密文版本：\(version)"
    case .keyNotFound:
      return "iOS Keychain 密钥不存在或已重置（如更换签名账号），请重新授权登录"
    case .keychainFailure(let status, let action):
      if status == errSecMissingEntitlement {
        return "iOS Keychain \(action)失败（errSecMissingEntitlement -34018），请检查侧载签名配置后重试"
      }
      return "iOS Keychain \(action)失败（OSStatus \(status)）"
    case .randomGenerationFailed(let status):
      return "生成安全随机密钥失败（OSStatus \(status)）"
    case .invalidKeyLength:
      return "iOS Keychain 中保存的密钥长度异常，请清除数据后重新登录"
    }
  }
}

enum KeychainCipher {
  private static let service = "com.superwzbc.app.vault"
  private static let account = "superwzbc_vault_aes_gcm_v1"
  private static let formatVersion: UInt8 = 0x01
  private static let nonceLength = 12
  private static let tagLength = 16
  private static let keyLength = 32
  private static let minSealedLength = 1 + nonceLength + tagLength
  private static let lock = NSLock()

  static func protect(_ plain: Data) throws -> Data {
    lock.lock()
    defer { lock.unlock() }

    let key = try getOrCreateSecretKey()
    let nonce = AES.GCM.Nonce()
    let sealedBox = try AES.GCM.seal(plain, using: key, nonce: nonce)

    var output = Data(capacity: 1 + nonceLength + sealedBox.ciphertext.count + tagLength)
    output.append(formatVersion)
    output.append(contentsOf: nonce)
    output.append(sealedBox.ciphertext)
    output.append(sealedBox.tag)
    return output
  }

  static func unprotect(_ sealed: Data) throws -> Data {
    lock.lock()
    defer { lock.unlock() }

    guard sealed.count >= minSealedLength else {
      throw KeychainCipherError.invalidSealedLength
    }
    let version = sealed[sealed.startIndex]
    guard version == formatVersion else {
      throw KeychainCipherError.unsupportedVersion(version)
    }
    guard let key = try loadExistingSecretKey() else {
      throw KeychainCipherError.keyNotFound
    }

    let nonceStart = sealed.index(after: sealed.startIndex)
    let nonceEnd = sealed.index(nonceStart, offsetBy: nonceLength)
    let tagStart = sealed.index(sealed.endIndex, offsetBy: -tagLength)

    let nonceData = sealed[nonceStart..<nonceEnd]
    let ciphertext = sealed[nonceEnd..<tagStart]
    let tag = sealed[tagStart..<sealed.endIndex]

    let nonce = try AES.GCM.Nonce(data: nonceData)
    let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
    return try AES.GCM.open(box, using: key)
  }

  private static func loadExistingSecretKey() throws -> SymmetricKey? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound {
      return nil
    }
    guard status == errSecSuccess else {
      throw KeychainCipherError.keychainFailure(status, "读取密钥")
    }
    guard let rawData = item as? Data, rawData.count == keyLength else {
      throw KeychainCipherError.invalidKeyLength
    }
    return SymmetricKey(data: rawData)
  }

  private static func getOrCreateSecretKey() throws -> SymmetricKey {
    if let existing = try loadExistingSecretKey() {
      return existing
    }

    var rawKey = Data(count: keyLength)
    let randStatus = rawKey.withUnsafeMutableBytes { buf -> OSStatus in
      guard let base = buf.baseAddress else {
        return errSecParam
      }
      return SecRandomCopyBytes(kSecRandomDefault, keyLength, base)
    }
    guard randStatus == errSecSuccess else {
      throw KeychainCipherError.randomGenerationFailed(randStatus)
    }

    let addQuery: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      kSecValueData as String: rawKey,
    ]
    let status = SecItemAdd(addQuery as CFDictionary, nil)
    if status == errSecDuplicateItem {
      if let existing = try loadExistingSecretKey() {
        return existing
      }
    }
    guard status == errSecSuccess else {
      throw KeychainCipherError.keychainFailure(status, "写入密钥")
    }
    return SymmetricKey(data: rawKey)
  }
}
