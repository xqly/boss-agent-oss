package dev.bossagent.android

/** One Server-Sent Event: its name, its data, and the last id the stream gave up to it. */
data class SseEvent(val name: String, val data: String, val id: String?)

/**
 * Reads `text/event-stream` one line at a time, as the HTML standard has a browser do:
 * comments and unknown fields are skipped, `data` lines are joined by newlines, a blank
 * line ends the event, and the last `id` carries over to the events after it.
 */
class SseParser {
    private val data = StringBuilder()
    private var hasData = false
    private var name = ""

    /** The id to resume from: the last one the stream sent. */
    var lastId: String? = null
        private set

    /** Takes one line without its line ending, and returns the event a blank line completes. */
    fun line(line: String): SseEvent? {
        if (line.isEmpty()) {
            val event = if (hasData) SseEvent(name.ifEmpty { "message" }, data.toString(), lastId) else null
            data.setLength(0)
            hasData = false
            name = ""
            return event
        }
        if (line.startsWith(':')) return null
        val colon = line.indexOf(':')
        val field = if (colon < 0) line else line.substring(0, colon)
        val value = if (colon < 0) "" else line.substring(colon + 1).removePrefix(" ")
        when (field) {
            "data" -> {
                if (hasData) data.append('\n')
                data.append(value)
                hasData = true
            }
            "event" -> name = value
            "id" -> if ('\u0000' !in value) lastId = value
        }
        return null
    }
}
