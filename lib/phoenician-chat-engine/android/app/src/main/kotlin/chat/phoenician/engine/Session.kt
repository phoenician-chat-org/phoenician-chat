package chat.phoenician.engine

import android.app.Activity
import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings as SystemSettings
import org.json.JSONObject

// Screen off always locks (docs/DESIGN.md).
const val IDLE_LOCK_MS = 10L * 60 * 1000
const val LEAVE_GRACE_MS = 60L * 1000

fun lockDelayMs(inFront: Boolean): Long = if (inFront) IDLE_LOCK_MS else LEAVE_GRACE_MS

enum class LockAsk { LOCK_NOW, LOCK_AT_ANSWER, NOTHING_OPEN }

fun lockAsk(unlocked: Boolean, unlocking: Boolean): LockAsk = when {
    unlocked -> LockAsk.LOCK_NOW
    unlocking -> LockAsk.LOCK_AT_ANSWER
    else -> LockAsk.NOTHING_OPEN
}

enum class UnlockEnd { OPENED, REFUSED, FAILED, LOCKED }

fun unlockEnd(ok: Boolean, accepted: Boolean, lockAsked: Boolean): UnlockEnd = when {
    lockAsked -> UnlockEnd.LOCKED
    !ok -> UnlockEnd.FAILED
    accepted -> UnlockEnd.OPENED
    else -> UnlockEnd.REFUSED
}

class UnlockRun(val create: Boolean, val clearsAttempts: Boolean, val lockAsks: Int)

class UnlockAnswer(val create: Boolean, val end: UnlockEnd, val error: String)

object Session {
    private val main = Handler(Looper.getMainLooper())
    private val lockListeners = LinkedHashSet<() -> Unit>()
    private lateinit var app: Application

    var unlocked = false
        private set

    var locking = false
        private set

    var watching = false
        private set

    var unlocking: UnlockRun? = null
        private set

    var lockAsks = 0
        private set

    var onAnswer: (() -> Unit)? = null
    private var answer: UnlockAnswer? = null

    fun noticeWanted() = Settings.notices(app)

    private var started = 0
    private var noticeServiceRefused = false

    private val idleLock = Runnable { lock() }

    fun init(application: Application) {
        app = application
        val screenOff = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) = askLock()
        }
        // System broadcasts still arrive with NOT_EXPORTED; no other app can send it.
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            application.registerReceiver(screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF), Context.RECEIVER_NOT_EXPORTED)
        } else {
            application.registerReceiver(screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF))
        }
        application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) {
                started++
                touch()
            }
            override fun onActivityStopped(activity: Activity) {
                started--
                if (started == 0 && !activity.isChangingConfigurations) touch()
            }
            override fun onActivityCreated(activity: Activity, state: Bundle?) {}
            override fun onActivityResumed(activity: Activity) {
                if (noticeServiceRefused && unlocked && noticeWanted()) startNoticeService()
            }
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        })
    }

    fun unlock(run: UnlockRun, arg: String, secret: ByteArray) {
        unlocking = run
        answer = null
        val before = Attempts.count(app)
        NodeRuntime.request(if (run.create) "profile:create" else "profile:unlock", arg, secret) { json ->
            onUnlockReply(run, before, JSONObject(json))
        }
    }

    fun takeAnswer(): UnlockAnswer? = answer.also { answer = null }

    private fun onUnlockReply(run: UnlockRun, before: Backoff, reply: JSONObject) {
        val ok = reply.optBoolean("ok")
        val accepted = ok && reply.optBoolean("value")
        when {
            !ok -> Attempts.uncount(app, before)
            accepted -> if (run.clearsAttempts) Attempts.reset(app) else Attempts.uncount(app, before)
        }
        unlocking = null
        val end = unlockEnd(ok, accepted, lockAsks != run.lockAsks)
        if (end == UnlockEnd.OPENED) onUnlocked() else if (!noticeWanted()) endWatch()
        answer = UnlockAnswer(run.create, end, reply.optString("error", ""))
        onAnswer?.invoke()
    }

    private fun onUnlocked() {
        unlocked = true
        locking = false
        watching = false
        Notifier.clear()
        touch()
        if (noticeWanted()) startNoticeService() else TransportService.stop(app)
    }

    private fun startNoticeService() {
        noticeServiceRefused = !TransportService.start(app)
    }

    fun onServiceRefused() {
        noticeServiceRefused = unlocked
    }

    fun touch() {
        main.removeCallbacks(idleLock)
        if (unlocked) main.postDelayed(idleLock, lockDelayMs(started > 0))
    }

    fun onLock(listener: () -> Unit) { lockListeners += listener }
    fun offLock(listener: () -> Unit) { lockListeners -= listener }

    fun askLock() {
        lockAsks++
        when (lockAsk(unlocked, unlocking != null)) {
            LockAsk.LOCK_NOW -> lock()
            LockAsk.LOCK_AT_ANSWER -> lockAtAnswer()
            LockAsk.NOTHING_OPEN -> {}
        }
    }

    private fun lockAtAnswer() {
        locking = true
        watching = false
        NodeRuntime.request("session:lock", "") { locking = false }
        TransportService.stop(app)
    }

    fun lock() {
        if (!unlocked) return
        unlocked = false
        locking = true
        answer = null
        main.removeCallbacks(idleLock)
        watching = noticeWanted() && !noticeServiceRefused
        noticeServiceRefused = false
        NodeRuntime.request("session:lock", if (watching) LOCK_AND_WATCH else "") { locking = false }
        if (!watching) TransportService.stop(app)
        lockListeners.toList().forEach { it() }
    }

    fun onHostLocked() {
        if (!unlocked) return
        unlocked = false
        noticeServiceRefused = false
        answer = null
        main.removeCallbacks(idleLock)
        TransportService.stop(app)
        lockListeners.toList().forEach { it() }
    }

    fun endWatch() {
        if (!watching || unlocking != null) return
        watching = false
        NodeRuntime.request("session:lock", "") { }
        TransportService.stop(app)
    }

    fun onActivityReported() {
        if (!watching) return
        watching = false
        TransportService.stop(app)
    }

    private const val LOCK_AND_WATCH = "{\"notice\":true}"
}

