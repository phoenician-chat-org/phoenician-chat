package chat.phoenician.engine

import android.os.Build
import android.view.View
import android.view.WindowInsets

// Android 15+ is edge to edge without adjustResize; older versions already inset (docs/DESIGN.md).
fun View.padForSystemBars() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) return
    setOnApplyWindowInsetsListener { v, insets ->
        val i = insets.getInsets(
            WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime(),
        )
        v.setPadding(i.left, i.top, i.right, i.bottom)
        WindowInsets.CONSUMED
    }
}
