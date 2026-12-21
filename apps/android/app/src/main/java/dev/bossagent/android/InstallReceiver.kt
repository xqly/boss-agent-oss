package dev.bossagent.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Where the phone's installer says how an update went (ADR-0048). */
class InstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        AppUpdate.installerSaid(intent)
    }
}
