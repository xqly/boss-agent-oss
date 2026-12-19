package dev.bossagent.android

import android.content.Context
import androidx.core.content.edit

/**
 * The page's sign-in, handed to the app for its own connection to HQ's pushes
 * (ADR-0046), and how far that connection got. In the app's private preferences,
 * which are kept out of backups and device transfers like the rest of its data.
 */
object SavedSignIn {
    private const val FILE = "push"
    private const val TOKEN = "token"
    private const val CURSOR = "cursor"
    private const val SHOWN = "shown"
    private const val ASKED_BATTERY = "askedBattery"

    fun token(context: Context): String? = prefs(context).getString(TOKEN, null)

    /**
     * Keeps [token], and says whether it is a different one. A different sign-in starts
     * from nothing: what the last one was shown may have been another account's.
     */
    fun write(context: Context, token: String): Boolean {
        val prefs = prefs(context)
        if (prefs.getString(TOKEN, null) == token) return false
        prefs.edit {
            putString(TOKEN, token)
            remove(CURSOR)
            remove(SHOWN)
        }
        return true
    }

    fun clear(context: Context) {
        prefs(context).edit {
            remove(TOKEN)
            remove(CURSOR)
            remove(SHOWN)
        }
    }

    /** The last event id HQ sent, which it resumes after. */
    fun cursor(context: Context): String? = prefs(context).getString(CURSOR, null)

    fun saveCursor(context: Context, cursor: String) {
        prefs(context).edit { putString(CURSOR, cursor) }
    }

    /** The requests this app has shown, so one the Boss swiped away is not shown again on every reconnect. */
    fun shown(context: Context): Set<String> = prefs(context).getStringSet(SHOWN, null)?.toSet() ?: emptySet()

    fun saveShown(context: Context, shown: Set<String>) {
        prefs(context).edit { putStringSet(SHOWN, shown.toSet()) }
    }

    fun askedBattery(context: Context): Boolean = prefs(context).getBoolean(ASKED_BATTERY, false)

    fun markAskedBattery(context: Context) {
        prefs(context).edit { putBoolean(ASKED_BATTERY, true) }
    }

    private fun prefs(context: Context) = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
}
