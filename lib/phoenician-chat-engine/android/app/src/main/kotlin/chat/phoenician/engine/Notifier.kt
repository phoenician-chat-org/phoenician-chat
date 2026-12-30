package chat.phoenician.engine

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import org.json.JSONObject

// Fixed text only: never read the event's other fields.
object Notifier {
    private const val CHANNEL = "activity"
    private const val NOTIFICATION_ID = 2

    private lateinit var app: Application
    private var chatVisible = false

    fun init(application: Application) {
        app = application
        NodeRuntime.addListener { json ->
            when (typeOf(json)) {
                "message" -> if (Session.unlocked && !chatVisible) notifyActivity()
                "activity" -> if (Session.watching) {
                    notifyActivity()
                    Session.onActivityReported()
                }
                "locked" -> Session.onHostLocked()
            }
        }
        Session.onLock { cancel() }
    }

    fun chatVisible(visible: Boolean) {
        chatVisible = visible
        if (visible) cancel()
    }

    fun clear() = cancel()

    private fun typeOf(json: String) = try {
        JSONObject(json).optString("type")
    } catch (_: Exception) {
        ""
    }

    fun allowed(context: Context) = Build.VERSION.SDK_INT < 33 ||
        context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun notifyActivity() {
        if (!Settings.notices(app)) return
        val manager = app.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, app.getString(R.string.activity_channel_name), NotificationManager.IMPORTANCE_DEFAULT).apply {
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_SECRET
            },
        )
        val open = PendingIntent.getActivity(
            app, 2, Intent(app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE,
        )
        manager.notify(
            NOTIFICATION_ID,
            Notification.Builder(app, CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(app.getString(R.string.notification_title))
                .setContentText(app.getString(R.string.activity_text))
                .setVisibility(Notification.VISIBILITY_SECRET)
                .setShowWhen(false)
                .setOnlyAlertOnce(true)
                .setAutoCancel(true)
                .setContentIntent(open)
                .build(),
        )
    }

    private fun cancel() {
        app.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
    }
}
