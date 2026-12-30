package chat.phoenician.engine

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

class AfterCreateActivity : Activity() {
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
            text = getString(R.string.duress_ask_title); textSize = 24f; setTextColor(getColor(R.color.text))
        }
        val notice = TextView(this).apply {
            text = getString(R.string.duress_notice); textSize = 14f; setTextColor(getColor(R.color.text_dim))
        }
        val yes = Button(this).apply {
            text = getString(R.string.duress_ask_yes)
            setOnClickListener {
                startActivity(Intent(this@AfterCreateActivity, DuressActivity::class.java))
                finish()
            }
        }
        val no = Button(this).apply { text = getString(R.string.duress_ask_no); setOnClickListener { finish() } }
        listOf<View>(title, notice, yes, no).forEach {
            column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 })
        }
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
    }

    companion object {
        fun openAboveMain(from: Activity) {
            from.startActivities(arrayOf(
                Intent(from, MainActivity::class.java),
                Intent(from, AfterCreateActivity::class.java),
            ))
        }
    }
}
