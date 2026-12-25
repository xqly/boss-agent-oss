package dev.bossagent.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.net.toUri
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONException
import org.json.JSONObject

/**
 * The Hub's own page, full screen. The page signs in, keeps its token and talks to the
 * Client API itself; the app only frames it, and sends every other site to the browser.
 * The page hands the app its sign-in, for the app's own connection to HQ's pushes
 * (ADR-0046); a tapped push opens its task here. The page's Update button has the app
 * install the newer release HQ offers over itself (ADR-0048).
 */
class MainActivity : ComponentActivity() {
    private lateinit var hub: HubAddress
    private lateinit var frame: FrameLayout
    private lateinit var unreachable: View
    private var web: WebView? = null
    private var pendingFiles: ValueCallback<Array<Uri>>? = null

    /** Where the page that last spoke to the app hears back from it. */
    private var page: JavaScriptReplyProxy? = null

    /** Between onResume and onPause: the lifecycle only says RESUMED once onResume has returned. */
    private var inFront = false

    private val update = object : AppUpdate.Watcher {
        override fun updated(state: AppUpdate.State) = tellPage(state.message())

        override fun show(intent: Intent): Boolean {
            if (!inFront) return false
            try {
                startActivity(intent)
            } catch (_: ActivityNotFoundException) {
                AppUpdate.unshowable()
            }
            return true
        }
    }

    /** Whether Back has anywhere to go in the page, once the page has said so; null for one that does not say. */
    private var pageBack: Boolean? = null

