package chat.phoenician.engine

import android.app.Activity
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
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import org.json.JSONObject

class NormalPinActivity : Activity() {
    private lateinit var current: EditText
    private lateinit var normal: EditText
    private lateinit var normalConfirm: EditText
    private lateinit var currentKeyboard: KeyboardToggle
    private lateinit var normalKeyboard: KeyboardToggle
    private lateinit var error: TextView
    private lateinit var confirmCurrent: Button
    private lateinit var newStep: List<View>
    private lateinit var currentStep: List<View>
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
        normal = pinField(getString(R.string.new_normal_pin))
        normalConfirm = pinField(getString(R.string.confirm_new_pin))
        currentKeyboard = KeyboardToggle(this, listOf(current))
        normalKeyboard = KeyboardToggle(this, listOf(normal, normalConfirm))
        val rules = TextView(this).apply {
            text = getString(R.string.new_credential_note, NewCredential.MIN_NEW_PIN_LENGTH, NewCredential.MIN_PASSPHRASE_LENGTH)
            setTextColor(getColor(R.color.text_dim))
        }
        error = TextView(this).apply { setTextColor(getColor(R.color.danger)); gravity = Gravity.CENTER }
        spinner = ProgressBar(this).apply { isIndeterminate = true; visibility = View.GONE }
        val save = Button(this).apply { text = getString(R.string.save_pins); setOnClickListener { onSave() } }
        val cancel = Button(this).apply { text = getString(R.string.cancel); setOnClickListener { finish() } }
        confirmCurrent = Button(this).apply { text = getString(R.string.confirm_current); setOnClickListener { onConfirmCurrent() } }
        back = Button(this).apply { text = getString(R.string.back); setOnClickListener { showNewStep() } }
        val normalRow = normalKeyboard.row(normal)
        newStep = listOf(text(R.string.normal_heading, 24f, R.color.text), rules, normalRow, normalConfirm, save, cancel)
        currentStep = listOf(text(R.string.confirm_current_pin_title, 24f, R.color.text), currentKeyboard.row(current), confirmCurrent, back)

        listOf<View>(
            newStep[0], rules, normalRow, normalConfirm,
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
        setOnCurrentStep(false)
        normal.requestFocus()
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

    private fun clearFields() {
        listOf(current, normal, normalConfirm).forEach { it.text.clear() }
        listOf(currentKeyboard, normalKeyboard).forEach { it.show(false) }
        showNewStep()
    }

    private fun onSave() {
        val (typedPin, typedConfirm) = listOf(normal, normalConfirm).map { PinActivity.takeUtf8(it.text) }
        val problem = NewCredential.problem(this, typedPin, typedConfirm, normalKeyboard.letters)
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
        val raw = listOf(PinActivity.takeUtf8(current.text), newPin.copyOf())
        val (cur, nor) = raw
        val wipeRaw = { raw.forEach { it.fill(0) } }
        if (cur.isEmpty()) {
            wipeRaw()
            return showError(getString(R.string.current_pin_needed))
        }
        val typed = listOf(cur, nor, ByteArray(0))
        confirmCurrent.isEnabled = false
        error.text = ""
        BindingIds.read { ids ->
            ScreenLockAuth.bindUnder(this, typed, ids, Settings.screenLockAtUnlock(this), { bound ->
                wipeRaw()
                send(bound)
            }, { failure ->
                wipeRaw()
                showError(ScreenLockAuth.message(this, failure))
            })
        }
    }

    private fun send(bound: BoundPins) {
        setChanging(true)
        error.text = getString(R.string.changing_pins)
        val before = Attempts.count(this)
        val arg = bound.withBindings(JSONObject().put("duressMode", MODE_KEEP)).toString()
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
        private const val MODE_KEEP = "keep"
    }
}
