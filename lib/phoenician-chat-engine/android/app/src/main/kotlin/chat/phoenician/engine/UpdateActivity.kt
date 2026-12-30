package chat.phoenician.engine

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.io.File
import java.security.MessageDigest
import org.json.JSONObject

class StagedUpdate private constructor(val file: File, val sha256: String, val size: Long, val versionCode: Long) {
    fun sameAs(other: StagedUpdate): Boolean =
        file == other.file && sha256 == other.sha256 && size == other.size && versionCode == other.versionCode

    fun into(intent: Intent): Intent = intent
        .putExtra(EXTRA_PATH, file.path)
        .putExtra(EXTRA_SHA256, sha256)
        .putExtra(EXTRA_SIZE, size)
        .putExtra(EXTRA_VERSION_CODE, versionCode)

    companion object {
        private const val EXTRA_PATH = "update.path"
        private const val EXTRA_SHA256 = "update.sha256"
        private const val EXTRA_SIZE = "update.size"
        private const val EXTRA_VERSION_CODE = "update.versionCode"
        private val SHA256_HEX = Regex("^[0-9a-f]{64}$")
        private val APK_NAME = Regex("^[A-Za-z0-9._-]+\\.apk$")

        fun fromReady(context: Context, ready: JSONObject?): StagedUpdate? {
            if (ready == null) return null
            return of(
                context,
                ready.optString("path", ""),
                ready.optString("sha256", ""),
                ready.optLong("size", 0),
                ready.optLong("versionCode", 0),
            )
        }

        fun fromIntent(context: Context, intent: Intent): StagedUpdate? = of(
            context,
            intent.getStringExtra(EXTRA_PATH) ?: "",
            intent.getStringExtra(EXTRA_SHA256) ?: "",
            intent.getLongExtra(EXTRA_SIZE, 0),
            intent.getLongExtra(EXTRA_VERSION_CODE, 0),
        )

        private fun of(context: Context, path: String, sha256: String, size: Long, versionCode: Long): StagedUpdate? {
            if (!BuildConfig.UPDATES || path.isEmpty() || !SHA256_HEX.matches(sha256) || size <= 0 || versionCode <= 0) return null
            return try {
                val dir = File(NodeRuntime.dataDir(context), UpdateFile.UPDATE_DIR).canonicalFile
                val file = File(path).canonicalFile
                if (file.parentFile == dir && APK_NAME.matches(file.name)) StagedUpdate(file, sha256, size, versionCode) else null
            } catch (_: Exception) {
                null
            }
        }
    }
}

object UpdateFile {
    const val UPDATE_DIR = "update"

    fun verify(context: Context, staged: StagedUpdate): PackageInfo? = try {
        val packages = context.packageManager
        @Suppress("DEPRECATION")
        val own = packages.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        @Suppress("DEPRECATION")
        val archive = if (staged.file.isFile && staged.file.length() == staged.size) {
            packages.getPackageArchiveInfo(staged.file.path, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            null
        }
        val ownSigners = signers(own)
        when {
            archive == null || ownSigners == null -> null
            archive.packageName != context.packageName -> null
            archive.longVersionCode != staged.versionCode -> null
            staged.versionCode <= own.longVersionCode -> null
            signers(archive) != ownSigners -> null
            else -> archive
        }
    } catch (_: Exception) {
        null
    }

    private fun signers(info: PackageInfo): Set<String>? {
        val certificates = info.signingInfo?.apkContentsSigners ?: return null
        if (certificates.isEmpty()) return null
        return certificates.map { hex(MessageDigest.getInstance("SHA-256").digest(it.toByteArray())) }.toSet()
    }

    fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }
}

class UpdateActivity : Activity() {
    private lateinit var status: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (!BuildConfig.UPDATES || Session.unlocked) return finish()
        buildUi()
        if (intent.action == ACTION_STATUS) return onStatus(intent)
        if (savedInstanceState != null) {
            status.text = savedInstanceState.getCharSequence(STATUS_TEXT) ?: ""
            return
        }
        val staged = StagedUpdate.fromIntent(this, intent) ?: return finish()
        if (!packageManager.canRequestPackageInstalls()) {
            status.text = getString(R.string.update_allow_installs)
            startActivity(Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
            return
        }
        Thread({ install(staged) }, "update-install").start()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == ACTION_STATUS) onStatus(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::status.isInitialized) outState.putCharSequence(STATUS_TEXT, status.text)
    }

    private fun buildUi() {
        val pad = (24 * resources.displayMetrics.density).toInt()
        status = TextView(this).apply { setTextColor(getColor(R.color.text)); gravity = Gravity.CENTER }
        val close = Button(this).apply {
            text = getString(android.R.string.ok)
            setOnClickListener { finish() }
        }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 2, pad, pad)
            gravity = Gravity.CENTER_HORIZONTAL
            addView(status)
            addView(close)
        }
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
    }

    private fun install(staged: StagedUpdate) {
        val verified = UpdateFile.verify(this, staged) ?: return runOnUiThread { showFailed(null) }
        runOnUiThread { status.text = getString(R.string.update_ready, verified.versionName ?: "") }
        if (!commit(staged)) runOnUiThread { showFailed(null) }
    }

    private fun commit(staged: StagedUpdate): Boolean {
        val installer = packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(packageName)
            setSize(staged.size)
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
        }
        var sessionId: Int? = null
        return try {
            val id = installer.createSession(params)
            sessionId = id
            installer.openSession(id).use { session ->
                if (!copyVerified(staged, session)) {
                    session.abandon()
                    return false
                }
                val result = Intent(this, UpdateActivity::class.java).setAction(ACTION_STATUS)
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                session.commit(PendingIntent.getActivity(this, 0, result, flags).intentSender)
            }
            true
        } catch (_: Exception) {
            sessionId?.let { id ->
                try {
                    installer.abandonSession(id)
                } catch (_: Exception) {
                }
            }
            false
        }
    }

    private fun copyVerified(staged: StagedUpdate, session: PackageInstaller.Session): Boolean {
        val digest = MessageDigest.getInstance("SHA-256")
        var copied = 0L
        staged.file.inputStream().use { input ->
            session.openWrite(SESSION_APK, 0, staged.size).use { out ->
                val buffer = ByteArray(COPY_BUFFER_BYTES)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    copied += n
                    if (copied > staged.size) return false
                    digest.update(buffer, 0, n)
                    out.write(buffer, 0, n)
                }
                session.fsync(out)
            }
        }
        return copied == staged.size && UpdateFile.hex(digest.digest()) == staged.sha256
    }

    private fun onStatus(result: Intent) {
        when (result.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> confirmIntent(result)?.let { startActivity(it) } ?: showFailed(null)
            PackageInstaller.STATUS_SUCCESS -> finish()
            else -> showFailed(result.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE))
        }
    }

    private fun confirmIntent(result: Intent): Intent? = if (Build.VERSION.SDK_INT >= 33) {
        result.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
    } else {
        @Suppress("DEPRECATION")
        result.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
    }

    private fun showFailed(message: String?) {
        status.text = getString(R.string.update_failed, message ?: getString(R.string.error_generic))
    }

    companion object {
        private const val ACTION_STATUS = "chat.phoenician.engine.UPDATE_STATUS"
        private const val STATUS_TEXT = "status"
        private const val SESSION_APK = "base.apk"
        private const val COPY_BUFFER_BYTES = 64 * 1024
    }
}
