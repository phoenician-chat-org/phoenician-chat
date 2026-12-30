package chat.phoenician.engine

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

// Runs while unlocked with the setting on, and after a lock only while Session.watching (docs/DESIGN.md).
class TransportService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_LOCK) {
            if (Session.unlocked || Session.unlocking != null) Session.askLock() else Session.endWatch()
        }
        val wanted = Session.unlocked || Session.watching
        if (wanted || starting) enterForeground()
        if (!wanted) stopSelf()
        // Not sticky: after the system kills us everything is locked; nothing comes back.
        return START_NOT_STICKY
    }

    private fun enterForeground() {
        starting = false
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(NOTIFICATION_ID, notification())
            }
        } catch (_: IllegalStateException) {
            Session.onServiceRefused()
            stopSelf()
        }
    }

    private fun notification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW).apply {
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_SECRET
            },
        )
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, PinActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        val lock = PendingIntent.getService(
            this, 1, Intent(this, TransportService::class.java).setAction(ACTION_LOCK), PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_text))
            .setVisibility(Notification.VISIBILITY_SECRET)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOngoing(true)
            .setShowWhen(false)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, getString(R.string.lock), lock).build())
            .build()
    }

    companion object {
        private const val CHANNEL = "connection"
        private const val NOTIFICATION_ID = 1
        private const val ACTION_LOCK = "chat.phoenician.engine.LOCK"

        private var starting = false

        fun start(context: Context): Boolean = try {
            val accepted = context.startForegroundService(Intent(context, TransportService::class.java)) != null
            if (accepted) starting = true
            accepted
        } catch (_: IllegalStateException) {
            false
        }

        fun stop(context: Context) {
            // Android kills the app if the service stops before startForeground (docs/DESIGN.md).
            if (!starting) context.stopService(Intent(context, TransportService::class.java))
        }
    }
}
