package chat.phoenician.engine

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import java.security.InvalidKeyException
import java.security.KeyStore
import java.security.SecureRandom
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

object HardwareKeys {
    private const val STORE = "AndroidKeyStore"
    private const val PIN_ALIAS = "pin-binding"
    private const val AUTH_PIN_ALIAS = "pin-binding-auth"
    private const val HISTORY_PREFIX = "history-"
    private const val RING_PREFIX = "ringkey-"
    private const val DECOY_ALIAS = "decoy-unwrap"
    private const val BRIDGE_ALIAS = "tor-bridge"
    private const val GCM_TAG_BITS = 128
    private const val ALIAS_CHARS = 24 // HISTORY_PREFIX or RING_PREFIX + 16 hex
    private const val IV_BYTES = 12
    const val BLOB_BYTES = ALIAS_CHARS + IV_BYTES + 32 + 16 // = session.js HARDWARE_BLOB_BYTES

    private val keyStore: KeyStore by lazy { KeyStore.getInstance(STORE).apply { load(null) } }
    private val random = SecureRandom()
    private val NO_KEY = ByteArray(0)

    // With per-use auth on, a missing auth key is never remade: the profiles are bound to the lost one (docs/DESIGN.md).
    fun prepare(perUseAuth: Boolean) {
        pinKey()
        decoy()
        if (Build.VERSION.SDK_INT >= 30 && !perUseAuth) {
            try {
                authPinKey()
            } catch (_: Exception) {
            }
        }
    }

    fun bindPin(pin: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256").apply { init(pinKey()) }
        return bindPin(pin, mac)
    }

    fun bindPin(pin: ByteArray, mac: Mac): ByteArray {
        val tag = mac.doFinal(pin)
        val hex = ByteArray(tag.size * 2)
        for (i in tag.indices) {
            val b = tag[i].toInt() and 0xff
            hex[2 * i] = HEX[b shr 4]
            hex[2 * i + 1] = HEX[b and 0x0f]
        }
        tag.fill(0)
        return hex
    }

    fun authMac(): Mac {
        try {
            val key = keyStore.getKey(AUTH_PIN_ALIAS, null) as? SecretKey ?: throw KeyPermanentlyInvalidatedException()
            return Mac.getInstance("HmacSHA256").apply { init(key) }
        } catch (_: UnrecoverableKeyException) {
            throw KeyPermanentlyInvalidatedException()
        } catch (e: InvalidKeyException) {
            throw if (e is KeyPermanentlyInvalidatedException || e.cause is KeyPermanentlyInvalidatedException) KeyPermanentlyInvalidatedException() else e
        }
    }

    // Only while per-use auth is off: nothing is bound to the key it replaces.
    fun renewAuthKey() {
        try {
            authMac()
        } catch (_: KeyPermanentlyInvalidatedException) {
            keyStore.deleteEntry(AUTH_PIN_ALIAS)
        }
        authPinKey()
    }

    // Only after a committed re-key: every profile is bound to the other key (docs/DESIGN.md).
    fun retireUnboundPinKey(perUseAuth: Boolean) {
        try {
            keyStore.deleteEntry(if (perUseAuth) PIN_ALIAS else AUTH_PIN_ALIAS)
            prepare(perUseAuth)
        } catch (_: Exception) {
        }
    }

    fun wrap(dataKey: ByteArray): ByteArray = wrapUnder(HISTORY_PREFIX, dataKey)

    fun ringWrap(dataKey: ByteArray): ByteArray = wrapUnder(RING_PREFIX, dataKey)

    fun unwrap(blob: ByteArray): ByteArray = unwrapUnder(HISTORY_PREFIX, blob)

    fun ringUnwrap(blob: ByteArray): ByteArray = unwrapUnder(RING_PREFIX, blob)

    private fun wrapUnder(prefix: String, dataKey: ByteArray): ByteArray {
        val suffix = ByteArray(8).also(random::nextBytes).joinToString("") { "%02x".format(it) }
        val alias = prefix + suffix
        val key = generate(alias, KeyProperties.KEY_ALGORITHM_AES, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT, aes)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
        val sealed = cipher.doFinal(dataKey)
        val blob = alias.toByteArray(Charsets.US_ASCII) + cipher.iv + sealed
        check(blob.size == BLOB_BYTES) { "unexpected wrapped key size" }
        return blob
    }

