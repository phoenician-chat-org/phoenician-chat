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
import android.widget.ScrollView
import android.widget.TextView
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import org.json.JSONObject

class KeepWipePinActivity : Activity() {
    private lateinit var pin: EditText
    private lateinit var keyboard: KeyboardToggle
    private lateinit var error: TextView
    private lateinit var keep: Button
    private lateinit var skip: Button
    private val onLock: () -> Unit = { finish() }
    private val backSkips: Any? = if (Build.VERSION.SDK_INT >= 33) OnBackInvokedCallback { skip() } else null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (!Session.unlocked) return finish()
        Session.onLock(onLock)
        buildUi()
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, backSkips as OnBackInvokedCallback)
        }
    }

    override fun onDestroy() {
        Session.offLock(onLock)
        super.onDestroy()
    }

    override fun onPause() {
        super.onPause()
        if (::pin.isInitialized) {
            pin.text.clear()
            keyboard.show(false)
        }
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        Session.touch()
    }

    @Deprecated("Below API 33 only; the OnBackInvokedCallback handles 33+")
    override fun onBackPressed() {
        skip()
    }

    private fun buildUi() {
        val pad = (24 * resources.displayMetrics.density).toInt()
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 2, pad, pad)
            gravity = Gravity.CENTER_HORIZONTAL
        }
        val title = TextView(this).apply {
            text = getString(R.string.keep_wipe_title); textSize = 24f; setTextColor(getColor(R.color.text))
        }
        val explanation = TextView(this).apply { text = getString(R.string.keep_wipe_text); setTextColor(getColor(R.color.text_dim)) }
        pin = EditText(this).apply {
            hint = getString(R.string.keep_wipe_title)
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
            setOnEditorActionListener { _, action, _ -> (action == EditorInfo.IME_ACTION_DONE).also { if (it) keep() } }
        }
        keyboard = KeyboardToggle(this, listOf(pin))
        error = TextView(this).apply { setTextColor(getColor(R.color.danger)); gravity = Gravity.CENTER }
        keep = Button(this).apply { text = getString(R.string.keep_wipe_keep); setOnClickListener { keep() } }
        skip = Button(this).apply { text = getString(R.string.keep_wipe_skip); setOnClickListener { skip() } }
        listOf(title, explanation, keyboard.row(pin), error, keep, skip).forEach {
            column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 })
        }
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
        pin.requestFocus()
    }

    private fun working(on: Boolean) {
        keep.isEnabled = !on
        skip.isEnabled = !on
    }

    private fun keep() {
        if (!keep.isEnabled) return
        val wait = Attempts.waitSeconds(this)
        if (wait > 0) {
            pin.text.clear()
            return showError(getString(R.string.too_many_attempts, wait))
        }
        val raw = PinActivity.takeUtf8(pin.text)
        if (raw.isEmpty()) return
        working(true)
        error.text = ""
        BindingIds.read { ids ->
            ScreenLockAuth.bindUnder(this, listOf(raw), ids, Settings.screenLockAtUnlock(this), { bound ->
                raw.fill(0)
                send(bound)
            }, { failure ->
                raw.fill(0)
                showError(ScreenLockAuth.message(this, failure))
            })
        }
    }

    private fun send(bound: BoundPins) {
        val before = Attempts.count(this)
        val arg = bound.withBindings(JSONObject())
        NodeRuntime.request("profile:keep-wipe-pin", if (arg.length() == 0) "" else arg.toString(), bound.secret()) { json ->
            val reply = JSONObject(json)
            when {
                !reply.optBoolean("ok") -> {
                    Attempts.uncount(this, before)
                    showError(reply.optString("error", getString(R.string.error_generic)))
                }
                reply.optBoolean("value") -> {
                    Attempts.reset(this)
                    finish()
                }
                else -> showError(getString(R.string.incorrect_pin))
            }
        }
    }

    private fun skip() {
        if (!skip.isEnabled) return
        working(true)
        pin.text.clear()
        NodeRuntime.request("profile:keep-wipe-pin", "", ByteArray(0)) { finish() }
    }

    private fun showError(message: String) {
        error.text = message
        working(false)
    }
}
