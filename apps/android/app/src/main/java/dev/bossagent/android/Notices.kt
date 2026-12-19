package dev.bossagent.android

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/** One push as HQ sends it (docs/hub-api.md, "Push notifications"): what the lock screen shows. */
data class Push(
    val kind: String,
    /** Pushes with the same id replace each other: a request, its reminders and its decision. */
    val collapseId: String,
    val node: String,
    val sessionId: String,
    val title: String,
    val body: String,
    /** When HQ made it, or when the request was made. */
    val at: Long,
) {
    /** Approvals, questions and their reminders wait on the Boss; the rest says how a task went. */
    val asks: Boolean get() = kind.startsWith("approval.")

    companion object {
        /** `{"at": …, "message": {…}}`, or null when it is not one. */
        fun parse(item: JSONObject): Push? {
            val message = item.optJSONObject("message") ?: return null
            val kind = message.optString("kind")
            val collapseId = message.optString("collapse_id")
            if (kind.isEmpty() || collapseId.isEmpty()) return null
            return Push(
                kind = kind,
                collapseId = collapseId,
                node = message.optString("node"),
                sessionId = message.optString("session_id"),
                title = message.optString("title"),
                body = message.optString("body"),
                at = item.optLong("at", System.currentTimeMillis()),
            )
        }
    }
}

/** The app's notifications: HQ's pushes, the connection's own line, and a sign-in that ended. */
object Notices {
    private const val ASKS = "asks"
    private const val RESULTS = "results"
    private const val CONNECTION = "connection"

    /** Every push is notification [PUSH_ID] tagged with its collapse id, so a newer one replaces it. */
    private const val PUSH_ID = 1
    const val CONNECTION_ID = 2
    private const val SIGNED_OUT_ID = 3

    /** Again on every start, so the channels' names follow the phone's language. */
    fun createChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannels(
            listOf(
                NotificationChannel(ASKS, context.getString(R.string.app_notifications_asks), NotificationManager.IMPORTANCE_HIGH),
                NotificationChannel(RESULTS, context.getString(R.string.app_notifications_results), NotificationManager.IMPORTANCE_DEFAULT),
                NotificationChannel(CONNECTION, context.getString(R.string.app_notifications_connection), NotificationManager.IMPORTANCE_MIN).apply {
                    setShowBadge(false)
                },
            ),
        )
    }

    fun allowed(context: Context): Boolean = NotificationManagerCompat.from(context).areNotificationsEnabled()

    /**
     * Shows [push], or clears its request once it is decided. [quiet] keeps one already
     * on screen from sounding again: a reminder sounds, the same request listed again does not.
     */
    fun show(context: Context, push: Push, quiet: Boolean = false) {
        val shown = SavedSignIn.shown(context)
        if (push.kind == "approval.decided") {
            NotificationManagerCompat.from(context).cancel(push.collapseId, PUSH_ID)
            SavedSignIn.saveShown(context, shown - push.collapseId)
            return
        }
        post(context, push.collapseId, PUSH_ID, build(context, push, quiet))
        if (push.asks) SavedSignIn.saveShown(context, shown + push.collapseId)
    }

    /**
     * What still waits on the Boss, sent on every connection. A request answered while
     * the app was away is cleared; one made then is shown. One the Boss swiped away
     * stays away until its reminder.
     */
    fun pending(context: Context, pushes: List<Push>) {
        val waiting = pushes.map { it.collapseId }.toSet()
        val manager = context.getSystemService(NotificationManager::class.java)
        val showing = mutableSetOf<String>()
        for (active in manager.activeNotifications) {
            val tag = active.tag ?: continue
            if (active.id != PUSH_ID || active.notification.channelId != ASKS) continue
            if (tag in waiting) showing += tag else manager.cancel(tag, PUSH_ID)
        }
        val shown = SavedSignIn.shown(context).intersect(waiting).toMutableSet()
        for (push in pushes) {
            if (push.collapseId in shown && push.collapseId !in showing) continue
            post(context, push.collapseId, PUSH_ID, build(context, push, quiet = true))
            shown += push.collapseId
        }
        SavedSignIn.saveShown(context, shown)
    }

    /** The foreground service's own line: low, silent, and only what state the connection is in. */
    fun connection(context: Context, connected: Boolean): Notification =
        NotificationCompat.Builder(context, CONNECTION)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(if (connected) R.string.app_push_connected else R.string.app_push_connecting))
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            .setContentIntent(open(context, null))
            .build()

    fun updateConnection(context: Context, connected: Boolean) {
        post(context, null, CONNECTION_ID, connection(context, connected))
        if (connected) NotificationManagerCompat.from(context).cancel(SIGNED_OUT_ID)
    }

    /** HQ ended the sign-in the app was given, so nothing more will arrive until the Boss signs in again. */
    fun signedOut(context: Context) {
        val notification = NotificationCompat.Builder(context, ASKS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(context.getString(R.string.app_push_signedOut))
            .setStyle(NotificationCompat.BigTextStyle().bigText(context.getString(R.string.app_push_signedOut)))
            .setAutoCancel(true)
            .setContentIntent(open(context, null))
            .build()
        post(context, null, SIGNED_OUT_ID, notification)
    }

    /** Signed out on the page, or another HQ chosen: what was shown belonged to that sign-in. */
    fun clear(context: Context) {
        NotificationManagerCompat.from(context).cancelAll()
    }

    private fun build(context: Context, push: Push, quiet: Boolean): Notification =
        NotificationCompat.Builder(context, if (push.asks) ASKS else RESULTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(push.title)
            .setContentText(push.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(push.body))
            .setCategory(if (push.asks) NotificationCompat.CATEGORY_REMINDER else NotificationCompat.CATEGORY_STATUS)
            .setWhen(push.at)
            .setShowWhen(true)
            .setAutoCancel(true)
            .setOnlyAlertOnce(quiet)
            .setContentIntent(open(context, push))
            .build()

    /** Opens the app, on [push]'s task when there is one. */
    private fun open(context: Context, push: Push?): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (push != null && push.node.isNotEmpty() && push.sessionId.isNotEmpty()) {
            intent.action = MainActivity.OPEN_TASK
            // Its own address, so each notification keeps its own task rather than the last one's.
            intent.data = Uri.Builder().scheme("boss").authority("push").appendPath(push.collapseId).build()
            intent.putExtra(MainActivity.EXTRA_NODE, push.node).putExtra(MainActivity.EXTRA_SESSION, push.sessionId)
        }
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    /** Posts only what the Boss allows: Android 13 and later ask first. */
    private fun post(context: Context, tag: String?, id: Int, notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        NotificationManagerCompat.from(context).notify(tag, id, notification)
    }
}
