package dev.bossagent.android

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The app reads HQ's pushes as Server-Sent Events (ADR-0046). Read wrongly, a request
 * never rings, or the app resumes from the wrong place and misses what came while it
 * was away.
 */
class SseParserTest {
    private fun read(text: String): Pair<List<SseEvent>, String?> {
        val parser = SseParser()
        val events = text.split("\n").mapNotNull(parser::line)
        return events to parser.lastId
    }

    @Test
    fun readsEventsAsHqWritesThem() {
        val (events, lastId) = read(
            "id: a1b2:7\nevent: push\ndata: {\"at\":1}\n\n" +
                ": ping\n\n" +
                "event: pending\ndata: {\"items\":[]}\n\n",
        )
        assertEquals(listOf(SseEvent("push", "{\"at\":1}", "a1b2:7"), SseEvent("pending", "{\"items\":[]}", "a1b2:7")), events)
        assertEquals("a1b2:7", lastId)
    }

    @Test
    fun joinsDataLinesAndSkipsWhatItDoesNotKnow() {
        val (events, lastId) = read("retry: 5000\nfoo: bar\ndata:one\ndata: two\n\n\n\nid\ndata: x\n\n")
        assertEquals(listOf(SseEvent("message", "one\ntwo", null), SseEvent("message", "x", "")), events)
        assertEquals("", lastId)
    }
}
