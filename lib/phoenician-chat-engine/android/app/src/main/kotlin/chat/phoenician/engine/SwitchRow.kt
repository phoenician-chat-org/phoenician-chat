package chat.phoenician.engine

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.TextView

class SwitchRow(val view: LinearLayout, val toggle: Switch, val state: TextView)

fun appSwitchTint(context: Context) = ColorStateList(
    arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
    intArrayOf(context.getColor(R.color.accent), context.getColor(R.color.text_dim)),
)

fun appSwitchRow(context: Context, label: String, labelFillsRow: Boolean = false): SwitchRow {
    val density = context.resources.displayMetrics.density
    val tint = appSwitchTint(context)
    val toggle = Switch(context).apply {
        contentDescription = label
        thumbTintList = tint
        trackTintList = tint
    }
    val state = TextView(context).apply {
        setTypeface(typeface, Typeface.BOLD)
        val gap = (6 * density).toInt()
        setPadding(gap, 0, 0, 0)
        width = listOf(R.string.half_on, R.string.half_off)
            .maxOf { paint.measureText(context.getString(it)) }.toInt() + gap * 2
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }
    val view = LinearLayout(context).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        val rowPad = (10 * density).toInt()
        setPadding(0, rowPad, 0, rowPad)
        val labelView = TextView(context).apply {
            text = context.getString(R.string.half_tor_state, label)
            setTextColor(context.getColor(R.color.text))
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        if (labelFillsRow) addView(labelView, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        else addView(labelView)
        addView(state)
        addView(toggle)
    }
    return SwitchRow(view, toggle, state)
}

fun paintAppSwitchState(state: TextView, on: Boolean) {
    state.text = state.context.getString(if (on) R.string.half_on else R.string.half_off)
    state.setTextColor(state.context.getColor(if (on) R.color.success else R.color.danger))
}
