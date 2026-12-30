package chat.phoenician.engine

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.ActionMode
import android.view.Gravity
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.security.MessageDigest
import org.json.JSONObject

class RekeyActivity : Activity() {
    private lateinit var progress: TextView
    private lateinit var normal: EditText
    private lateinit var newNormal: EditText
    private lateinit var newNormalConfirm: EditText
    private lateinit var newNormalKeyboard: KeyboardToggle
    private lateinit var other: EditText
    private lateinit var otherConfirm: EditText
    private lateinit var normalKeyboard: KeyboardToggle
    private lateinit var otherKeyboard: KeyboardToggle
    private lateinit var error: TextView
    private lateinit var next: Button
    private val collected = ArrayList<ByteArray>()
    private var turnOn = false
    private var profileCount = 0
    private var built = false
    private val onLock: () -> Unit = { finish() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        turnOn = intent.getBooleanExtra(EXTRA_TURN_ON, false)
        val rooms = intent.getBooleanExtra(EXTRA_ROOMS, false)
        if (!Session.unlocked || Build.VERSION.SDK_INT < 30 || (!rooms && turnOn == Settings.screenLockAtUnlock(this))) return finish()
        Session.onLock(onLock)
        if (rooms) return buildRoomsUi()
        buildUi()
        built = true
        if (turnOn) {
            try {
                HardwareKeys.renewAuthKey()
            } catch (_: Exception) {
                error.text = getString(R.string.hardware_error)
                return
            }
        }
        NodeRuntime.request("app:state", "") { json ->
            val state = JSONObject(json).optJSONObject("value")
            profileCount = state?.optInt("profileCount") ?: 0
            if (profileCount < 1 || state?.optBoolean("unlocked") != true) return@request finish()
            showStep()
        }
    }

    override fun onDestroy() {
        Session.offLock(onLock)
        wipeCollected()
        super.onDestroy()
    }

    override fun onPause() {
        super.onPause()
        if (built) clearFields()
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        Session.touch()
    }

