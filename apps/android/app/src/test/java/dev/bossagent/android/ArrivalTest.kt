package dev.bossagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ArrivalTest {
    /** A phone whose clock is moved by hand. */
    private class Phone : Arrival.Host {
        override var now = 1_000_000L
        override var network: String? = "wifi"
        var loads = 0
        var stops = 0
        var says: Says? = null
        var status = 0
        var actions = false
        var covered = false
        private var due: Pair<Long, () -> Unit>? = null

        val arrival = Arrival(this)

        override fun load() {
            loads++
        }

        override fun stop() {
            stops++
        }

        override fun show(says: Says, status: Int, actions: Boolean) {
            this.says = says
            this.status = status
            this.actions = actions
            covered = true
        }

        override fun leave() {
            covered = false
        }

        override fun after(ms: Long, then: (() -> Unit)?) {
            due = then?.let { now + ms to it }
        }

        fun pass(ms: Long) {
            val end = now + ms
            while (true) {
                val (at, then) = due?.takeIf { it.first <= end } ?: break
                due = null
                now = maxOf(now, at)
                then()
            }
            now = end
        }

        fun open(): Phone {
            arrival.begin()
            arrival.seen(true)
            return this
        }
    }

    @Test
    fun saysItIsSlowThenGivesUpAndTriesAgainByItself() {
        val phone = Phone().open()
        assertEquals(1, phone.loads)
        assertEquals(Says.CONNECTING, phone.says)
        assertFalse(phone.actions)
        phone.pass(5_000)
        assertEquals(Says.SLOW, phone.says)
        assertTrue(phone.actions)
        phone.pass(5_000)
        assertEquals(Says.TIMED_OUT, phone.says)
        assertEquals(1, phone.stops)
        phone.pass(3_000)
        assertEquals(2, phone.loads)
        assertEquals("what failed stays while it is tried again", Says.TIMED_OUT, phone.says)
        phone.arrival.arrived()
        phone.pass(60_000)
        assertFalse(phone.covered)
        assertEquals(2, phone.loads)
    }

    @Test
    fun leavesAPageThatIsThereAloneWhateverTheNetworkAndTheBossDo() {
        val phone = Phone().open()
        phone.arrival.arrived()
        phone.arrival.seen(false)
        phone.arrival.seen(true)
        phone.arrival.network("mobile")
        phone.pass(60_000)
        assertEquals(1, phone.loads)
        assertFalse(phone.covered)
        // A reload the page made itself can still fail.
        phone.arrival.failed(Says.DOWN)
        assertTrue(phone.covered)
        phone.pass(3_000)
        assertEquals(2, phone.loads)
    }

    @Test
    fun triesAtOnceWhenThePhoneHasANetworkAgain() {
        val phone = Phone()
        phone.network = null
        phone.open()
        phone.arrival.failed(Says.NOT_FOUND)
        assertEquals(Says.OFFLINE, phone.says)
        phone.pass(500)
        phone.network = "wifi"
        phone.arrival.network("wifi")
        assertEquals(2, phone.loads)
        assertEquals(Says.CONNECTING, phone.says)
        phone.pass(2_000)
        phone.arrival.network("wifi")
        assertEquals("the network the try began on is no news, however late it is told", 2, phone.loads)
        phone.arrival.network("mobile")
        assertEquals("a try goes with its network", 3, phone.loads)
    }

    @Test
    fun asksForNothingWhileNobodyLooks() {
        val phone = Phone()
        phone.arrival.begin()
        phone.pass(60_000)
        assertEquals(0, phone.loads)
        phone.arrival.seen(true)
        phone.arrival.seen(false)
        phone.pass(60_000)
        assertEquals("the try under way ends, and no other follows", 1, phone.loads)
        phone.arrival.seen(true)
        assertEquals(2, phone.loads)
    }

    @Test
    fun givesAPageThatHasBegunToComeAsLongAgain() {
        val phone = Phone().open()
        phone.pass(9_000)
        phone.arrival.answered()
        phone.pass(9_000)
        assertEquals(0, phone.stops)
        assertEquals(Says.SLOW, phone.says)
        phone.pass(1_000)
        assertEquals(1, phone.stops)
        assertEquals(Says.TIMED_OUT, phone.says)
    }

    @Test
    fun takesAPageThatSaysNothingOnlyWhenItIsWhole() {
        val phone = Phone().open()
        phone.arrival.silent(whole = true)
        assertTrue("a try called off ends the same way, with nothing in hand", phone.covered)
        phone.arrival.answered()
        phone.arrival.silent(whole = false)
        assertEquals(Says.UNREACHABLE, phone.says)
        phone.arrival.silent(whole = true)
        assertTrue("what a failure leaves in the WebView is not HQ's page", phone.covered)
        phone.pass(3_000)
        phone.arrival.answered()
        phone.arrival.silent(whole = true)
        assertFalse(phone.covered)
    }

    @Test
    fun showsAPressThatFailsAtOnce() {
        val phone = Phone().open()
        phone.arrival.failed(Says.DOWN)
        phone.arrival.retry()
        phone.arrival.failed(Says.DOWN)
        assertEquals(Says.CONNECTING, phone.says)
        phone.pass(500)
        assertEquals(Says.DOWN, phone.says)
        phone.pass(3_000)
        assertEquals(3, phone.loads)
    }
}