    // Always one Keystore decrypt, real or decoy.
    private fun unwrapUnder(prefix: String, blob: ByteArray): ByteArray {
        val alias = if (blob.size == BLOB_BYTES) String(blob, 0, ALIAS_CHARS, Charsets.US_ASCII) else ""
        val key = (if (alias.startsWith(prefix)) keyStore.getKey(alias, null) as? SecretKey else null) ?: decoy()
        val body = if (blob.size == BLOB_BYTES) blob else ByteArray(BLOB_BYTES)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, body, ALIAS_CHARS, IV_BYTES))
        }
        return try {
            cipher.doFinal(body, ALIAS_CHARS + IV_BYTES, BLOB_BYTES - ALIAS_CHARS - IV_BYTES)
        } catch (_: AEADBadTagException) {
            NO_KEY
        }
    }

    fun bridgeSeal(plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, bridgeKey()) }
        val sealed = cipher.doFinal(plain)
        return cipher.iv + sealed
    }

    fun bridgeOpen(blob: ByteArray): ByteArray? = try {
        val key = keyStore.getKey(BRIDGE_ALIAS, null) as? SecretKey
        if (key == null || blob.size <= IV_BYTES) {
            null
        } else {
            Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, blob, 0, IV_BYTES))
            }.doFinal(blob, IV_BYTES, blob.size - IV_BYTES)
        }
    } catch (_: Exception) {
        null
    }

    private fun bridgeKey(): SecretKey = keyStore.getKey(BRIDGE_ALIAS, null) as? SecretKey
        ?: generate(BRIDGE_ALIAS, KeyProperties.KEY_ALGORITHM_AES, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT) {
            aes(this)
            setUnlockedDeviceRequired(true)
        }

    fun commit(newBlob: ByteArray, previousBlob: ByteArray?) {
        val previous = aliasOf(previousBlob ?: return)
        if (previous.startsWith(HISTORY_PREFIX) && previous != aliasOf(newBlob)) keyStore.deleteEntry(previous)
    }

    fun ringCommit(blob: ByteArray) {
        val kept = aliasOf(blob)
        if (!kept.startsWith(RING_PREFIX)) return
        for (alias in keyStore.aliases().toList()) if (alias.startsWith(RING_PREFIX) && alias != kept) keyStore.deleteEntry(alias)
    }

    private fun aliasOf(blob: ByteArray): String =
        if (blob.size == BLOB_BYTES) String(blob, 0, ALIAS_CHARS, Charsets.US_ASCII) else ""

    private val aes: KeyGenParameterSpec.Builder.() -> Unit = {
        setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        setKeySize(256)
    }

    private fun pinKey(): SecretKey = keyStore.getKey(PIN_ALIAS, null) as? SecretKey
        ?: generate(PIN_ALIAS, KeyProperties.KEY_ALGORITHM_HMAC_SHA256, KeyProperties.PURPOSE_SIGN) {
            setUnlockedDeviceRequired(true)
        }

    private fun authPinKey(): SecretKey = keyStore.getKey(AUTH_PIN_ALIAS, null) as? SecretKey
        ?: generate(AUTH_PIN_ALIAS, KeyProperties.KEY_ALGORITHM_HMAC_SHA256, KeyProperties.PURPOSE_SIGN) {
            setUnlockedDeviceRequired(true)
            setUserAuthenticationRequired(true)
            if (Build.VERSION.SDK_INT >= 30) {
                setUserAuthenticationParameters(0, KeyProperties.AUTH_DEVICE_CREDENTIAL or KeyProperties.AUTH_BIOMETRIC_STRONG)
            }
        }

    private fun decoy(): SecretKey = keyStore.getKey(DECOY_ALIAS, null) as? SecretKey
        ?: generate(DECOY_ALIAS, KeyProperties.KEY_ALGORITHM_AES, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT, aes)

    private fun generate(alias: String, algorithm: String, purposes: Int, configure: KeyGenParameterSpec.Builder.() -> Unit): SecretKey {
        val generator = KeyGenerator.getInstance(algorithm, STORE)
        fun spec(strongBox: Boolean) = KeyGenParameterSpec.Builder(alias, purposes).apply(configure).setIsStrongBoxBacked(strongBox).build()
        return try {
            generator.init(spec(true))
            generator.generateKey()
        } catch (_: StrongBoxUnavailableException) {
            generator.init(spec(false))
            generator.generateKey()
        }
    }

    private val HEX = "0123456789abcdef".toByteArray(Charsets.US_ASCII)
}
