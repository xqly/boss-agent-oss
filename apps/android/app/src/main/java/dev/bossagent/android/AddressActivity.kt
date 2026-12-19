package dev.bossagent.android

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** Asks which Hub to show, and keeps the address only once that Hub has answered. */
class AddressActivity : ComponentActivity() {
    private val worker: ExecutorService = Executors.newSingleThreadExecutor()
    private lateinit var field: EditText
    private lateinit var connect: Button
    private lateinit var problem: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_address)
        fitSystemBars(findViewById(R.id.root))
        field = findViewById(R.id.address)
        connect = findViewById(R.id.connect)
        problem = findViewById(R.id.problem)
        if (savedInstanceState == null) SavedHub.read(this)?.let { field.setText(it.origin) }
        field.setOnEditorActionListener { _, action, _ ->
            if (action == EditorInfo.IME_ACTION_GO) {
                submit()
                true
            } else {
                false
            }
        }
        connect.setOnClickListener { submit() }
    }

    override fun onDestroy() {
        worker.shutdownNow()
        super.onDestroy()
    }

    private fun submit() {
        if (!connect.isEnabled) return
        val hub = HubAddress.parse(field.text.toString())
        if (hub == null) {
            show(getString(R.string.app_address_invalid))
            return
        }
        problem.visibility = View.GONE
        connect.isEnabled = false
        connect.setText(R.string.app_address_connecting)
        worker.execute {
            val outcome = probe(hub)
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                connect.isEnabled = true
                connect.setText(R.string.app_address_connect)
                when (outcome) {
                    Probe.HUB -> open(hub)
                    Probe.NOT_HUB -> show(getString(R.string.app_address_notHub, hub.origin))
                    Probe.UNREACHABLE -> show(getString(R.string.app_address_unreachable, hub.origin))
                }
            }
        }
    }

    private fun open(hub: HubAddress) {
        // The sign-in and what was shown belong to the HQ chosen before.
        if (SavedHub.read(this) != hub) {
            PushService.stop(this)
            SavedSignIn.clear(this)
            Notices.clear(this)
        }
        SavedHub.write(this, hub)
        // A fresh task, so the page of a Hub chosen before is not left behind it.
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        finish()
    }

    private fun show(message: String) {
        problem.text = message
        problem.visibility = View.VISIBLE
    }
}