    /**
     * Back closes what lies over the page, then goes to the page before, and leaves the app once
     * there is none (ADR-0053). The page takes the step itself: [WebView.goBack] passes over the
     * steps it made without a touch, as the list it puts under a task that a push opened.
     */
    private val back = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            if (pageBack == null) web?.goBack() else web?.evaluateJavascript("history.back()", null)
        }
    }

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        pendingFiles?.onReceiveValue(chosenFiles(result.resultCode, result.data))
        pendingFiles = null
    }

    /** Asked once per launch at most: Android itself stops asking after the Boss declines twice. */
    private var askedNotifications = false
    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) receivePushes(reconnect = false)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val saved = SavedHub.read(this)
        if (saved == null) {
            startActivity(Intent(this, AddressActivity::class.java))
            finish()
            return
        }
        hub = saved
        AppUpdate.clean(this)
        AppUpdate.attach(update)
        setContentView(R.layout.activity_main)
        fitSystemBars(findViewById(R.id.root))
        frame = findViewById(R.id.page)
        unreachable = findViewById(R.id.unreachable)
        findViewById<View>(R.id.retry).setOnClickListener {
            unreachable.visibility = View.GONE
            web?.let { if (it.url == null) it.loadUrl(hub.page) else it.reload() }
        }
        findViewById<View>(R.id.changeAddress).setOnClickListener {
            startActivity(Intent(this, AddressActivity::class.java))
        }
        onBackPressedDispatcher.addCallback(this, back)
        // Debug builds can be inspected from chrome://inspect on the computer they are plugged into.
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        val view = newWebView()
        if (savedInstanceState == null || view.restoreState(savedInstanceState) == null) view.loadUrl(hub.page + taskHash(intent))
    }

    /** A tapped push, while the page is already open: it moves to that task without reloading. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val hash = taskHash(intent)
        if (hash.isNotEmpty()) web?.evaluateJavascript("location.hash = ${JSONObject.quote(hash)}", null)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web?.saveState(outState)
    }

    override fun onResume() {
        super.onResume()
        web?.onResume()
        inFront = true
        AppUpdate.resumed(this)
    }

    override fun onPause() {
        inFront = false
        web?.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        AppUpdate.detach(update)
        page = null
        pendingFiles?.onReceiveValue(null)
        pendingFiles = null
        web?.let {
            frame.removeView(it)
            it.destroy()
        }
        web = null
        super.onDestroy()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun newWebView(): WebView {
        val view = WebView(this)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            // The page's own sounds, for a request that arrives while it is open.
            mediaPlaybackRequiresUserGesture = false
        }
        view.setBackgroundColor(getColor(R.color.page))
        keepKeyboardOut(view)
        view.webViewClient = PageClient()
        view.webChromeClient = Chrome()
        // Only HQ's own page, in its top frame, can hand over a sign-in or ask for an update.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(view, "bossApp", setOf(hub.origin)) { _, message, sourceOrigin, isMainFrame, reply ->
                if (isMainFrame && hub.owns(sourceOrigin.toString())) fromPage(message.data, reply)
            }
        }
        // The page downloads a file through a blob: address, which only the page itself can read.
        view.setDownloadListener { _, _, _, _, _ ->
            Toast.makeText(this, R.string.app_page_downloadUnavailable, Toast.LENGTH_LONG).show()
        }
        frame.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web = view
        pageBack = null
        back.isEnabled = false
        return view
    }

    /** `#task=<node>/<session>` for a tapped push, as the page writes a task's address; empty otherwise. */
    private fun taskHash(intent: Intent?): String {
        if (intent?.action != OPEN_TASK) return ""
        val node = intent.getStringExtra(EXTRA_NODE) ?: return ""
        val session = intent.getStringExtra(EXTRA_SESSION) ?: return ""
        return "#task=${Uri.encode(node)}/${Uri.encode(session)}"
    }

    /**
     * The page says who is signed in, `{"t":"signin","token":…}` or `{"t":"signout"}`; asks
     * which release the app is, `{"t":"app"}`; has it update itself, `{"t":"update"}`; or says
     * whether Back has anywhere to go in it, `{"t":"back","can":…}`.
     */
    private fun fromPage(message: String?, reply: JavaScriptReplyProxy) {
        val said = try {
            JSONObject(message ?: return)
        } catch (_: JSONException) {
            return
        }
        when (said.optString("t")) {
            "app" -> {
                page = reply
                tellPage(AppUpdate.describe(this))
                tellPage(AppUpdate.state.message())
            }
            "update" -> {
                page = reply
                AppUpdate.start(this, hub)
            }
            "signin" -> {
                val token = said.optString("token")
                if (token.isEmpty()) return
                receivePushes(reconnect = SavedSignIn.write(this, token))
            }
            "back" -> {
                val can = said.optBoolean("can")
                pageBack = can
                back.isEnabled = can
            }
            "signout" -> {
                SavedSignIn.clear(this)
                PushService.stop(this)
                Notices.clear(this)
            }
        }
    }

    private fun tellPage(message: String) {
        // Only a page heard through the listener has a reply, and only where the listener exists.
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        try {
            page?.postMessage(message)
        } catch (_: IllegalStateException) {
            // That page has gone; the next one asks again.
        }
    }

    /** Starts the connection for the pushes, asking first for what it needs. */
    private fun receivePushes(reconnect: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            if (!askedNotifications) {
                askedNotifications = true
                askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
            return
        }
        PushService.start(this, reconnect)
        askBatteryOnce()
    }

    /**
     * Without this the phone's battery rules cut the connection that is the app's only
     * push channel. Asked once; the Boss can change it later in the phone's settings.
     */
    @SuppressLint("BatteryLife")
    private fun askBatteryOnce() {
        if (!Notices.allowed(this) || SavedSignIn.askedBattery(this)) return
        if (getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)) return
        SavedSignIn.markAskedBattery(this)
        try {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:$packageName".toUri()))
        } catch (_: ActivityNotFoundException) {
            // A phone without the dialog; the setting is in its own battery pages.
        }
    }

    private fun openElsewhere(url: Uri) {
        if (url.scheme?.lowercase() !in setOf("http", "https", "mailto")) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            // Nothing on the phone opens it; the page stays where it was.
        }
    }

    private fun chosenFiles(resultCode: Int, data: Intent?): Array<Uri>? {
        if (resultCode != RESULT_OK || data == null) return null
        val clip = data.clipData
        if (clip != null && clip.itemCount > 0) return (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }.toTypedArray()
        return WebChromeClient.FileChooserParams.parseResult(resultCode, data)
    }

    private inner class PageClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame || hub.owns(request.url.toString())) return false
            openElsewhere(request.url)
            return true
        }

        /** Another page has loaded, not another address of the same one: it says for itself where Back goes. */
        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            pageBack = null
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
            back.isEnabled = pageBack ?: view.canGoBack()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) unreachable.visibility = View.VISIBLE
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
            if (request.isForMainFrame && errorResponse.statusCode >= 500) unreachable.visibility = View.VISIBLE
        }

        /** The page's renderer died, usually for memory: start a new one rather than letting the app go with it. */
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            frame.removeView(view)
            view.destroy()
            if (web === view) web = null
            newWebView().loadUrl(hub.page)
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: WebChromeClient.FileChooserParams,
        ): Boolean {
            pendingFiles?.onReceiveValue(null)
            pendingFiles = callback
            return try {
                pickFiles.launch(params.createIntent())
                true
            } catch (_: ActivityNotFoundException) {
                pendingFiles = null
                false
            }
        }
    }

    companion object {
        /** A tapped push: open [EXTRA_NODE]'s task [EXTRA_SESSION]. */
        const val OPEN_TASK = "dev.bossagent.android.action.OPEN_TASK"
        const val EXTRA_NODE = "node"
        const val EXTRA_SESSION = "session"
    }
}
