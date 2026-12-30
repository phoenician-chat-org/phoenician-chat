package chat.phoenician.engine

import android.content.Context
import android.os.Handler
import android.os.Looper
import java.io.File
import java.security.MessageDigest
import org.json.JSONObject

object NodeRuntime {
    const val SELF_TEST_FAILED_EXIT_CODE = 70

    private val main = Handler(Looper.getMainLooper())
    private var started = false
    private var selfTestFailed = false
    private var ready = false
    private var nextId = 1
    private val replies = HashMap<Int, (String) -> Unit>()
    private val queued = ArrayList<() -> Unit>()
    private val listeners = LinkedHashSet<(String) -> Unit>()

    @JvmStatic private external fun startNode(args: Array<String>): Int
    @JvmStatic private external fun call(id: Int, channel: String, json: String, secret: ByteArray?): Boolean

    fun dataDir(context: Context): File = File(context.applicationContext.noBackupFilesDir, "profiles")

    fun start(context: Context) {
        if (selfTestFailed) return SelfTestFailedActivity.open(context.applicationContext)
        if (started) return
        started = true
        val app = context.applicationContext
        val entry = NodeAssets.install(app)
        System.loadLibrary("node")
        System.loadLibrary("phoenicianbridge")
        val dataDir = dataDir(app).apply { mkdirs() }
        val args = buildList {
            add("node")
            add(entry.path)
            add("--data-dir=${dataDir.path}")
            add("--native-lib-dir=${app.applicationInfo.nativeLibraryDir}")
            add("--version-code=${BuildConfig.VERSION_CODE}")
            add("--updates=${BuildConfig.UPDATES}")
        }.toTypedArray()
        // V8 wants a big stack.
        Thread(null, {
            val code = startNode(args)
            if (code == SELF_TEST_FAILED_EXIT_CODE) {
                main.post {
                    selfTestFailed = true
                    SelfTestFailedActivity.open(app)
                }
            } else {
                // Node exited (it shouldn't): nothing unlocked may outlive it.
                android.os.Process.killProcess(android.os.Process.myPid())
            }
        }, "node", 64L * 1024 * 1024).start()
    }

    // [secret] (a PIN) is zeroed once native code has copied it.
    fun request(channel: String, argJson: String, secret: ByteArray? = null, onResult: (String) -> Unit) {
        main.post {
            val send = {
                val id = nextId++
                replies[id] = onResult
                val accepted = call(id, channel, argJson, secret)
                secret?.fill(0)
                if (!accepted) {
                    replies.remove(id)
                    onResult(JSONObject().put("ok", false).put("error", "not ready").toString())
                }
            }
            if (ready) send() else queued += send
        }
    }

    fun addListener(listener: (String) -> Unit) {
        main.post { listeners += listener }
    }

    fun removeListener(listener: (String) -> Unit) {
        main.post { listeners -= listener }
    }

    // Called from bridge.cpp on the Node thread: keep these signatures in step with it.

    @JvmStatic fun onReady() {
        main.post {
            ready = true
            queued.forEach { it() }
            queued.clear()
        }
    }

    @JvmStatic fun onReply(id: Int, json: String) {
        main.post { replies.remove(id)?.invoke(json) }
    }

    @JvmStatic fun onEvent(json: String) {
        main.post { listeners.toList().forEach { it(json) } }
    }

    @JvmStatic fun hwWrap(dataKey: ByteArray): ByteArray? = try {
        HardwareKeys.wrap(dataKey)
    } catch (_: Exception) {
        null
    } finally {
        dataKey.fill(0)
    }

    @JvmStatic fun hwUnwrap(blob: ByteArray): ByteArray? = try {
        HardwareKeys.unwrap(blob)
    } catch (_: Exception) {
        null
    }

    @JvmStatic fun hwRingWrap(dataKey: ByteArray): ByteArray? = try {
        HardwareKeys.ringWrap(dataKey)
    } catch (_: Exception) {
        null
    } finally {
        dataKey.fill(0)
    }

    @JvmStatic fun hwRingUnwrap(blob: ByteArray): ByteArray? = try {
        HardwareKeys.ringUnwrap(blob)
    } catch (_: Exception) {
        null
    }

    @JvmStatic fun hwRingCommit(blob: ByteArray) {
        try {
            HardwareKeys.ringCommit(blob)
        } catch (_: Exception) {
            // The next tend's commit retries.
        }
    }

    @JvmStatic fun hwKey(op: String, input: ByteArray): ByteArray = try {
        DeviceKeys.call(op, input)
    } catch (_: Exception) {
        byteArrayOf(DeviceKeys.FAILED)
    }

    @JvmStatic fun hwCommit(blobs: ByteArray) {
        try {
            val size = HardwareKeys.BLOB_BYTES
            val previous = if (blobs.size == 2 * size) blobs.copyOfRange(size, 2 * size) else null
            HardwareKeys.commit(blobs.copyOfRange(0, minOf(size, blobs.size)), previous)
        } catch (_: Exception) {
            // The next save's commit retries.
        }
    }
}

object NodeAssets {
    fun install(context: Context): File {
        val assets = context.assets
        val manifest = JSONObject(assets.open("node/manifest.json").bufferedReader().use { it.readText() })
        val files = manifest.getJSONObject("files")
        val root = File(context.noBackupFilesDir, "node-app")
        val canonicalRoot = root.canonicalPath + File.separator
        for (rel in files.keys()) {
            val want = files.getString(rel)
            val out = File(root, rel)
            require(out.canonicalPath.startsWith(canonicalRoot)) { "bad asset path $rel" }
            if (out.isFile && sha256(out.readBytes()) == want) continue
            val bytes = assets.open("node/$rel").use { it.readBytes() }
            check(sha256(bytes) == want) { "asset $rel doesn't match its manifest" }
            out.parentFile?.mkdirs()
            val tmp = File(out.path + ".tmp")
            tmp.writeBytes(bytes)
            check(tmp.renameTo(out)) { "can't install $rel" }
        }
        val entry = manifest.getString("entry")
        require(files.has(entry)) { "the manifest's entry $entry isn't one of its files" }
        return File(root, entry)
    }

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}