    private fun buildUi() {
        val pad = (24 * resources.displayMetrics.density).toInt()
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 2, pad, pad)
            gravity = Gravity.CENTER_HORIZONTAL
        }
        fun text(res: Int, size: Float = 14f, color: Int = R.color.text_dim) = TextView(this).apply {
            text = getString(res); textSize = size; setTextColor(getColor(color))
        }
        progress = TextView(this).apply { textSize = 16f; setTextColor(getColor(R.color.text)) }
        normal = pinField(getString(R.string.rekey_normal_pin))
        other = pinField(getString(R.string.rekey_duress_pin))
        otherConfirm = pinField(getString(R.string.rekey_duress_confirm))
        newNormal = pinField(getString(R.string.rekey_new_normal_pin))
        newNormalConfirm = pinField(getString(R.string.confirm_pin))
        normalKeyboard = KeyboardToggle(this, listOf(normal))
        newNormalKeyboard = KeyboardToggle(this, listOf(newNormal, newNormalConfirm))
        otherKeyboard = KeyboardToggle(this, listOf(other, otherConfirm))
        error = TextView(this).apply { setTextColor(getColor(R.color.danger)); gravity = Gravity.CENTER }
        next = Button(this).apply {
            text = getString(R.string.rekey_next)
            isEnabled = false
            setOnClickListener { onNext() }
        }
        val cancel = Button(this).apply { text = getString(R.string.cancel); setOnClickListener { finish() } }
        listOf<View>(
            text(if (turnOn) R.string.rekey_title_on else R.string.rekey_title_off, 24f, R.color.text),
            text(R.string.screen_lock_mode_hint), text(R.string.rekey_hint),
            progress, normalKeyboard.row(normal),
            text(R.string.rekey_new_normal_note).apply {
                text = getString(R.string.rekey_new_normal_note, NewCredential.MIN_NEW_PIN_LENGTH, NewCredential.MIN_PASSPHRASE_LENGTH)
            },
            newNormalKeyboard.row(newNormal), newNormalConfirm, otherKeyboard.row(other), otherConfirm, text(R.string.rekey_duress_note), text(R.string.duress_notice),
            error, next, cancel,
        ).forEach {
            column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 })
        }
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
    }

    private fun buildRoomsUi() {
        val pad = (24 * resources.displayMetrics.density).toInt()
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 2, pad, pad)
            gravity = Gravity.CENTER_HORIZONTAL
        }
        fun text(res: Int, size: Float = 14f, color: Int = R.color.text_dim) = TextView(this).apply {
            text = getString(res); textSize = size; setTextColor(getColor(color))
        }
        error = TextView(this).apply { setTextColor(getColor(R.color.danger)); gravity = Gravity.CENTER }
        next = Button(this).apply {
            text = getString(R.string.rekey_rooms_button)
            setOnClickListener { toggleRooms() }
        }
        val cancel = Button(this).apply { text = getString(R.string.cancel); setOnClickListener { finish() } }
        listOf<View>(
            text(if (turnOn) R.string.rekey_title_on else R.string.rekey_title_off, 24f, R.color.text),
            text(R.string.screen_lock_mode_hint), text(R.string.rekey_rooms_note), error, next, cancel,
        ).forEach {
            column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 })
        }
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
    }

    private fun toggleRooms() {
        if (!next.isEnabled) return
        next.isEnabled = false
        error.text = ""
        val arg = JSONObject().put("profiles", 0).put("screenLock", turnOn).toString()
        NodeRuntime.request("profile:rekey", arg, ByteArray(0)) { json ->
            val reply = JSONObject(json)
            if (reply.optBoolean("ok") && reply.optBoolean("value")) return@request relock()
            showError(reply.optString("error", getString(R.string.error_generic)))
        }
    }

    private fun pinField(label: String) = EditText(this).apply {
        hint = label
        inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
        imeOptions = EditorInfo.IME_ACTION_NEXT or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_FLAG_NO_EXTRACT_UI
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        isLongClickable = false
        setTextIsSelectable(false)
        setTextColor(getColor(R.color.text))
        setHintTextColor(getColor(R.color.text_dim))
        val deny = object : ActionMode.Callback {
            override fun onCreateActionMode(mode: ActionMode, menu: Menu) = false
            override fun onPrepareActionMode(mode: ActionMode, menu: Menu) = false
            override fun onActionItemClicked(mode: ActionMode, item: MenuItem) = false
            override fun onDestroyActionMode(mode: ActionMode) {}
        }
        customSelectionActionModeCallback = deny
        customInsertionActionModeCallback = deny
    }

    private fun clearFields() {
        listOf(normal, newNormal, newNormalConfirm, other, otherConfirm).forEach { it.text.clear() }
        normalKeyboard.show(false)
        newNormalKeyboard.show(false)
        otherKeyboard.show(false)
    }

    private fun wipeCollected() {
        collected.forEach { it.fill(0) }
        collected.clear()
    }

    private fun showStep() {
        clearFields()
        progress.text = getString(R.string.rekey_progress, collected.size / FIELDS_PER_PROFILE + 1, profileCount)
        next.isEnabled = true
        normal.requestFocus()
    }

    private fun showError(message: String) {
        error.text = message
        next.isEnabled = true
    }

    private fun startOver(message: String) {
        wipeCollected()
        showStep()
        showError(message)
    }

    private fun onNext() {
        if (!next.isEnabled) return
        val wait = Attempts.waitSeconds(this)
        if (wait > 0) {
            clearFields()
            return showError(getString(R.string.too_many_attempts, wait))
        }
        val typed = listOf(normal, newNormal, newNormalConfirm, other, otherConfirm).map { PinActivity.takeUtf8(it.text) }
        val (typedNormal, typedNew, typedNewConfirm, typedOther, typedOtherConfirm) = typed
        val wipeTyped = { typed.forEach { it.fill(0) } }
        val changesNormal = typedNew.isNotEmpty() || typedNewConfirm.isNotEmpty()
        val setsOther = typedOther.isNotEmpty() || typedOtherConfirm.isNotEmpty()
        val keptNormal = if (changesNormal) typedNew else typedNormal
        val problem = when {
            typedNormal.isEmpty() -> getString(R.string.current_pin_needed)
            !changesNormal && !NewCredential.longEnough(typedNormal) ->
                getString(R.string.rekey_new_normal_needed, NewCredential.MIN_NEW_PIN_LENGTH, NewCredential.MIN_PASSPHRASE_LENGTH)
            else -> (if (changesNormal) NewCredential.problem(this, typedNew, typedNewConfirm, newNormalKeyboard.letters) else null)
                ?: (if (setsOther) NewCredential.problem(this, typedOther, typedOtherConfirm, otherKeyboard.letters) else null)
                ?: if (setsOther && MessageDigest.isEqual(typedOther, keptNormal)) getString(R.string.duress_same_as_normal) else null
        }
        if (problem != null) {
            wipeTyped()
            return showError(problem)
        }
        next.isEnabled = false
        error.text = ""
        val stay = { failure: ScreenLockAuth.Failure ->
            wipeTyped()
            showError(ScreenLockAuth.message(this, failure))
        }
        ScreenLockAuth.bind(this, listOf(typedNormal), !turnOn, { underOldKey ->
            ScreenLockAuth.bind(this, listOf(keptNormal, typedOther).filter { it.isNotEmpty() }, turnOn, { underNewKey ->
                wipeTyped()
                collected.add(underOldKey[0])
                collected.add(underNewKey[0])
                collected.add(if (underNewKey.size > 1) underNewKey[1] else ByteArray(0))
                if (collected.size < FIELDS_PER_PROFILE * profileCount) showStep() else send()
            }, { failure ->
                underOldKey.forEach { it.fill(0) }
                stay(failure)
            })
        }, stay)
    }

    private fun send() {
        val secret = CredentialsActivity.frame(collected)
        wipeCollected()
        error.text = getString(R.string.saving_pins)
        val arg = JSONObject().put("profiles", profileCount).put("screenLock", turnOn).toString()
        val before = Attempts.count(this)
        NodeRuntime.request("profile:rekey", arg, secret) { json ->
            val reply = JSONObject(json)
            when {
                reply.optBoolean("ok") && reply.optBoolean("value") -> {
                    Settings.setScreenLockAtUnlock(this, turnOn)
                    HardwareKeys.retireUnboundPinKey(turnOn)
                    Attempts.reset(this)
                    relock()
                }
                reply.optBoolean("ok") -> startOver(getString(R.string.rekey_rejected))
                else -> {
                    Attempts.uncount(this, before)
                    afterError(reply.optString("error", getString(R.string.error_generic)))
                }
            }
        }
    }

    private fun afterError(message: String) {
        NodeRuntime.request("app:state", "") { json ->
            val stillUnlocked = JSONObject(json).optJSONObject("value")?.optBoolean("unlocked") == true
            if (stillUnlocked) startOver(message) else relock()
        }
    }

    private fun relock() {
        Session.lock()
        startActivity(Intent(this, PinActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        finish()
    }

    companion object {
        const val EXTRA_TURN_ON = "turnOn"
        const val EXTRA_ROOMS = "rooms"
        private const val FIELDS_PER_PROFILE = 3
    }
}
