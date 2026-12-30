package chat.phoenician.engine

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PersistableBundle
import android.provider.DocumentsContract
import android.util.Base64
import android.view.WindowManager
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.ByteArrayInputStream

class MainActivity : Activity() {
    private var web: WebView? = null
    private var proxy: JavaScriptReplyProxy? = null
    private val early = ArrayList<String>()
    private var resumed = false
    private var backRegistered = false
    private var pendingPick: ValueCallback<Array<Uri>>? = null
    private var pendingSave: PendingSave? = null
    private var pendingVaultPick: PendingReply? = null
    private val backToContacts: Any? = if (Build.VERSION.SDK_INT >= 33) OnBackInvokedCallback { web?.goBack() } else null

    private val onEvent: (String) -> Unit = { json ->
        val message = "{\"event\":$json}"
        val p = proxy
        if (p != null) p.postMessage(message) else if (early.size < 256) early += message
    }
    private val onLock: () -> Unit = {
        if (resumed) startActivity(Intent(this, PinActivity::class.java))
        finish()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (!Session.unlocked || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            Session.lock()
            startActivity(Intent(this, PinActivity::class.java))
            finish()
            return
        }
        WebView.setWebContentsDebuggingEnabled(false)
        val view = WebView(this)
        view.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            domStorageEnabled = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            setGeolocationEnabled(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_NO_CACHE
            safeBrowsingEnabled = false // would send URL hashes off the device
            saveFormData = false
            mediaPlaybackRequiresUserGesture = true
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
                WebAssets.serve(this@MainActivity, request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) = updateBack()
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) = request.deny()
            override fun onShowFileChooser(
                webView: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams,
            ): Boolean {
                pickImage(callback, params)
                return true
            }
        }
        WebViewCompat.addWebMessageListener(view, "phoenicianPort", setOf(WebAssets.ORIGIN)) { _, message, origin, isMainFrame, reply ->
            if (!isMainFrame || origin.toString() != WebAssets.ORIGIN) return@addWebMessageListener
            onPageMessage(message.data ?: return@addWebMessageListener, reply)
        }
        NodeRuntime.addListener(onEvent)
        Session.onLock(onLock)
        web = view
        setContentView(FrameLayout(this).apply {
            addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            padForSystemBars()
        })
        view.loadUrl("${WebAssets.ORIGIN}${WebAssets.PREFIX}index.html")
    }

    private fun onPageMessage(data: String, reply: JavaScriptReplyProxy) {
        if (proxy == null) {
            proxy = reply
            early.forEach(reply::postMessage)
            early.clear()
        }
        val request = try {
            JSONObject(data)
        } catch (_: Exception) {
            return
        }
        val id = request.optInt("id", -1)
        val channel = request.optString("channel", "")
        if (id < 0 || channel.isEmpty()) return
        if (data.length > requestCap(channel)) {
            if (channel == "image:save") reply.postMessage("{\"id\":$id,\"result\":$NOT_SAVED}")
            return
        }
        if (channel == "session:lock") {
            reply.postMessage("{\"id\":$id,\"result\":{\"ok\":true,\"value\":true}}")
            Session.lock()
            return
        }
        if (channel == "credentials:open") {
            reply.postMessage("{\"id\":$id,\"result\":{\"ok\":true,\"value\":true}}")
            if (Session.unlocked) startActivity(Intent(this, CredentialsActivity::class.java))
            return
        }
        if (channel == "new-identity:open") {
            reply.postMessage("{\"id\":$id,\"result\":{\"ok\":true,\"value\":true}}")
            if (Session.unlocked) startActivity(Intent(this, NewIdentityActivity::class.java))
            return
        }
        if (channel == "updates:install-allowed") {
            val allowed = BuildConfig.UPDATES && packageManager.canRequestPackageInstalls()
            reply.postMessage("{\"id\":$id,\"result\":{\"ok\":true,\"value\":$allowed}}")
            return
        }
        if (channel == "updates:allow-installs") {
            reply.postMessage("{\"id\":$id,\"result\":{\"ok\":true,\"value\":${BuildConfig.UPDATES}}}")
            if (BuildConfig.UPDATES && Session.unlocked) {
                startActivity(Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
            }
            return
        }
        if (channel == "scan:open") {
            reply.postMessage("{\"id\":$id,\"result\":{\"ok\":true,\"value\":true}}")
            if (Session.unlocked) startActivityForResult(scanIntent(request.optJSONObject("arg")), SCAN_REQUEST)
            return
        }
        if (channel == "image:save") {
            saveImage(id, request.optJSONObject("arg"), reply)
            return
        }
        if (channel == "text:copy") {
            val copied = copySensitive(request.optString("arg", ""))
            reply.postMessage("{\"id\":$id,\"result\":{\"ok\":true,\"value\":$copied}}")
            return
        }
        if (channel == "vault:pick") {
            pickSealedFile(id, reply)
            return
        }
        val arg = request.opt("arg")
        val argJson = if (arg == null || arg == JSONObject.NULL) "" else arg.toString()
        NodeRuntime.request(channel, argJson) { result ->
            if (web != null) reply.postMessage("{\"id\":$id,\"result\":$result}")
        }
    }

    private fun saveImage(id: Int, arg: JSONObject?, reply: JavaScriptReplyProxy) {
        val mime = arg?.optString("mime", "") ?: ""
        val name = arg?.optString("name", "") ?: ""
        val bytes = try {
            Base64.decode(arg?.optString("bytes", "") ?: "", Base64.DEFAULT)
        } catch (_: IllegalArgumentException) {
            null
        }
        if (!Session.unlocked || bytes == null || bytes.isEmpty() || !savable(mime, name, bytes)) {
            bytes?.fill(0)
            reply.postMessage("{\"id\":$id,\"result\":$NOT_SAVED}")
            return
        }
        finishSave(null)
        pendingSave = PendingSave(id, bytes, reply)
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime)
            .putExtra(Intent.EXTRA_TITLE, name)
        try {
            startActivityForResult(intent, SAVE_REQUEST)
        } catch (_: Exception) {
            finishSave(SAVE_CANCELLED)
        }
    }

    private fun copySensitive(text: String): Boolean {
        if (!Session.unlocked || text.isEmpty()) return false
        val clip = ClipData.newPlainText("", text)
        clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        return try {
            getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun requestCap(channel: String): Int {
        val images = resources.getInteger(R.integer.max_image_request_chars)
        return when (channel) {
            "image:send" -> images
            in SEALED_FILE_CHANNELS -> maxOf(images, SEALED_FILE_REQUEST_CHARS)
            else -> MAX_REQUEST_CHARS
        }
    }

    private fun savable(mime: String, name: String, bytes: ByteArray): Boolean {
        if (mime in IMAGE_TYPES) return SAVE_NAME.matches(name)
        return mime == SEALED_TYPE && SEALED_NAME.matches(name) && bytes.size <= SEALED_FILE_MAX_BYTES &&
            bytes.size >= SEALED_MAGIC.size && SEALED_MAGIC.indices.all { bytes[it] == SEALED_MAGIC[it] }
    }

    private fun pickSealedFile(id: Int, reply: JavaScriptReplyProxy) {
        finishVaultPick(null)
        if (!Session.unlocked) {
            reply.postMessage("{\"id\":$id,\"result\":$NOT_PICKED}")
            return
        }
        pendingVaultPick = PendingReply(id, reply)
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
        try {
            startActivityForResult(intent, VAULT_PICK_REQUEST)
        } catch (_: Exception) {
            finishVaultPick(null)
        }
    }

    private fun onVaultPickResult(resultCode: Int, data: Intent?) {
        val uri = data?.data
        if (resultCode != RESULT_OK || uri == null || !Session.unlocked) {
            finishVaultPick(null)
            return
        }
        val bytes = readCapped(uri, SEALED_FILE_MAX_BYTES)
        if (bytes == null || bytes.isEmpty()) {
            finishVaultPick(null)
            return
        }
        val encoded = Base64.encodeToString(bytes, Base64.NO_WRAP)
        bytes.fill(0)
        finishVaultPick("\"$encoded\"")
    }

    private fun readCapped(uri: Uri, cap: Int): ByteArray? = try {
        contentResolver.openInputStream(uri)?.use { stream ->
            val buffer = ByteArray(cap + 1)
            var total = 0
            while (total <= cap) {
                val n = stream.read(buffer, total, buffer.size - total)
                if (n < 0) break
                total += n
            }
            if (total > cap) {
                buffer.fill(0)
                null
            } else {
                buffer.copyOf(total).also { buffer.fill(0) }
            }
        }
    } catch (_: Exception) {
        null
    }

    private fun finishVaultPick(value: String?) {
        val pick = pendingVaultPick ?: return
        pendingVaultPick = null
        if (web == null) return
        val result = if (value == null) NOT_PICKED else "{\"ok\":true,\"value\":$value}"
        pick.reply.postMessage("{\"id\":${pick.id},\"result\":$result}")
    }

    private fun onSaveResult(resultCode: Int, data: Intent?) {
        val save = pendingSave ?: return
        val uri = data?.data
        if (resultCode != RESULT_OK || uri == null) {
            finishSave(SAVE_CANCELLED)
            return
        }
        if (!Session.unlocked || !writeDocument(uri, save.bytes)) {
            deleteDocument(uri)
            finishSave(null)
            return
        }
        finishSave(SAVE_DONE)
    }

    private fun writeDocument(uri: Uri, bytes: ByteArray): Boolean = try {
        contentResolver.openOutputStream(uri, "wt")?.use { it.write(bytes) } != null
    } catch (_: Exception) {
        false
    }

    private fun deleteDocument(uri: Uri) {
        try {
            DocumentsContract.deleteDocument(contentResolver, uri)
        } catch (_: Exception) {
        }
    }

    private fun finishSave(value: String?) {
        val save = pendingSave ?: return
        pendingSave = null
        save.bytes.fill(0)
        if (web == null) return
        val result = if (value == null) NOT_SAVED else "{\"ok\":true,\"value\":\"$value\"}"
        save.reply.postMessage("{\"id\":${save.id},\"result\":$result}")
    }

    private fun pickImage(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams) {
        pendingPick?.onReceiveValue(null)
        pendingPick = null
        val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim() }.filter { it.isNotEmpty() }
        if (!Session.unlocked || params.mode != WebChromeClient.FileChooserParams.MODE_OPEN || types.isEmpty() || !IMAGE_TYPES.containsAll(types)) {
            callback.onReceiveValue(null)
            return
        }
        val intent = Intent(Intent.ACTION_GET_CONTENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("image/*")
            .putExtra(Intent.EXTRA_MIME_TYPES, IMAGE_TYPES.toTypedArray())
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, false)
        pendingPick = callback
        try {
            startActivityForResult(intent, PICK_REQUEST)
        } catch (_: Exception) {
            pendingPick = null
            callback.onReceiveValue(null)
        }
    }

    private fun scanIntent(arg: JSONObject?): Intent {
        val intent = Intent(this, ScanActivity::class.java)
        val purpose = arg.textOf("purpose")
        val network = arg.textOf("network")
        if (SCAN_PURPOSE.matches(purpose)) intent.putExtra(ScanActivity.EXTRA_PURPOSE, purpose)
        if (SCAN_NETWORK.matches(network)) intent.putExtra(ScanActivity.EXTRA_NETWORK, network)
        return intent
    }

    private fun JSONObject?.textOf(name: String): String = if (this == null || isNull(name)) "" else optString(name, "")

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == PICK_REQUEST) {
            val callback = pendingPick
            pendingPick = null
            callback?.onReceiveValue(if (Session.unlocked) WebChromeClient.FileChooserParams.parseResult(resultCode, data) else null)
            return
        }
        if (requestCode == SAVE_REQUEST) {
            onSaveResult(resultCode, data)
            return
        }
        if (requestCode == VAULT_PICK_REQUEST) {
            onVaultPickResult(resultCode, data)
            return
        }
        if (requestCode != SCAN_REQUEST || resultCode != RESULT_OK) return
        if (!Session.unlocked) return
        val text = data?.getStringExtra(ScanActivity.EXTRA_TEXT) ?: return
        if (text.length > ScanActivity.MAX_TEXT_LENGTH) return
        val event = JSONObject().put("type", "scan").put("text", text)
        data.getStringExtra(ScanActivity.EXTRA_PURPOSE)?.takeIf(SCAN_PURPOSE::matches)?.let { event.put("purpose", it) }
        data.getStringExtra(ScanActivity.EXTRA_NETWORK)?.takeIf(SCAN_NETWORK::matches)?.let { event.put("network", it) }
        onEvent(event.toString())
    }

    private fun updateBack() {
        if (Build.VERSION.SDK_INT < 33) return
        val wanted = web?.canGoBack() == true
        if (wanted == backRegistered) return
        val callback = backToContacts as OnBackInvokedCallback
        if (wanted) onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
        else onBackInvokedDispatcher.unregisterOnBackInvokedCallback(callback)
        backRegistered = wanted
    }

    @Deprecated("Below API 33 only; updateBack() handles 33+")
    override fun onBackPressed() {
        val view = web
        if (view != null && view.canGoBack()) view.goBack() else super.onBackPressed()
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        Session.touch()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        Notifier.chatVisible(true)
        if (!Session.unlocked) onLock()
    }

    override fun onPause() {
        super.onPause()
        resumed = false
        Notifier.chatVisible(false)
    }

    override fun onDestroy() {
        NodeRuntime.removeListener(onEvent)
        Session.offLock(onLock)
        pendingPick?.onReceiveValue(null)
        pendingPick = null
        pendingSave?.bytes?.fill(0)
        pendingSave = null
        proxy = null
        early.clear()
        web?.apply {
            clearHistory()
            clearCache(true)
            loadUrl("about:blank")
            destroy()
        }
        web = null
        super.onDestroy()
    }

    private companion object {
        const val SCAN_REQUEST = 1
        const val PICK_REQUEST = 2
        const val SAVE_REQUEST = 3
        const val VAULT_PICK_REQUEST = 4
        val SCAN_PURPOSE = Regex("add|connect|device")
        val SCAN_NETWORK = Regex("[a-z]{1,16}")
        const val MAX_REQUEST_CHARS = 64 * 1024
        const val SAVE_DONE = "saved"
        const val SAVE_CANCELLED = "cancelled"
        const val NOT_SAVED = "{\"ok\":false,\"error\":\"Not saved.\"}"
        val IMAGE_TYPES = listOf("image/jpeg", "image/png")
        const val NOT_PICKED = "{\"ok\":false,\"error\":\"Nothing picked.\"}"
        const val SEALED_TYPE = "application/octet-stream"
        // VAULT_FILE_MAX_BYTES in phoenician-core js/lib/vault.js
        const val SEALED_FILE_MAX_BYTES = 278668
        const val SEALED_FILE_REQUEST_CHARS = 524288
        val SEALED_MAGIC = byteArrayOf(0x50, 0x48, 0x56, 0x31)
        val SEALED_FILE_CHANNELS = setOf("image:save", "vault:open")
        val SEALED_NAME = Regex("phoenician-\\d{8}-\\d{6}\\.phv")
        val SAVE_NAME = Regex("phoenician-\\d{8}-\\d{6}\\.(jpg|png)")
    }

    private class PendingSave(val id: Int, val bytes: ByteArray, val reply: JavaScriptReplyProxy)

    private class PendingReply(val id: Int, val reply: JavaScriptReplyProxy)
}

