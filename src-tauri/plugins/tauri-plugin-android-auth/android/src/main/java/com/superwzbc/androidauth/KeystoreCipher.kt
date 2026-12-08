package com.superwzbc.androidauth

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 基于 AndroidKeyStore 的本地 AES-256-GCM 加解密器。
 * 密钥由系统硬件级 Keystore（TEE/StrongBox）保护，不可导出且不随备份迁移。
 *
 * 密文二进制格式：
 * [1 字节版本号 0x01][12 字节 GCM IV][密文 + 16 字节 GCM Auth Tag]
 */
object KeystoreCipher {
    private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val KEY_ALIAS = "superwzbc_vault_aes_gcm_v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val FORMAT_VERSION: Byte = 0x01
    private const val IV_LENGTH_BYTES = 12
    private const val TAG_LENGTH_BITS = 128
    private const val MIN_SEALED_LENGTH = 1 + IV_LENGTH_BYTES + (TAG_LENGTH_BITS / 8)

    @Synchronized
    fun protect(plain: ByteArray): ByteArray {
        val secretKey = getOrCreateSecretKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)
        val iv = cipher.iv
        require(iv.size == IV_LENGTH_BYTES) {
            "Unexpected GCM IV length: ${iv.size}"
        }
        val encrypted = cipher.doFinal(plain)
        val output = ByteArray(1 + iv.size + encrypted.size)
        output[0] = FORMAT_VERSION
        System.arraycopy(iv, 0, output, 1, iv.size)
        System.arraycopy(encrypted, 0, output, 1 + iv.size, encrypted.size)
        return output
    }

    @Synchronized
    fun unprotect(sealed: ByteArray): ByteArray {
        require(sealed.size >= MIN_SEALED_LENGTH) {
            "加密会话数据长度非法"
        }
        require(sealed[0] == FORMAT_VERSION) {
            "不支持的会话密文版本：${sealed[0]}"
        }
        val secretKey = loadExistingSecretKey()
            ?: throw IllegalStateException("AndroidKeyStore 密钥不存在或已重置，请重新授权登录")

        val iv = sealed.copyOfRange(1, 1 + IV_LENGTH_BYTES)
        val ciphertext = sealed.copyOfRange(1 + IV_LENGTH_BYTES, sealed.size)

        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(TAG_LENGTH_BITS, iv))
        return cipher.doFinal(ciphertext)
    }

    private fun loadExistingSecretKey(): SecretKey? {
        val keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val entry = keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
        return entry?.secretKey
    }

    private fun getOrCreateSecretKey(): SecretKey {
        loadExistingSecretKey()?.let { return it }

        val keyGenerator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            KEYSTORE_PROVIDER
        )
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        keyGenerator.init(spec)
        return keyGenerator.generateKey()
    }
}
