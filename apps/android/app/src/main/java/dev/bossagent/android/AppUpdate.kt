package dev.bossagent.android

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.annotation.RequiresApi
import androidx.core.app.PendingIntentCompat
import androidx.core.content.IntentCompat
import androidx.core.content.pm.PackageInfoCompat
import androidx.core.net.toUri
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors

/**
 * The app updating itself from HQ (ADR-0048). HQ's health names the release of this app
 * built from HQ's own code, and HQ serves it at `/api/v1/android/app.apk`. When the Boss
 * taps Update, the app downloads it, checks that it is that package and is signed as this
 * app is, and hands it to the phone's installer, which replaces the app and stops it.
 *
 * One update at a time, for the whole process: the page that asked may reload, or the
 * activity be made again, while it runs, and the next one is told where it is.
 */
object AppUpdate {
    const val IDLE = "idle"
    const val DOWNLOADING = "downloading"

    /** Waiting for the Boss to let this app install apps, in the phone's settings. */
    const val PERMISSION = "permission"
    const val INSTALLING = "installing"
    const val FAILED = "failed"

    /** Why an update failed, as the page names it: `web.appUpdate.errors.<reason>`. */
    const val UNAVAILABLE = "unavailable"
    const val NETWORK = "network"
    const val CHECKSUM = "checksum"
    const val SIGNATURE = "signature"
    const val INSTALL = "install"

    /** Where an update is, and on failure why. */
    data class State(val step: String, val percent: Int = 0, val reason: String? = null) {
        /** What the page reads: `{"t":"update","step":…}`. */
        fun message(): String = JSONObject().put("t", "update").put("step", step).apply {
            if (step == DOWNLOADING) put("percent", percent)
            if (reason != null) put("reason", reason)
        }.toString()
    }

    /** The activity showing the page: it tells the page, and shows what only an activity can. */
    interface Watcher {
        fun updated(state: State)

        /**
         * The phone's own screen the update needs: its install permission, or its installer's
         * question. False when the activity is not in front to show it; it is asked again then.
         */
        fun show(intent: Intent): Boolean
    }

    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()

    /** Read and written on the main thread only, as are the fields below it. */
    var state = State(IDLE)
        private set
    private var watcher: Watcher? = null

    /** A screen asked for while no activity was there to show it. */
    private var unshown: Intent? = null

    /** The package downloaded and checked, waiting for the install permission. */
    private var ready: File? = null

    fun attach(watcher: Watcher) {
        this.watcher = watcher
    }

    fun detach(watcher: Watcher) {
        if (this.watcher === watcher) this.watcher = null
    }

    /** What the page asks the app first: which release it is, whether it updates itself, and where an update is. */
    fun describe(context: Context): String {
        val info = ownInfo(context)
        return JSONObject()
            .put("t", "app")
            .put("code", PackageInfoCompat.getLongVersionCode(info))
            .put("name", info.versionName ?: "")
            // A debug build is another app beside the release one (ADR-0048): HQ's package is not its own.
            .put("updates", !debuggable(context))
            // An app from before this leaves the page to ask for the words in a box (ADR-0058).
            .put("clipboard", true)
            .toString()
    }

    /** The Boss tapped Update. Main thread. */
    fun start(context: Context, hub: HubAddress) {
        if (state.step == DOWNLOADING || state.step == PERMISSION || state.step == INSTALLING) return
        val app = context.applicationContext
        if (debuggable(app)) return set(State(FAILED, reason = UNAVAILABLE))
        set(State(DOWNLOADING))
        worker.execute { download(app, hub) }
    }

    /**
     * The activity is in front: it shows a screen asked for while it was not, and back from
     * the phone's settings, the update installs if the Boss allowed it there.
     */
    fun resumed(context: Context) {
        unshown?.let {
            unshown = null
            show(it)
            return
        }
        if (state.step != PERMISSION) return
        val app = context.applicationContext
        val file = ready
        if (file == null || !app.packageManager.canRequestPackageInstalls()) return set(State(FAILED, reason = PERMISSION))
        set(State(INSTALLING))
        worker.execute { install(app, file) }
    }

