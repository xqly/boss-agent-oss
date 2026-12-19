package dev.bossagent.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** After the phone restarts, or the app is updated, the connection for its pushes starts again (ADR-0046). */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) PushService.start(context)
    }
}
