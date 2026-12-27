package dev.relay.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Single encrypted, atomic record: changing the host can never inherit the old token. */
class CredentialStore(context: Context) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "connection.v1"))
    private val alias = "relay.connection.v1"
    private val provider = "AndroidKeyStore"
    private fun keyStore() = KeyStore.getInstance(provider).apply { load(null) }
    private fun cipher() = Cipher.getInstance("AES/GCM/NoPadding")

    private fun newKey(): SecretKey {
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, provider).run {
            init(spec)
            generateKey()
        }
    }

    fun save(credentials: Credentials) {
        val key = keyStore().getKey(alias, null) ?: newKey()
        val aes = cipher().apply { init(Cipher.ENCRYPT_MODE, key) }
        val plain = "${credentials.origin}\n${credentials.token}".toByteArray()
        val encrypted = aes.doFinal(plain)
        check(aes.iv.size == 12)
        val output = file.startWrite()
        try {
            output.write(aes.iv)
            output.write(encrypted)
            file.finishWrite(output)
        } catch (e: Exception) {
            file.failWrite(output)
            throw e
        }
    }

    fun load(): Credentials? {
        if (!file.baseFile.exists()) return null
        val bytes = file.readFully()
        val aes = cipher().apply {
            init(Cipher.DECRYPT_MODE, keyStore().getKey(alias, null), GCMParameterSpec(128, bytes, 0, 12))
        }
        val plain = aes.doFinal(bytes, 12, bytes.size - 12).decodeToString()
        return Credentials(requireNotNull(parseOrigin(plain.substringBefore('\n'))), plain.substringAfter('\n'))
    }

    fun clear() {
        file.delete()
        keyStore().deleteEntry(alias)
    }
}
