package dev.bossagent.android

import java.net.URI
import java.net.URISyntaxException
import java.util.Locale

/**
 * The Hub the app shows: an https origin and nothing more. The Hub serves its page at
 * the root and its Client API under /api/v1 (docs/hub-api.md).
 */
class HubAddress private constructor(val origin: String) {
    val page: String get() = "$origin/"
    val health: String get() = "$origin/api/v1/health"

    /** The app's own connection for its pushes (ADR-0046). */
    val push: String get() = "$origin/api/v1/push"

    /** The release of this app HQ offers, which health describes (ADR-0048). */
    val appPackage: String get() = "$origin/api/v1/android/app.apk"

    /**
     * Whether [url] is one of the Hub's own pages. Anything else opens in the browser,
     * so no other site can ever stand in the app's frame and ask for the Hub's password.
     */
    fun owns(url: String): Boolean = originOf(url) == origin

    override fun equals(other: Any?): Boolean = other is HubAddress && other.origin == origin

    override fun hashCode(): Int = origin.hashCode()

    override fun toString(): String = origin

    companion object {
        /** What the Operator typed, as a Hub address, or null unless it is an https origin. */
        fun parse(typed: String): HubAddress? {
            val text = typed.trim()
            if (text.isEmpty() || text.any { it.isWhitespace() }) return null
            val uri = try {
                URI(if ("://" in text) text else "https://$text")
            } catch (_: URISyntaxException) {
                return null
            }
            if (!uri.scheme.equals("https", ignoreCase = true)) return null
            if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
            if (uri.rawPath.orEmpty() !in setOf("", "/")) return null
            return originOf(uri)?.let(::HubAddress)
        }

        private fun originOf(url: String): String? = try {
            // The query and fragment never change the origin, and may hold what URI refuses.
            originOf(URI(url.substringBefore('#').substringBefore('?')))
        } catch (_: URISyntaxException) {
            null
        }

        private fun originOf(uri: URI): String? {
            val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
            val host = uri.host?.lowercase(Locale.ROOT) ?: return null
            val standard = when (scheme) {
                "https" -> 443
                "http" -> 80
                else -> -1
            }
            return if (uri.port == -1 || uri.port == standard) "$scheme://$host" else "$scheme://$host:${uri.port}"
        }
    }
}