object WebAssets {
    const val ORIGIN = "https://appassets.androidplatform.net"
    const val PREFIX = "/web/"

    // Same policy as desktop/main.js (android/assets.mjs#CSP).
    private const val CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; " +
        "img-src 'self' blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'"

    private val MIME = mapOf(
        "html" to "text/html",
        "js" to "text/javascript",
        "css" to "text/css",
        "woff2" to "font/woff2",
        "svg" to "image/svg+xml",
    )

    fun serve(activity: Activity, url: Uri): WebResourceResponse {
        val path = url.path ?: ""
        val ok = url.scheme == "https" && "${url.scheme}://${url.host}" == ORIGIN && url.port == -1 &&
            path.startsWith(PREFIX) && !path.contains("..") && !path.contains('\\') && !path.contains("//")
        if (ok) {
            val rel = path.removePrefix(PREFIX)
            val mime = MIME[rel.substringAfterLast('.', "")]
            if (mime != null) {
                try {
                    val bytes = activity.assets.open("web/$rel").use { it.readBytes() }
                    return WebResourceResponse(mime, if (mime == "font/woff2") null else "utf-8", 200, "OK", headers(), ByteArrayInputStream(bytes))
                } catch (_: java.io.IOException) {
                    // fall through to 404
                }
            }
        }
        return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers(), ByteArrayInputStream(ByteArray(0)))
    }

    private fun headers() = mapOf(
        "Content-Security-Policy" to CSP,
        "Cache-Control" to "no-store",
        "X-Content-Type-Options" to "nosniff",
    )
}
