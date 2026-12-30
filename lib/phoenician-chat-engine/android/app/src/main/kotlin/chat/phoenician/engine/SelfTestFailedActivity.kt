package chat.phoenician.engine

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

class SelfTestFailedActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val pad = (24 * resources.displayMetrics.density).toInt()
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 2, pad, pad)
            gravity = Gravity.CENTER_HORIZONTAL
        }
        val message = TextView(this).apply {
            text = getString(R.string.self_test_failed, getString(R.string.app_name))
            textSize = 18f
            setTextColor(getColor(R.color.text))
        }
        val close = Button(this).apply {
            text = getString(R.string.close)
            setOnClickListener { finishAndRemoveTask() }
        }
        listOf<View>(message, close).forEach {
            column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 })
        }
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
    }

    override fun onDestroy() {
        super.onDestroy()
        if (isFinishing) android.os.Process.killProcess(android.os.Process.myPid())
    }

    companion object {
        fun open(context: Context) {
            context.startActivity(
                Intent(context, SelfTestFailedActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
            )
        }
    }
}
