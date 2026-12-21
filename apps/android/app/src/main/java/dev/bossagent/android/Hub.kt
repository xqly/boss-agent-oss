package dev.bossagent.android

import android.content.Context
import androidx.core.content.edit
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI

/** The Hub address the Operator chose, in the app's private preferences. */
object SavedHub {
    private const val FILE = "hub"
    private const val ADDRESS = "address"

    fun read(context: Context): HubAddress? =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(ADDRESS, null)?.let(HubAddress::parse)

    fun write(context: Context, hub: HubAddress) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit { putString(ADDRESS, hub.origin) }
    }
}

enum class Probe { HUB, NOT_HUB, UNREACHABLE }

/** Asks [hub] whether it is a Boss Agent HQ, from `GET /api/v1/health`. Blocks: never on the main thread. */
fun probe(hub: HubAddress): Probe {
    val connection = try {
        URI(hub.health).toURL().openConnection() as HttpURLConnection
    } catch (_: IOException) {
        return Probe.UNREACHABLE
    }
    return try {
        connection.connectTimeout = TIMEOUT_MS
        connection.readTimeout = TIMEOUT_MS
        connection.instanceFollowRedirects = false
        connection.setRequestProperty("Accept", "application/json")
        if (connection.responseCode != HttpURLConnection.HTTP_OK) return Probe.NOT_HUB
        val body = readSmall(connection.inputStream) ?: return Probe.NOT_HUB
        val health = JSONObject(body)
        if (health.optBoolean("ok") && health.optInt("api") >= 1) Probe.HUB else Probe.NOT_HUB
    } catch (_: IOException) {
        Probe.UNREACHABLE
    } catch (_: JSONException) {
        Probe.NOT_HUB
    } finally {
        connection.disconnect()
    }
}

private const val TIMEOUT_MS = 10_000

/** The whole of [stream] as UTF-8, or null past 64 KiB: a health answer is a few bytes. */
internal fun readSmall(stream: InputStream): String? = stream.use {
    val out = ByteArrayOutputStream()
    val buffer = ByteArray(8 * 1024)
    while (true) {
        val count = it.read(buffer)
        if (count < 0) break
        out.write(buffer, 0, count)
        if (out.size() > 64 * 1024) return null
    }
    out.toString("UTF-8")
}
