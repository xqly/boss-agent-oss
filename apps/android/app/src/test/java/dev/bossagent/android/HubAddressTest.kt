package dev.bossagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The app shows only the Hub's own origin, and sends the sign-in token nowhere else:
 * a lookalike host or another port inside the app's frame could ask for the password.
 */
class HubAddressTest {
    @Test
    fun keepsAnHttpsOriginAndNothingElse() {
        assertEquals("https://hub.example.com", HubAddress.parse(" hub.example.com/ ")?.origin)
        assertEquals("https://hub.example.com:8443", HubAddress.parse("HTTPS://Hub.Example.com:8443")?.origin)
        assertEquals("https://hub.example.com", HubAddress.parse("https://hub.example.com:443")?.origin)
        for (typed in listOf("http://hub.example.com", "https://hub.example.com/boss", "https://ann@hub.example.com", "https://hub.example.com/?a=1", "")) {
            assertNull(typed, HubAddress.parse(typed))
        }
    }

    @Test
    fun ownsOnlyItsOwnOrigin() {
        val hub = HubAddress.parse("https://hub.example.com")!!
        assertTrue(hub.owns("https://hub.example.com/#task/edge/s_1"))
        assertTrue(hub.owns("https://HUB.example.com:443/shell.html?id=1"))
        assertFalse(hub.owns("https://hub.example.com.evil.test/"))
        assertFalse(hub.owns("https://hub.example.com@evil.test/"))
        assertFalse(hub.owns("https://hub.example.com:8443/"))
        assertFalse(hub.owns("http://hub.example.com/"))
        assertFalse(hub.owns("https://evil.test/?next=https://hub.example.com/"))
    }
}
