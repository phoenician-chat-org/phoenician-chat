package chat.phoenician.engine

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject

class CredentialsActivity : Activity() {
    private val onLock: () -> Unit = { finish() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (!Session.unlocked) return finish()
        Session.onLock(onLock)
        NodeRuntime.request("app:state", "") { json ->
            if (!isFinishing) buildUi(JSONObject(json).optJSONObject("value")?.optJSONObject("roomScreenLock"))
        }
    }

    override fun onDestroy() {
        Session.offLock(onLock)
        super.onDestroy()
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        Session.touch()
    }

    private fun buildUi(rooms: JSONObject?) {
        val pad = (24 * resources.displayMetrics.density).toInt()
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 2, pad, pad)
            gravity = Gravity.CENTER_HORIZONTAL
        }
        fun text(res: Int, size: Float = 14f, color: Int = R.color.text_dim) = TextView(this).apply {
            text = getString(res); textSize = size; setTextColor(getColor(color))
        }
        fun heading(res: Int) = text(res, 18f, R.color.text).apply { setPadding(0, pad, 0, 0) }
        fun opens(res: Int, screen: Class<out Activity>) = Button(this).apply {
            text = getString(res)
            setOnClickListener { startActivity(Intent(this@CredentialsActivity, screen)) }
        }
        val normalSection = listOf<View>(
            heading(R.string.normal_heading),
            opens(R.string.normal_button, NormalPinActivity::class.java),
        )
        val duressSection = listOf<View>(
            heading(R.string.duress_heading),
            text(R.string.duress_notice),
            opens(R.string.duress_button, DuressActivity::class.java),
        )
        val screenLockOn = rooms?.optBoolean("on") ?: Settings.screenLockAtUnlock(this)
        val pending = rooms?.optBoolean("pending") == true
        val screenLock = if (Build.VERSION.SDK_INT < 30) emptyList<View>() else listOfNotNull<View>(
            appSwitchRow(this, getString(R.string.screen_lock_mode), labelFillsRow = true).apply {
                view.setPadding(0, pad, 0, view.paddingBottom)
                toggle.isChecked = screenLockOn
                toggle.isEnabled = rooms?.optBoolean("toggles", true) ?: true
                paintAppSwitchState(state, screenLockOn)
                toggle.setOnCheckedChangeListener { _, on ->
                    startActivity(
                        Intent(this@CredentialsActivity, RekeyActivity::class.java)
                            .putExtra(RekeyActivity.EXTRA_TURN_ON, on)
                            .putExtra(RekeyActivity.EXTRA_ROOMS, rooms != null),
                    )
                    finish()
                }
            }.view,
            text(R.string.screen_lock_mode_hint),
            if (pending) text(R.string.screen_lock_pending, color = R.color.text) else null,
        )
        val close = Button(this).apply { text = getString(R.string.close); setOnClickListener { finish() } }

        (listOf<View>(text(R.string.credentials_title, 24f, R.color.text)) + normalSection + duressSection + screenLock + close)
            .forEach { column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 }) }
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
    }

    companion object {
        /** android/node/dispatch.js#splitSecrets: u16 BE length before every field but the last. */
        fun frame(fields: List<ByteArray>): ByteArray {
            val out = ByteArray(fields.dropLast(1).sumOf { 2 + it.size } + fields.last().size)
            var at = 0
            fields.forEachIndexed { i, field ->
                if (i < fields.size - 1) {
                    out[at++] = (field.size shr 8).toByte()
                    out[at++] = field.size.toByte()
                }
                field.copyInto(out, at)
                at += field.size
            }
            return out
        }
    }
}
