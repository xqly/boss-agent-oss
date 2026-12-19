package dev.bossagent.android

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONException
import org.json.JSONObject
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URI
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/**
 * Holds the app's own connection to HQ for its pushes while the Boss is signed in
 * (ADR-0046): `GET /api/v1/push`, read as Server-Sent Events, with no Google or
 * phone-maker service between the two. A foreground service, so the phone keeps it
 * and its network running in the background. It reconnects when the network blinks or
 * changes, resuming from the last event it showed, and starts again after a restart.
 */
class PushService : Service() {
    @Volatile private var running = false
    @Volatile private var open: HttpURLConnection? = null
    @Volatile private var network: Network? = null
    /** What the service's own line says, kept so a repeated start does not reset it. */
    @Volatile private var connected = false
    private var worker: Thread? = null
    private var watcher: ConnectivityManager.NetworkCallback? = null
    /** Released when a network comes up, so a wait between attempts ends early. */
    private val networkUp = Semaphore(0)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Notices.createChannels(this)
        // Android stops an app that does not go to the foreground within seconds of the start.
        ServiceCompat.startForeground(
            this,
            Notices.CONNECTION_ID,
            Notices.connection(this, connected),
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
        )
        if (SavedHub.read(this) == null || SavedSignIn.token(this) == null || !Notices.allowed(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (worker?.isAlive != true) {
            running = true
            watchNetwork()
            worker = Thread({ hold() }, "boss-push").apply {
                isDaemon = true
                start()
            }
        } else if (intent?.action == RECONNECT) {
            // A new sign-in from the page: the next connection carries it.
            open?.disconnect()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        watcher?.let { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) }
        watcher = null
        open?.disconnect()
        worker?.interrupt()
        worker = null
        // A line the worker posted as it was stopped would otherwise outlive the service.
        NotificationManagerCompat.from(this).cancel(Notices.CONNECTION_ID)
        super.onDestroy()
    }

    /** Connects, and connects again, until the service is stopped or the sign-in ends. */
    private fun hold() {
        var delay = FIRST_DELAY_MS
        while (running) {
            val hub = SavedHub.read(this) ?: break
            val token = SavedSignIn.token(this) ?: break
            val began = SystemClock.elapsedRealtime()
            val outcome = try {
                connect(hub, token)
            } catch (_: IOException) {
                Outcome.LOST
            }
            if (!running) break
            if (outcome == Outcome.REFUSED) break
            if (outcome == Outcome.SIGNED_OUT) {
                // Unless the page has handed over a new sign-in meanwhile, nothing more will come.
                if (SavedSignIn.token(this) != token) continue
                SavedSignIn.clear(this)
                Notices.signedOut(this)
                break
            }
            connected = false
            if (running) Notices.updateConnection(this, connected = false)
            // A connection that held a while was fine; the next one starts with a short wait again.
            if (SystemClock.elapsedRealtime() - began > STEADY_MS) delay = FIRST_DELAY_MS
            if (!pause(delay + Random.nextLong(delay / 4 + 1))) break
            delay = minOf(delay * 2, MAX_DELAY_MS)
        }
        running = false
        stopSelf()
    }

    /** Reads one connection until it ends. Throws when the network fails it. */
    private fun connect(hub: HubAddress, token: String): Outcome {
        val connection = URI(hub.push).toURL().openConnection() as HttpURLConnection
        open = connection
        try {
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.setRequestProperty("Authorization", "Bearer $token")
            connection.setRequestProperty("Accept", "text/event-stream")
            // A compressed stream can sit in a proxy until a block fills, and the push with it.
            connection.setRequestProperty("Accept-Encoding", "identity")
            SavedSignIn.cursor(this)?.let { connection.setRequestProperty("Last-Event-ID", it) }
            when (connection.responseCode) {
                HttpURLConnection.HTTP_OK -> Unit
                HttpURLConnection.HTTP_UNAUTHORIZED -> return Outcome.SIGNED_OUT
                // The Admin, who has no pushes, or an HQ from before ADR-0046.
                HttpURLConnection.HTTP_FORBIDDEN, HttpURLConnection.HTTP_NOT_FOUND -> return Outcome.REFUSED
                else -> return Outcome.LOST
            }
            connected = true
            if (running) Notices.updateConnection(this, connected = true)
            val parser = SseParser()
            BufferedReader(InputStreamReader(connection.inputStream, Charsets.UTF_8)).use { reader ->
                while (running) {
                    val line = reader.readLine() ?: break
                    parser.line(line)?.let { receive(it) }
                }
            }
            return Outcome.LOST
        } finally {
            open = null
            connection.disconnect()
        }
    }

    private fun receive(event: SseEvent) {
        try {
            val data = JSONObject(event.data)
            when (event.name) {
                "push" -> Push.parse(data)?.let { Notices.show(this, it) }
                "pending" -> {
                    val items = data.optJSONArray("items")
                    val pushes = (0 until (items?.length() ?: 0)).mapNotNull { index -> items?.optJSONObject(index)?.let { Push.parse(it) } }
                    Notices.pending(this, pushes)
                }
            }
        } catch (_: JSONException) {
            // Not something HQ sends; the next event is read all the same.
        }
        // Kept only once shown: what this connection lost before then comes again on the next.
        event.id?.let { SavedSignIn.saveCursor(this, it) }
    }

    private fun watchNetwork() {
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val before = this@PushService.network
                this@PushService.network = network
                // On a new network the old connection is gone, though no read has failed yet.
                if (before != null && before != network) open?.disconnect()
                networkUp.release()
            }
        }
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(callback)
        watcher = callback
    }

    /** Waits [ms], or less once a network comes up. False when the service is being stopped. */
    private fun pause(ms: Long): Boolean = try {
        networkUp.drainPermits()
        networkUp.tryAcquire(ms, TimeUnit.MILLISECONDS)
        running
    } catch (_: InterruptedException) {
        false
    }

    private enum class Outcome { LOST, SIGNED_OUT, REFUSED }

    companion object {
        private const val RECONNECT = "dev.bossagent.android.action.RECONNECT"
        private const val CONNECT_TIMEOUT_MS = 15_000
        /** HQ writes at least every 45 seconds; three in a row missing is a dead connection. */
        private const val READ_TIMEOUT_MS = 135_000
        private const val FIRST_DELAY_MS = 1_000L
        private const val MAX_DELAY_MS = 60_000L
        private const val STEADY_MS = 60_000L

        /**
         * Starts the connection when the Boss is signed in and allows notifications. With
         * [reconnect], one already running drops its connection for one with the new sign-in.
         */
        fun start(context: Context, reconnect: Boolean = false) {
            if (SavedHub.read(context) == null || SavedSignIn.token(context) == null || !Notices.allowed(context)) return
            val intent = Intent(context, PushService::class.java)
            if (reconnect) intent.action = RECONNECT
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (_: IllegalStateException) {
                // Android refused a start from the background; opening the app starts it.
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, PushService::class.java))
        }
    }
}