object Settings {
    private fun prefs(context: Context) = context.getSharedPreferences("settings", Context.MODE_PRIVATE)
    fun notices(context: Context) = Notifier.allowed(context) && prefs(context).let {
        it.getBoolean("notices", it.getBoolean("background", false) && it.getBoolean("notify", false))
    }
    fun setNotices(context: Context, on: Boolean) = prefs(context).edit().putBoolean("notices", on).apply()
    fun loginDefaultsApplied(context: Context) = prefs(context).getBoolean("login_defaults_applied", false)
    fun setLoginDefaultsApplied(context: Context) = prefs(context).edit().putBoolean("login_defaults_applied", true).commit()
    fun clearLoginDefaultsApplied(context: Context) = prefs(context).edit().remove("login_defaults_applied").commit()
    fun tor(context: Context) = prefs(context).getBoolean("tor", false)
    fun setTor(context: Context, on: Boolean) = prefs(context).edit().putBoolean("tor", on).commit()
    fun screenLockAtUnlock(context: Context) =
        android.os.Build.VERSION.SDK_INT >= 30 && prefs(context).getBoolean("screen_lock_at_unlock", false)
    fun setScreenLockAtUnlock(context: Context, on: Boolean) = prefs(context).edit().putBoolean("screen_lock_at_unlock", on).commit()
}

data class Backoff(val failures: Int, val untilElapsedMs: Long, val boot: Long)

const val BACKOFF_NO_BOOT = -1L
const val BACKOFF_BOOT_UNKNOWN = -2L
private const val BACKOFF_FREE_ATTEMPTS = 5
private const val BACKOFF_FIRST_WAIT_MS = 30_000L
private const val BACKOFF_MAX_WAIT_MS = 60 * 60_000L

fun backoffWaitMs(failures: Int): Long =
    if (failures <= BACKOFF_FREE_ATTEMPTS) 0
    else (BACKOFF_FIRST_WAIT_MS shl minOf(failures - BACKOFF_FREE_ATTEMPTS - 1, 7)).coerceAtMost(BACKOFF_MAX_WAIT_MS)

fun backoffAfterFailure(stored: Backoff, nowElapsedMs: Long, boot: Long): Backoff {
    val failures = stored.failures + 1
    return Backoff(failures, nowElapsedMs + backoffWaitMs(failures), boot)
}

fun backoffOnThisBoot(stored: Backoff, nowElapsedMs: Long, boot: Long): Backoff {
    val fullWait = backoffWaitMs(stored.failures)
    val sameBoot = stored.boot == boot && stored.untilElapsedMs - nowElapsedMs <= fullWait
    return if (sameBoot || fullWait == 0L) stored else Backoff(stored.failures, nowElapsedMs + fullWait, boot)
}

fun backoffRemainingMs(current: Backoff, nowElapsedMs: Long): Long =
    (current.untilElapsedMs - nowElapsedMs).coerceIn(0, backoffWaitMs(current.failures))

// Wrong-PIN backoff; any accepted PIN, normal or duress alike, clears it.
object Attempts {
    private fun prefs(context: Context) = context.getSharedPreferences("attempts", Context.MODE_PRIVATE)

    private fun boot(context: Context): Long {
        val count = SystemSettings.Global.getInt(context.contentResolver, SystemSettings.Global.BOOT_COUNT, -1)
        return if (count >= 0) count.toLong() else BACKOFF_BOOT_UNKNOWN
    }

    private fun read(p: SharedPreferences) =
        Backoff(p.getInt("failures", 0), p.getLong("until_elapsed", 0), p.getLong("boot", BACKOFF_NO_BOOT))

    private fun write(p: SharedPreferences, backoff: Backoff) {
        p.edit().putInt("failures", backoff.failures).putLong("until_elapsed", backoff.untilElapsedMs).putLong("boot", backoff.boot).commit()
    }

    fun waitSeconds(context: Context): Long {
        val p = prefs(context)
        val now = SystemClock.elapsedRealtime()
        val stored = read(p)
        val current = backoffOnThisBoot(stored, now, boot(context))
        if (current != stored) write(p, current)
        return (backoffRemainingMs(current, now) + 999) / 1000
    }

    // Counted before the PIN is sent: an app stopped before the reply keeps the count (DESIGN, "Android shell").
    fun count(context: Context): Backoff {
        val p = prefs(context)
        val before = read(p)
        write(p, backoffAfterFailure(before, SystemClock.elapsedRealtime(), boot(context)))
        return before
    }

    fun uncount(context: Context, before: Backoff) {
        write(prefs(context), before)
    }

    fun reset(context: Context) {
        prefs(context).edit().clear().commit()
    }
}

class PhoenicianApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Session.init(this)
        Notifier.init(this)
    }
}
