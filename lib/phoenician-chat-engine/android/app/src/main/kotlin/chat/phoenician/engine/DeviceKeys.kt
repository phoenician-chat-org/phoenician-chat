package chat.phoenician.engine

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import java.security.InvalidKeyException
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

object DeviceKeys {
    const val OK: Byte = 0
    const val ABSENT: Byte = 1
    const val INVALIDATED: Byte = 2
    const val FAILED: Byte = 3

    const val KH_ALIAS = "kh"
    private const val STORE = "AndroidKeyStore"
    private const val BIND_PREFIX = "bind-"
    private const val DEADLINE_PREFIX = "rk-"
    private const val RING_PREFIX = "ringkey-"
    private const val LEGACY_PIN_ALIAS = "pin-binding"
    private const val LEGACY_AUTH_PIN_ALIAS = "pin-binding-auth"
    private const val DECOY_UNWRAP = "decoy-unwrap"
    private const val DECOY_DELETE = "decoy-delete"
    private const val ALIAS_BYTES = 24
    private const val IV_BYTES = 12
    private const val KEY_BYTES = 32
    private const val ENVELOPE_BYTES = ALIAS_BYTES + IV_BYTES + KEY_BYTES + 16
    private val HISTORY_NAME = Regex("history-[0-9a-f]{16}")
    private val DEADLINE_NAME = Regex("rk-(0|[1-9][0-9]*)-[hdw]-(0|[1-9][0-9]*)")
    private val DEADLINE_LABEL = "v1 deadline".toByteArray(Charsets.US_ASCII)
    private val EMPTY = ByteArray(0)

    private val keyStore: KeyStore by lazy { KeyStore.getInstance(STORE).apply { load(null) } }

    class Absent : Exception()

    sealed class Bind {
        class Bound(val hex: ByteArray) : Bind()
        object Invalidated : Bind()
        object Skipped : Bind()
    }

    fun call(op: String, input: ByteArray): ByteArray = try {
        val answer = run(op, input)
        try {
            byteArrayOf(OK) + answer
        } finally {
            answer.fill(0)
        }
    } catch (_: Absent) {
        byteArrayOf(ABSENT)
    } catch (_: KeyPermanentlyInvalidatedException) {
        byteArrayOf(INVALIDATED)
    } catch (e: InvalidKeyException) {
        byteArrayOf(if (e.cause is KeyPermanentlyInvalidatedException) INVALIDATED else FAILED)
    } catch (_: Exception) {
        byteArrayOf(FAILED)
    }

    private fun run(op: String, input: ByteArray): ByteArray = when (op) {
        "kh.hmac" -> hmac(KH_ALIAS, input)
        "kh.present" -> flag(keyStore.containsAlias(KH_ALIAS))
        "kh.make" -> EMPTY.also {
            if (!keyStore.containsAlias(KH_ALIAS)) generateHmac(KH_ALIAS)
            decoy()
        }
        "history.wrap" -> wrap(String(input, 0, ALIAS_BYTES, Charsets.US_ASCII), input.copyOfRange(ALIAS_BYTES, input.size))
        "history.unwrap" -> unwrap(input)
        "history.delete" -> EMPTY.also { keyStore.deleteEntry(historyOrDecoy(input)) }
        "bind.present" -> flag(keyStore.containsAlias(bindingAlias(input)))
        "bind.make" -> bindingAlias(input).let { name ->
            EMPTY.also { if (!keyStore.containsAlias(name)) generateBinding(name, input[2].toInt() == 1) }
        }
        "bind.delete" -> EMPTY.also { keyStore.deleteEntry(bindingAlias(input)) }
        "rk.key" -> hmac(deadlineAlias(input), DEADLINE_LABEL)
        "rk.make" -> deadlineAlias(input).let { name ->
            if (keyStore.containsAlias(name)) flag(false) else flag(true).also { generateHmac(name) }
        }
        "rk.delete" -> EMPTY.also { keyStore.deleteEntry(deadlineAlias(input)) }
        "rk.list" -> keyStore.aliases().toList().filter { it.startsWith(DEADLINE_PREFIX) }.sorted()
            .joinToString("\n").toByteArray(Charsets.US_ASCII)
        "all.delete" -> EMPTY.also { for (alias in keyStore.aliases().toList()) keyStore.deleteEntry(alias) }
        "ring.delete" -> EMPTY.also {
            for (alias in keyStore.aliases().toList()) if (alias.startsWith(RING_PREFIX)) keyStore.deleteEntry(alias)
        }
        else -> throw IllegalArgumentException("unknown key op")
    }

    private fun flag(value: Boolean) = byteArrayOf(if (value) 1 else 0)

    private fun hmac(alias: String, data: ByteArray): ByteArray {
        val key = keyStore.getKey(alias, null) as? SecretKey ?: throw Absent()
        return Mac.getInstance("HmacSHA256").apply { init(key) }.doFinal(data)
    }

