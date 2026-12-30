package chat.phoenician.engine

import android.app.Activity
import android.content.Context
import android.graphics.Typeface
import android.text.InputType
import android.view.Gravity
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import java.security.MessageDigest

class KeyboardToggle(private val activity: Activity, private val fields: List<EditText>) {
    var letters = false
        private set

    val button: Button = Button(activity).apply {
        minWidth = 0
        minimumWidth = 0
        setOnClickListener { show(!letters) }
    }

    init {
        show(false)
    }

    fun show(lettersNow: Boolean) {
        if (letters && !lettersNow) fields.forEach { it.text.clear() }
        letters = lettersNow
        fields.forEach {
            it.inputType = if (letters) LETTERS else DIGITS
            it.typeface = Typeface.DEFAULT
            it.setSelection(it.text.length)
        }
        button.text = activity.getString(if (letters) R.string.keyboard_digits else R.string.keyboard_letters)
        button.contentDescription =
            activity.getString(if (letters) R.string.keyboard_digits_description else R.string.keyboard_letters_description)
    }

    fun row(field: EditText): LinearLayout = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        addView(field, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        addView(button, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
    }

    companion object {
        private const val DIGITS = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
        private const val LETTERS =
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
    }
}

object NewCredential {
    const val MIN_NEW_PIN_LENGTH = 6
    const val MIN_PASSPHRASE_LENGTH = 8
    private const val LONG_PASSPHRASE_LENGTH = 12
    private const val MIN_DIFFERENT_CHARACTERS = 5
    private const val MIN_CHARACTER_KINDS = 3

    // One rule for every credential: never let it depend on which one is set (docs/DESIGN.md, "New credentials and the unlock field").
    fun problem(context: Context, raw: ByteArray, confirm: ByteArray, letters: Boolean): String? {
        val min = if (letters) MIN_PASSPHRASE_LENGTH else MIN_NEW_PIN_LENGTH
        return when {
            codePoints(raw) < min ->
                context.getString(if (letters) R.string.passphrase_too_short else R.string.pin_too_short, min)
            !MessageDigest.isEqual(raw, confirm) ->
                context.getString(if (letters) R.string.passphrases_differ else R.string.pins_differ)
            letters && weak(raw) ->
                context.getString(R.string.passphrase_too_weak, LONG_PASSPHRASE_LENGTH, MIN_DIFFERENT_CHARACTERS)
            else -> null
        }
    }

    fun longEnough(utf8: ByteArray): Boolean {
        val digitsOnly = utf8.all { (it.toInt() and 0xff) in '0'.code..'9'.code }
        return codePoints(utf8) >= if (digitsOnly) MIN_NEW_PIN_LENGTH else MIN_PASSPHRASE_LENGTH
    }

    private fun weak(utf8: ByteArray): Boolean {
        val seen = BooleanArray(256)
        val kinds = BooleanArray(4)
        for (b in utf8) {
            val c = b.toInt() and 0xff
            seen[c] = true
            if ((c and 0xC0) != 0x80) kinds[kindOf(c)] = true
        }
        if (seen.count { it } < MIN_DIFFERENT_CHARACTERS) return true
        return codePoints(utf8) < LONG_PASSPHRASE_LENGTH && kinds.count { it } < MIN_CHARACTER_KINDS
    }

    private fun kindOf(c: Int): Int = when (c) {
        in 'a'.code..'z'.code -> 0
        in 'A'.code..'Z'.code -> 1
        in '0'.code..'9'.code -> 2
        else -> 3
    }

    private fun codePoints(utf8: ByteArray): Int = utf8.count { (it.toInt() and 0xC0) != 0x80 }
}
