package dev.bossagent.android

import android.webkit.WebViewClient

/** What the app's own screen says while HQ's page is not there to say anything. */
internal enum class Says { CONNECTING, SLOW, OFFLINE, UNREACHABLE, TIMED_OUT, NOT_FOUND, INSECURE, DOWN, ANSWERED }

/**
 * Getting HQ's page: from the app's first frame until the page speaks for itself, and again when
 * a reload fails or the phone has taken the page away (ADR-0054). It says and waits as the page
 * does from there on (boot.js), so that the Boss sees one screen, not two.
 *
 * It tries again without being told: at once when the phone has another network or the Boss is
 * back, else [PAUSE] after each failure. A page that is there is never loaded again.
 */
internal class Arrival(private val host: Host) {
    interface Host {
        /** Milliseconds, only ever growing. */
        val now: Long

        /** The network the phone uses, or null for none. */
        val network: Any?

        /** Asks HQ for the page the Boss was on, in place of any try under way. */
        fun load()

        /** Gives up the try under way. */
        fun stop()

        /** Puts the app's screen over the page. [status] is what HQ answered, for [Says.ANSWERED]; with [actions] the Boss can act on it. */
        fun show(says: Says, status: Int, actions: Boolean)

        /** Takes the app's screen away: the page has its own. */
        fun leave()

        /** Runs [then] in [ms], in place of what was to run before it; null runs nothing. */
        fun after(ms: Long, then: (() -> Unit)?)
    }

    private enum class Phase { WAITING, TRYING, HERE }

    private var phase = Phase.WAITING
    private var says = Says.CONNECTING

    /** The buttons stay once they have shown: that is where the Boss's finger is. */
    private var actions = false

    /** Whether the app is in view: nobody waits for a page while it is not. */
    private var seen = false
    private var since = 0L
    private var limit = 0L

    /** The network the last try began on. */
    private var over: Any? = null

    /** Whether anything of HQ's page has come in this try. */
    private var begun = false
    private var pressed: Long? = null

    /** Whether the page is there and speaks for itself. */
    val here: Boolean get() = phase == Phase.HERE

    /** The page is to be fetched from nothing: the app has opened, or what it showed is gone. */
    fun begin() {
        phase = Phase.WAITING
        host.after(0, null)
        say(Says.CONNECTING, act = false)
        if (seen) attempt()
    }

    /** The app has come into view, or gone from it. */
    fun seen(now: Boolean) {
        seen = now
        if (now) again() else if (phase == Phase.WAITING) host.after(0, null)
    }

    /** The phone has this network now. It says so of the one it had all along, too, as the app starts to listen. */
    fun network(has: Any) {
        if (has != over) again()
    }

    /** The phone has another network, or the Boss is back: a try from before that is most likely lost. */
    private fun again() {
        if (!seen || here) return
        say(Says.CONNECTING)
        attempt()
    }

    /** The Boss asked for another try. */
    fun retry() {
        pressed = host.now
        say(Says.CONNECTING)
        attempt()
    }

    /** HQ's answer has begun to come: over a slow line the rest may take as long again. */
    fun answered() {
        if (phase != Phase.TRYING) return
        begun = true
        limit = host.now + LIMIT
        watch()
    }

    /**
     * The WebView is done, and the page has said nothing. It is [whole] when it is an HQ's from
     * before the page had a screen of its own; else the part that speaks did not come.
     */
    fun silent(whole: Boolean) {
        // A try given up on ends like this too, with nothing in hand.
        if (phase != Phase.TRYING || !begun) return
        if (whole) arrived() else failed(Says.UNREACHABLE)
    }

    /** The page speaks for itself from here. */
    fun arrived() {
        if (here) return
        phase = Phase.HERE
        host.after(0, null)
        host.leave()
    }

    /** The page did not come, or a reload of the one that was there did not. */
    fun failed(why: Says, status: Int = 0) {
        phase = Phase.WAITING
        // A press that fails at once would seem to have done nothing.
        val unseen = (pressed ?: -SEEN) + SEEN - host.now
        if (unseen > 0) return host.after(unseen) { failed(why, status) }
        say(if (host.network == null) Says.OFFLINE else why, status, act = true)
        host.after(PAUSE, if (seen) ::attempt else null)
    }

    private fun attempt() {
        phase = Phase.TRYING
        begun = false
        over = host.network
        since = host.now
        limit = since + LIMIT
        host.load()
        watch()
    }

    /** What a failure says stays while it is tried again by itself, so that nothing flickers every few seconds. */
    private fun watch() {
        val slow = since + SLOW - host.now
        if (says == Says.CONNECTING && slow > 0) {
            host.after(slow) {
                say(Says.SLOW, act = true)
                watch()
            }
        } else {
            host.after(limit - host.now) {
                host.stop()
                failed(Says.TIMED_OUT)
            }
        }
    }

    private fun say(what: Says, status: Int = 0, act: Boolean = actions) {
        says = what
        actions = act
        host.show(what, status, act)
    }

    companion object {
        /** A try is called slow after this long, and given up on after [LIMIT]. */
        const val SLOW = 5_000L
        const val LIMIT = 10_000L

        /** The wait before the next try. */
        const val PAUSE = 3_000L

        /** How long a try the Boss asked for shows, however soon it fails. */
        const val SEEN = 500L
    }
}

/** Why the page did not come, by what the WebView says of it: [description] is Chromium's own name, as `net::ERR_CONNECTION_REFUSED`. */
internal fun whyFailed(code: Int, description: String): Says = when {
    code == WebViewClient.ERROR_TIMEOUT -> Says.TIMED_OUT
    code == WebViewClient.ERROR_FAILED_SSL_HANDSHAKE -> Says.INSECURE
    // Its code is also that of an address the phone's network does not lead to.
    "ERR_NAME_" in description -> Says.NOT_FOUND
    "REFUSED" in description -> Says.DOWN
    else -> Says.UNREACHABLE
}

/** What an answer of 500 or more says: a proxy with no HQ behind it, Cloudflare's own numbers included, or HQ itself. */
internal fun whyAnswered(status: Int): Says = when (status) {
    in 502..504, in 521..523, 530 -> Says.DOWN
    else -> Says.ANSWERED
}