    private fun wrap(alias: String, dataKey: ByteArray): ByteArray {
        try {
            require(HISTORY_NAME.matches(alias) && dataKey.size == KEY_BYTES)
            val key = generate(alias, KeyProperties.KEY_ALGORITHM_AES, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT, strongBox = true, aes)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
            val envelope = alias.toByteArray(Charsets.US_ASCII) + cipher.iv + cipher.doFinal(dataKey)
            check(envelope.size == ENVELOPE_BYTES)
            return envelope
        } finally {
            dataKey.fill(0)
        }
    }

    // Both lookups and one decrypt for every envelope: equal Keystore work for every PIN (docs/DESIGN.md).
    private fun unwrap(envelope: ByteArray): ByteArray {
        val alias = if (envelope.size == ENVELOPE_BYTES) String(envelope, 0, ALIAS_BYTES, Charsets.US_ASCII) else ""
        val named = keyStore.getKey(if (HISTORY_NAME.matches(alias)) alias else DECOY_DELETE, null) as? SecretKey
        val decoy = decoy()
        val key = named ?: decoy
        val body = if (envelope.size == ENVELOPE_BYTES) envelope else ByteArray(ENVELOPE_BYTES)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, body, ALIAS_BYTES, IV_BYTES))
        }
        return try {
            cipher.doFinal(body, ALIAS_BYTES + IV_BYTES, ENVELOPE_BYTES - ALIAS_BYTES - IV_BYTES)
        } catch (_: AEADBadTagException) {
            EMPTY
        }
    }

    private fun historyOrDecoy(input: ByteArray): String {
        val name = String(input, Charsets.US_ASCII)
        return if (HISTORY_NAME.matches(name)) name else DECOY_DELETE
    }

    private fun deadlineAlias(input: ByteArray): String =
        String(input, Charsets.US_ASCII).also { require(DEADLINE_NAME.matches(it)) }

    fun bindingAlias(id: Int, legacyAuth: Boolean): String = when {
        id == 0 && legacyAuth -> LEGACY_AUTH_PIN_ALIAS
        id == 0 -> LEGACY_PIN_ALIAS
        else -> "$BIND_PREFIX$id"
    }

    private fun bindingAlias(input: ByteArray): String {
        require(input.size == 3)
        return bindingAlias(input[0].toInt() and 0xff, input[1].toInt() == 1)
    }

    fun bindingNeedsAuth(alias: String): Boolean {
        val key = keyStore.getKey(alias, null) as? SecretKey ?: throw Absent()
        val info = SecretKeyFactory.getInstance(key.algorithm, STORE).getKeySpec(key, KeyInfo::class.java) as KeyInfo
        return info.isUserAuthenticationRequired
    }

    fun bindingMac(alias: String): Mac {
        val key = keyStore.getKey(alias, null) as? SecretKey ?: throw Absent()
        try {
            return Mac.getInstance("HmacSHA256").apply { init(key) }
        } catch (e: InvalidKeyException) {
            throw if (e is KeyPermanentlyInvalidatedException || e.cause is KeyPermanentlyInvalidatedException) KeyPermanentlyInvalidatedException() else e
        }
    }

    private fun decoy(): SecretKey = keyStore.getKey(DECOY_UNWRAP, null) as? SecretKey
        ?: generate(DECOY_UNWRAP, KeyProperties.KEY_ALGORITHM_AES, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT, strongBox = true, aes)

    private fun generateHmac(alias: String) {
        generate(alias, KeyProperties.KEY_ALGORITHM_HMAC_SHA256, KeyProperties.PURPOSE_SIGN, strongBox = false) {}
    }

    private fun generateBinding(alias: String, perUseAuth: Boolean) {
        generate(alias, KeyProperties.KEY_ALGORITHM_HMAC_SHA256, KeyProperties.PURPOSE_SIGN, strongBox = true) {
            setUnlockedDeviceRequired(true)
            if (perUseAuth) {
                setUserAuthenticationRequired(true)
                if (Build.VERSION.SDK_INT >= 30) {
                    setUserAuthenticationParameters(0, KeyProperties.AUTH_DEVICE_CREDENTIAL or KeyProperties.AUTH_BIOMETRIC_STRONG)
                }
            }
        }
    }

    private val aes: KeyGenParameterSpec.Builder.() -> Unit = {
        setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        setKeySize(256)
    }

    private fun generate(
        alias: String,
        algorithm: String,
        purposes: Int,
        strongBox: Boolean,
        configure: KeyGenParameterSpec.Builder.() -> Unit,
    ): SecretKey {
        val generator = KeyGenerator.getInstance(algorithm, STORE)
        fun spec(inStrongBox: Boolean) = KeyGenParameterSpec.Builder(alias, purposes).apply(configure).setIsStrongBoxBacked(inStrongBox).build()
        if (!strongBox) {
            generator.init(spec(false))
            return generator.generateKey()
        }
        return try {
            generator.init(spec(true))
            generator.generateKey()
        } catch (_: StrongBoxUnavailableException) {
            generator.init(spec(false))
            generator.generateKey()
        }
    }
}
