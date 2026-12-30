package chat.phoenician.engine

import android.app.Activity
import android.app.AlertDialog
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
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import java.security.MessageDigest
import org.json.JSONObject

class DuressActivity : Activity() {
    private lateinit var current: EditText
    private lateinit var duress: EditText
    private lateinit var duressConfirm: EditText
    private lateinit var modes: RadioGroup
    private lateinit var currentKeyboard: KeyboardToggle
    private lateinit var duressKeyboard: KeyboardToggle
    private lateinit var error: TextView
    private lateinit var save: Button
    private lateinit var confirmCurrent: Button
    private lateinit var newStep: List<View>
    private lateinit var currentStep: List<View>
    private lateinit var lost: TextView
    private var wipePinLost = false
    private val onLock: () -> Unit = { finish() }
    private val backToNewStep: Any? = if (Build.VERSION.SDK_INT >= 33) OnBackInvokedCallback { showNewStep() } else null
    private var onCurrentStep = false
    private var newPin = ByteArray(0)
    private var changing = false
    private lateinit var spinner: ProgressBar
    private lateinit var back: Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (!Session.unlocked) return finish()
        Session.onLock(onLock)
        buildUi()
        NodeRuntime.request("app:state", "") { json ->
            wipePinLost = JSONObject(json).optJSONObject("value")?.optBoolean("wipePinLost") == true
            if (!onCurrentStep) showLost()
        }
    }

    private fun showLost() {
        lost.visibility = if (wipePinLost) View.VISIBLE else View.GONE
    }

    override fun onDestroy() {
        Session.offLock(onLock)
        forgetNewPin()
        super.onDestroy()
    }

    override fun onPause() {
        super.onPause()
        clearFields()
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
        current = pinField(getString(R.string.current_pin))
        duress = pinField(getString(R.string.new_duress_pin))
        duressConfirm = pinField(getString(R.string.confirm_new_pin))
        currentKeyboard = KeyboardToggle(this, listOf(current))
        duressKeyboard = KeyboardToggle(this, listOf(duress, duressConfirm))
        val rules = TextView(this).apply {
            text = getString(R.string.new_credential_note, NewCredential.MIN_NEW_PIN_LENGTH, NewCredential.MIN_PASSPHRASE_LENGTH)
            setTextColor(getColor(R.color.text_dim))
        }
        modes = RadioGroup(this).apply {
            listOf(R.string.duress_set, R.string.duress_remove).forEachIndexed { i, label ->
                addView(RadioButton(this@DuressActivity).apply {
                    id = i + 1
                    text = getString(label)
                    setTextColor(getColor(R.color.text))
                })
            }
            check(1)
            setOnCheckedChangeListener { _, _ -> showDuressFields() }
        }
        error = TextView(this).apply { setTextColor(getColor(R.color.danger)); gravity = Gravity.CENTER }
        spinner = ProgressBar(this).apply { isIndeterminate = true; visibility = View.GONE }
        save = Button(this).apply { text = getString(R.string.save_pins); setOnClickListener { onSave() } }
        val cancel = Button(this).apply { text = getString(R.string.cancel); setOnClickListener { finish() } }
        confirmCurrent = Button(this).apply { text = getString(R.string.confirm_current); setOnClickListener { onConfirmCurrent() } }
        back = Button(this).apply { text = getString(R.string.back); setOnClickListener { showNewStep() } }
        val duressRow = duressKeyboard.row(duress)
        lost = text(R.string.wipe_pin_lost, color = R.color.text)
        newStep = listOf(text(R.string.duress_heading, 24f, R.color.text), lost, text(R.string.duress_remove_note), modes, rules, duressRow, duressConfirm, save, cancel)
        currentStep = listOf(text(R.string.confirm_current_pin_title, 24f, R.color.text), currentKeyboard.row(current), confirmCurrent, back)

        listOf<View>(
            newStep[0], lost, newStep[2], modes, rules, duressRow, duressConfirm,
            currentStep[0], currentStep[1], error, spinner, save, cancel, confirmCurrent, back,
        ).forEach { column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 }) }
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
        showNewStep()
    }

    private fun forgetNewPin() {
        newPin.fill(0)
        newPin = ByteArray(0)
    }

    private fun showNewStep() {
        if (changing) return
        forgetNewPin()
        error.text = ""
        current.text.clear()
        currentKeyboard.show(false)
        newStep.forEach { it.visibility = View.VISIBLE }
        currentStep.forEach { it.visibility = View.GONE }
        showLost()
        setOnCurrentStep(false)
        showDuressFields()
        if (mode() == MODE_SET) duress.requestFocus()
    }

    private fun showCurrentStep() {
        error.text = ""
        newStep.forEach { it.visibility = View.GONE }
        currentStep.forEach { it.visibility = View.VISIBLE }
        setOnCurrentStep(true)
        current.requestFocus()
    }

    private fun setOnCurrentStep(on: Boolean) {
        if (on == onCurrentStep) return
        onCurrentStep = on
        if (Build.VERSION.SDK_INT < 33) return
        val callback = backToNewStep as OnBackInvokedCallback
        if (on) onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
        else onBackInvokedDispatcher.unregisterOnBackInvokedCallback(callback)
    }

    @Deprecated("Below API 33 only; setOnCurrentStep() handles 33+")
    override fun onBackPressed() {
        if (onCurrentStep) showNewStep() else super.onBackPressed()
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

    private fun mode() = if (modes.checkedRadioButtonId == 2) MODE_REMOVE else MODE_SET

    private fun showDuressFields() {
        val visible = if (mode() == MODE_SET) View.VISIBLE else View.GONE
        duress.visibility = visible
        duressConfirm.visibility = visible
        duressKeyboard.button.visibility = visible
        if (visible == View.GONE) {
            duress.text.clear()
            duressConfirm.text.clear()
        }
    }

    private fun clearFields() {
        listOf(current, duress, duressConfirm).forEach { it.text.clear() }
        listOf(currentKeyboard, duressKeyboard).forEach { it.show(false) }
        showNewStep()
    }

    private fun onSave() {
        if (!save.isEnabled) return
        if (mode() == MODE_REMOVE) {
            AlertDialog.Builder(this)
                .setMessage(R.string.remove_duress_confirm)
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.remove) { _, _ -> showCurrentStep() }
                .show()
            return
        }
        val (typedPin, typedConfirm) = listOf(duress, duressConfirm).map { PinActivity.takeUtf8(it.text) }
        val problem = NewCredential.problem(this, typedPin, typedConfirm, duressKeyboard.letters)
        typedConfirm.fill(0)
        if (problem != null) {
            typedPin.fill(0)
            return showError(problem)
        }
        showCurrentStep()
        newPin = typedPin
    }

    private fun onConfirmCurrent() {
        if (confirmCurrent.isEnabled) submit()
    }

    private fun submit() {
        val wait = Attempts.waitSeconds(this)
        if (wait > 0) {
            clearFields()
            return showError(getString(R.string.too_many_attempts, wait))
        }
        val mode = mode()
        val raw = listOf(PinActivity.takeUtf8(current.text), newPin.copyOf())
        val (cur, dur) = raw
        val wipeRaw = { raw.forEach { it.fill(0) } }
        val problem = when {
            cur.isEmpty() -> getString(R.string.current_pin_needed)
            mode == MODE_REMOVE -> null
            MessageDigest.isEqual(dur, cur) -> getString(R.string.duress_same_as_normal)
            else -> null
        }
        if (problem != null) {
            wipeRaw()
            if (cur.isNotEmpty()) showNewStep()
            return showError(problem)
        }
        val typed = listOf(cur, ByteArray(0), if (mode == MODE_SET) dur else ByteArray(0))
        confirmCurrent.isEnabled = false
        error.text = ""
        BindingIds.read { ids ->
            ScreenLockAuth.bindUnder(this, typed, ids, Settings.screenLockAtUnlock(this), { bound ->
                wipeRaw()
                send(mode, bound)
            }, { failure ->
                wipeRaw()
                showError(ScreenLockAuth.message(this, failure))
            })
        }
    }

    private fun send(mode: String, bound: BoundPins) {
        setChanging(true)
        error.text = getString(R.string.changing_pins)
        val before = Attempts.count(this)
        val arg = bound.withBindings(JSONObject().put("duressMode", mode)).toString()
        NodeRuntime.request("profile:change-credentials", arg, bound.secret()) { json ->
            setChanging(false)
            val reply = JSONObject(json)
            when {
                !reply.optBoolean("ok") -> {
                    Attempts.uncount(this, before)
                    showError(reply.optString("error", getString(R.string.error_generic)))
                }
                reply.optBoolean("value") -> {
                    Attempts.reset(this)
                    Toast.makeText(this, R.string.pins_updated, Toast.LENGTH_SHORT).show()
                    setResult(RESULT_OK)
                    finish()
                }
                else -> showError(getString(R.string.incorrect_current_pin))
            }
        }
    }

    private fun setChanging(on: Boolean) {
        changing = on
        spinner.visibility = if (on) View.VISIBLE else View.GONE
        back.isEnabled = !on
    }

    private fun showError(message: String) {
        error.text = message
        confirmCurrent.isEnabled = true
    }

    companion object {
        private const val MODE_SET = "set"
        private const val MODE_REMOVE = "remove"
    }
}
