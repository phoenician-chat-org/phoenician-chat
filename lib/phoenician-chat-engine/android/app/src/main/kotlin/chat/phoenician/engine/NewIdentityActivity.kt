package chat.phoenician.engine

import android.app.Activity
import android.content.Intent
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
import org.json.JSONObject

class NewIdentityActivity : Activity() {
    private lateinit var pin: EditText
    private lateinit var keyboard: KeyboardToggle
    private lateinit var error: TextView
    private lateinit var submit: Button
    private val onLock: () -> Unit = { finish() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (!Session.unlocked) return finish()
        Session.onLock(onLock)
        buildUi()
    }

    override fun onDestroy() {
        Session.offLock(onLock)
        super.onDestroy()
    }

    override fun onPause() {
        super.onPause()
        pin.text.clear()
        keyboard.show(false)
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
        val title = TextView(this).apply {
            text = getString(R.string.new_identity_title); textSize = 24f; setTextColor(getColor(R.color.text))
        }
        val explanation = TextView(this).apply { text = getString(R.string.new_identity_hint); setTextColor(getColor(R.color.text_dim)) }
        pin = EditText(this).apply {
            hint = getString(R.string.pin)
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
            imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_FLAG_NO_EXTRACT_UI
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
            setOnEditorActionListener { _, action, _ -> (action == EditorInfo.IME_ACTION_DONE).also { if (it) submit() } }
        }
        keyboard = KeyboardToggle(this, listOf(pin))
        error = TextView(this).apply { setTextColor(getColor(R.color.danger)); gravity = Gravity.CENTER }
        submit = Button(this).apply {
            text = getString(R.string.new_identity)
            setTextColor(getColor(R.color.danger))
            setOnClickListener { submit() }
        }
        val cancel = Button(this).apply { text = getString(R.string.cancel); setOnClickListener { finish() } }
        listOf(title, explanation, keyboard.row(pin), error, submit, cancel).forEach {
            column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 })
        }
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
        pin.requestFocus()
    }

    private fun submit() {
        if (!submit.isEnabled) return
        val wait = Attempts.waitSeconds(this)
        if (wait > 0) {
            pin.text.clear()
            return showError(getString(R.string.too_many_attempts, wait))
        }
        val raw = PinActivity.takeUtf8(pin.text)
        if (raw.isEmpty()) return showError(getString(R.string.current_pin_needed))
        submit.isEnabled = false
        error.text = ""
        BindingIds.read { ids ->
            ScreenLockAuth.bindUnder(this, listOf(raw), ids, Settings.screenLockAtUnlock(this), { bound ->
                raw.fill(0)
                delete(bound)
            }, { failure ->
                raw.fill(0)
                showError(ScreenLockAuth.message(this, failure))
            })
        }
    }

    private fun delete(bound: BoundPins) {
        error.text = getString(R.string.deleting_profile)
        val before = Attempts.count(this)
        val arg = bound.withBindings(JSONObject())
        NodeRuntime.request("profile:new-identity", if (arg.length() == 0) "" else arg.toString(), bound.secret()) { json ->
            val reply = JSONObject(json)
            when {
                !reply.optBoolean("ok") -> {
                    Attempts.uncount(this, before)
                    showError(reply.optString("error", getString(R.string.error_generic)))
                }
                reply.opt("value") is JSONObject -> {
                    Attempts.reset(this)
                    Settings.clearLoginDefaultsApplied(this)
                    Session.lock()
                    startActivity(Intent(this, PinActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
                    finish()
                }
                else -> showError(getString(R.string.incorrect_pin))
            }
        }
    }

    private fun showError(message: String) {
        error.text = message
        submit.isEnabled = true
    }
}
