package chat.phoenician.engine

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class ScanActivity : Activity(), LifecycleOwner {
    private val registry = LifecycleRegistry(this)
    override val lifecycle: Lifecycle get() = registry

    private lateinit var preview: PreviewView
    private lateinit var message: TextView
    private var analysisThread: ExecutorService? = null
    private val reader = MultiFormatReader().apply {
        setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE)))
    }
    @Volatile private var found = false
    private val onLock: () -> Unit = { finish() }
    private val gate by lazy { intent.getBooleanExtra(EXTRA_GATE, false) }
    private val words by lazy { if (gate) GATE_WORDS else UNLOCKED_WORDS }

    private fun allowedNow() = if (gate) !Session.unlocked else Session.unlocked

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        registry.currentState = Lifecycle.State.CREATED
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (!allowedNow()) return finish()
        Session.onLock(onLock)
        setResult(RESULT_CANCELED)
        buildUi()
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            startCamera()
        } else {
            message.text = getString(words.permission)
            requestPermissions(arrayOf(Manifest.permission.CAMERA), PERMISSION_REQUEST)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != PERMISSION_REQUEST || isFinishing) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) startCamera()
        else message.text = getString(words.denied)
    }

    override fun onStart() {
        super.onStart()
        registry.currentState = Lifecycle.State.STARTED
    }

    override fun onResume() {
        super.onResume()
        registry.currentState = Lifecycle.State.RESUMED
        if (!allowedNow()) finish()
    }

    override fun onPause() {
        registry.currentState = Lifecycle.State.STARTED
        super.onPause()
    }

    override fun onStop() {
        registry.currentState = Lifecycle.State.CREATED
        super.onStop()
    }

    override fun onDestroy() {
        registry.currentState = Lifecycle.State.DESTROYED
        Session.offLock(onLock)
        analysisThread?.shutdown()
        analysisThread = null
        super.onDestroy()
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        Session.touch()
    }

    private fun buildUi() {
        val pad = (24 * resources.displayMetrics.density).toInt()
        preview = PreviewView(this)
        message = TextView(this).apply {
            text = getString(words.hint)
            textSize = 16f
            setTextColor(getColor(R.color.text))
            gravity = Gravity.CENTER
        }
        val cancel = Button(this).apply { text = getString(R.string.cancel); setOnClickListener { finish() } }
        val bottom = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
            setBackgroundColor(getColor(R.color.background))
            addView(message, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            addView(cancel, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 })
        }
        setContentView(FrameLayout(this).apply {
            setBackgroundColor(getColor(R.color.background))
            addView(preview, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            addView(bottom, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
            padForSystemBars()
        })
    }

    private fun startCamera() {
        message.text = getString(words.hint)
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            if (isFinishing || isDestroyed) return@addListener
            val provider = try {
                future.get()
            } catch (_: Exception) {
                message.text = getString(words.unavailable)
                return@addListener
            }
            val thread = Executors.newSingleThreadExecutor()
            analysisThread = thread
            val shown = Preview.Builder().build().also { it.setSurfaceProvider(preview.surfaceProvider) }
            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()
                .also { it.setAnalyzer(thread) { image -> analyze(image) } }
            try {
                provider.unbindAll()
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, shown, analysis)
            } catch (_: Exception) {
                message.text = getString(words.unavailable)
            }
        }, mainExecutor)
    }

    private fun analyze(image: ImageProxy) {
        image.use {
            if (found) return
            val text = decode(it) ?: return
            if (text.isEmpty() || text.length > MAX_TEXT_LENGTH) return
            found = true
            runOnUiThread { deliver(text) }
        }
    }

    private fun decode(image: ImageProxy): String? {
        val luma = image.planes[0]
        val bytes = ByteArray(luma.buffer.remaining()).also { luma.buffer.get(it) }
        val source = try {
            PlanarYUVLuminanceSource(bytes, luma.rowStride, image.height, 0, 0, image.width, image.height, false)
        } catch (_: IllegalArgumentException) {
            return null
        }
        return try {
            reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
        } catch (_: ReaderException) {
            null
        } finally {
            reader.reset()
        }
    }

    private fun deliver(text: String) {
        if (isFinishing || !allowedNow()) return
        if (text.length <= MAX_TEXT_LENGTH) {
            val result = Intent().putExtra(EXTRA_TEXT, text)
                .putExtra(EXTRA_PURPOSE, intent.getStringExtra(EXTRA_PURPOSE))
                .putExtra(EXTRA_NETWORK, intent.getStringExtra(EXTRA_NETWORK))
            setResult(RESULT_OK, result)
        }
        finish()
    }

    private class Words(val hint: Int, val permission: Int, val denied: Int, val unavailable: Int)

    companion object {
        const val EXTRA_TEXT = "text"
        const val EXTRA_GATE = "gate"
        const val EXTRA_PURPOSE = "purpose"
        const val EXTRA_NETWORK = "network"
        const val MAX_TEXT_LENGTH = 2600
        private const val PERMISSION_REQUEST = 1
        private val UNLOCKED_WORDS = Words(R.string.scan_hint, R.string.scan_permission, R.string.scan_denied, R.string.scan_unavailable)
        private val GATE_WORDS = Words(
            R.string.tor_bridge_scan_hint, R.string.tor_bridge_scan_permission,
            R.string.tor_bridge_scan_denied, R.string.tor_bridge_scan_unavailable,
        )
    }
}