    /** The phone has no screen for what was asked of it. */
    fun unshowable() {
        set(State(FAILED, reason = if (state.step == PERMISSION) PERMISSION else INSTALL))
    }

    /** What the installer said about the package it was given (InstallReceiver). */
    fun installerSaid(intent: Intent) {
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val question = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
                if (question == null) set(State(FAILED, reason = INSTALL)) else show(question)
            }
            // Installing over this app stops it first, so this is seldom seen.
            PackageInstaller.STATUS_SUCCESS -> set(State(IDLE))
            PackageInstaller.STATUS_FAILURE_CONFLICT, PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> set(State(FAILED, reason = SIGNATURE))
            else -> set(State(FAILED, reason = INSTALL))
        }
    }

    /** A package left from an update this process did not make: the update it was for has installed, or never will. */
    fun clean(context: Context) {
        if (state.step == IDLE) folder(context).deleteRecursively()
    }

    private fun download(context: Context, hub: HubAddress) {
        val offer = try {
            offer(hub)
        } catch (_: IOException) {
            return set(State(FAILED, reason = NETWORK))
        }
        if (offer == null || offer.code <= PackageInfoCompat.getLongVersionCode(ownInfo(context))) {
            return set(State(FAILED, reason = UNAVAILABLE))
        }
        val folder = folder(context)
        folder.deleteRecursively()
        val file = File(folder, "app.apk")
        val reason = try {
            if (fetch(hub, offer, file)) verify(context, file, offer) else CHECKSUM
        } catch (_: IOException) {
            NETWORK
        }
        if (reason != null) {
            folder.deleteRecursively()
            return set(State(FAILED, reason = reason))
        }
        main.post {
            ready = file
            if (context.packageManager.canRequestPackageInstalls()) {
                set(State(INSTALLING))
                worker.execute { install(context, file) }
            } else {
                // Asked once: the phone keeps the Boss's answer for this app.
                set(State(PERMISSION))
                show(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, "package:${context.packageName}".toUri()))
            }
        }
    }

    /** The release HQ offers, from its health, or null when it offers none. */
    private fun offer(hub: HubAddress): Offer? {
        val connection = URI(hub.health).toURL().openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = TIMEOUT_MS
            connection.readTimeout = TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Accept", "application/json")
            if (connection.responseCode != HttpURLConnection.HTTP_OK) throw IOException("health answered ${connection.responseCode}")
            val body = readSmall(connection.inputStream) ?: return null
            val android = JSONObject(body).optJSONObject("android") ?: return null
            val code = android.optLong("code")
            val sha256 = android.optString("sha256")
            val size = android.optLong("size")
            if (code <= 0 || !SHA256.matches(sha256) || size <= 0 || size > MAX_BYTES) return null
            return Offer(code, sha256, size)
        } catch (_: JSONException) {
            return null
        } finally {
            connection.disconnect()
        }
    }

    /** Downloads HQ's package into [file], saying how far it got. False when it is not the package health named. */
    private fun fetch(hub: HubAddress, offer: Offer, file: File): Boolean {
        file.parentFile?.mkdirs()
        val connection = URI(hub.appPackage).toURL().openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = TIMEOUT_MS
            connection.readTimeout = TIMEOUT_MS
            connection.instanceFollowRedirects = false
            if (connection.responseCode != HttpURLConnection.HTTP_OK) throw IOException("HQ answered ${connection.responseCode}")
            val digest = MessageDigest.getInstance("SHA-256")
            var received = 0L
            var shown = 0
            connection.inputStream.use { input ->
                file.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        received += count
                        // HQ changed its package since health was read: this is not the one named.
                        if (received > offer.size) return false
                        digest.update(buffer, 0, count)
                        output.write(buffer, 0, count)
                        val percent = (received * 100 / offer.size).toInt()
                        if (percent != shown) {
                            shown = percent
                            set(State(DOWNLOADING, percent))
                        }
                    }
                }
            }
            return received == offer.size && hex(digest.digest()) == offer.sha256
        } finally {
            connection.disconnect()
        }
    }

    /**
     * Null when [file] is this app's newer release, signed as this app is; otherwise why
     * not. The installer would refuse another key too, but only after the Boss confirmed.
     */
    private fun verify(context: Context, file: File, offer: Offer): String? {
        val archive = packageInfo { flags -> archiveInfo(context.packageManager, file, flags) } ?: return CHECKSUM
        if (archive.packageName != context.packageName) return SIGNATURE
        if (PackageInfoCompat.getLongVersionCode(archive) != offer.code) return CHECKSUM
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val theirs = signers(archive)
            if (theirs.isNullOrEmpty() || theirs != signers(ownInfo(context))) return SIGNATURE
        }
        return null
    }

    private fun install(context: Context, file: File) {
        try {
            val installer = context.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
            params.setAppPackageName(context.packageName)
            params.setSize(file.length())
            // An app updating itself may do so without the installer's question, where the phone allows it.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            val id = installer.createSession(params)
            installer.openSession(id).use { session ->
                file.inputStream().use { input ->
                    session.openWrite("app.apk", 0, file.length()).use { output ->
                        input.copyTo(output)
                        session.fsync(output)
                    }
                }
                // Mutable: the installer adds what it has to say.
                val said = PendingIntentCompat.getBroadcast(context, id, Intent(context, InstallReceiver::class.java), 0, true)
                    ?: throw IOException("no PendingIntent for the installer")
                session.commit(said.intentSender)
            }
        } catch (_: IOException) {
            set(State(FAILED, reason = INSTALL))
        } catch (_: SecurityException) {
            set(State(FAILED, reason = PERMISSION))
        }
    }

    private fun set(state: State) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            this.state = state
            watcher?.updated(state)
        } else {
            main.post { set(state) }
        }
    }

    private fun show(intent: Intent) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post { show(intent) }
            return
        }
        if (watcher?.show(intent) != true) unshown = intent
    }

    private fun folder(context: Context) = File(context.cacheDir, "update")

    private fun debuggable(context: Context) = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0

    private fun ownInfo(context: Context): PackageInfo =
        checkNotNull(packageInfo { flags -> installedInfo(context.packageManager, context.packageName, flags) })

    /** A package's details, with its signing certificates where the phone says them. */
    private fun packageInfo(read: (Int) -> PackageInfo?): PackageInfo? {
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) PackageManager.GET_SIGNING_CERTIFICATES else 0
        return try {
            read(flags)
        } catch (_: PackageManager.NameNotFoundException) {
            null
        }
    }

    @Suppress("DEPRECATION")
    private fun archiveInfo(manager: PackageManager, file: File, flags: Int): PackageInfo? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            manager.getPackageArchiveInfo(file.path, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            manager.getPackageArchiveInfo(file.path, flags)
        }

    @Suppress("DEPRECATION")
    private fun installedInfo(manager: PackageManager, name: String, flags: Int): PackageInfo =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            manager.getPackageInfo(name, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            manager.getPackageInfo(name, flags)
        }

    @RequiresApi(Build.VERSION_CODES.P)
    private fun signers(info: PackageInfo): Set<Signature>? = info.signingInfo?.apkContentsSigners?.toSet()

    private fun hex(bytes: ByteArray) = bytes.joinToString("") { String.format(Locale.ROOT, "%02x", it) }

    private class Offer(val code: Long, val sha256: String, val size: Long)

    private const val TIMEOUT_MS = 15_000

    /** Far above the app's few megabytes: a larger answer is not the app. */
    private const val MAX_BYTES = 200L * 1024 * 1024
    private val SHA256 = Regex("^[0-9a-f]{64}$")
}
