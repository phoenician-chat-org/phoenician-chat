package chat.phoenician.engine

import android.content.Context
import android.text.Editable
import java.io.File

object BridgeStore {
    private const val FILE_NAME = "tor-bridge.sealed"
    private const val PLAIN_BYTES = 8192
    private const val LENGTH_BYTES = 2
    const val MAX_TEXT_BYTES = PLAIN_BYTES - LENGTH_BYTES

    fun ensure(context: Context) {
        try {
            if (!file(context).exists()) write(context, ByteArray(0))
        } catch (_: Exception) {
        }
    }

    fun load(context: Context): String? = try {
        val sealed = file(context).readBytes()
        val plain = HardwareKeys.bridgeOpen(sealed)
        if (plain == null) {
            null
        } else {
            try {
                textOf(plain)
            } finally {
                plain.fill(0)
            }
        }
    } catch (_: Exception) {
        null
    }

    fun save(context: Context, text: String) {
        val bytes = text.toByteArray(Charsets.UTF_8)
        try {
            require(bytes.isNotEmpty() && bytes.size <= MAX_TEXT_BYTES) { "bridge text must be 1 to $MAX_TEXT_BYTES bytes" }
            write(context, bytes)
        } finally {
            bytes.fill(0)
        }
    }

    fun clear(context: Context) = write(context, ByteArray(0))

    fun takeText(field: Editable): String {
        val text = field.toString()
        field.clear()
        return text
    }

    private fun file(context: Context) = File(context.filesDir, FILE_NAME)

    private fun textOf(plain: ByteArray): String? {
        if (plain.size != PLAIN_BYTES) return null
        val length = ((plain[0].toInt() and 0xff) shl 8) or (plain[1].toInt() and 0xff)
        if (length == 0 || length > MAX_TEXT_BYTES) return null
        return String(plain, LENGTH_BYTES, length, Charsets.UTF_8)
    }

    private fun write(context: Context, text: ByteArray) {
        val plain = ByteArray(PLAIN_BYTES)
        try {
            plain[0] = (text.size shr 8).toByte()
            plain[1] = text.size.toByte()
            text.copyInto(plain, LENGTH_BYTES)
            val sealed = HardwareKeys.bridgeSeal(plain)
            val target = file(context)
            val next = File(context.filesDir, "$FILE_NAME.next")
            next.writeBytes(sealed)
            if (!next.renameTo(target)) {
                next.delete()
                error("could not replace the sealed bridge file")
            }
        } finally {
            plain.fill(0)
        }
    }
}
