package dev.bossagent.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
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
 * Until the page is there, the app itself says how getting it goes (ADR-0054).
 * The page hands the app its sign-in, for the app's own connection to HQ's pushes
 * (ADR-0046); a tapped push opens its task here. The page's Update button has the app
 * install the newer release HQ offers over itself (ADR-0048).
 */
class MainActivity : ComponentActivity() {
    private lateinit var hub: HubAddress
    private lateinit var frame: FrameLayout

    /** The app's own screen, over the page until there is one. */
    private lateinit var cover: View
    private lateinit var coverState: TextView
    private lateinit var coverActions: View
    private var web: WebView? = null
    private var pendingFiles: ValueCallback<Array<Uri>>? = null

    /** Where in HQ's page the Boss is: a page the phone took away while nobody looked opens there again. */
    private var address = ""

    /** Whether [web] has something to load again, if only the WebView's own words for a failure. */
    private var reloadable = false

    /** The task of a tapped push, until the page has been told of it. */
    private var tapped: String? = null

    private val main = Handler(Looper.getMainLooper())
    private val arrival = Arrival(Screen())

    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = arrival.network(network)
    }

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
        setUpCover()
        onBackPressedDispatcher.addCallback(this, back)
        // Debug builds can be inspected from chrome://inspect on the computer they are plugged into.
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        val left = savedInstanceState?.getString(ADDRESS)?.takeIf(hub::owns)
        if (left == null) tapped = taskHash(intent)
        address = left ?: (hub.page + tapped.orEmpty())
        arrival.begin()
    }

    /** A tapped push, while the app is already open: a page that is there moves to that task without reloading. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val hash = taskHash(intent) ?: return
        tapped = hash
        if (arrival.here) return openTapped()
        address = hub.page + hash
        dropWebView()
        arrival.begin()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(ADDRESS, address)
    }

    override fun onStart() {
        super.onStart()
        arrival.seen(true)
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network, main)
    }

    override fun onStop() {
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        arrival.seen(false)
        super.onStop()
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
        main.removeCallbacksAndMessages(null)
        pendingFiles?.onReceiveValue(null)
        pendingFiles = null
        dropWebView()
        super.onDestroy()
    }

    private fun setUpCover() {
        cover = findViewById(R.id.cover)
        coverState = findViewById(R.id.coverState)
        coverActions = findViewById(R.id.coverActions)
        findViewById<TextView>(R.id.coverAddress).text = hub.origin.substringAfter("://")
        findViewById<View>(R.id.retry).setOnClickListener { arrival.retry() }
        findViewById<View>(R.id.changeAddress).setOnClickListener { changeAddress() }
        // As far down as the page has it: `.boot-box` in app.css, higher up in a low window.
        val box = findViewById<View>(R.id.coverBox)
        val density = resources.displayMetrics.density
        cover.addOnLayoutChangeListener { _, _, top, _, bottom, _, _, _, _ ->
            val height = (bottom - top) / density
            val above = if (height > 500) 62 else 122
            box.translationY = (height / 2 - above) * density
        }
    }

    private fun words(says: Says, status: Int): String = when (says) {
        Says.CONNECTING -> getString(R.string.app_page_connecting)
        Says.SLOW -> getString(R.string.app_page_slow)
        Says.OFFLINE -> getString(R.string.app_page_offline)
        Says.UNREACHABLE -> getString(R.string.app_page_unreachable)
        Says.TIMED_OUT -> getString(R.string.app_page_timedOut)
        Says.NOT_FOUND -> getString(R.string.app_page_notFound)
        Says.INSECURE -> getString(R.string.app_page_insecure)
        Says.DOWN -> getString(R.string.app_page_down)
        Says.ANSWERED -> getString(R.string.app_page_answered, status.toString())
    }

    private fun changeAddress() {
        startActivity(Intent(this, AddressActivity::class.java))
    }

    /** Back from the app's own screen leaves the app: the page under it has nothing to show. */
    private fun fitBack() {
        back.isEnabled = arrival.here && (pageBack ?: (web?.canGoBack() == true))
    }

    /** Has the page open the task of a tapped push at its newest, even when it is open already. One from before `bossOpen` goes to its address. */
    private fun openTapped() {
        val hash = JSONObject.quote(tapped ?: return)
        tapped = null
        web?.evaluateJavascript("window.bossOpen ? bossOpen($hash) : (location.hash = $hash)", null)
    }

    private fun dropWebView() {
        val view = web ?: return
        web = null
        page = null
        frame.removeView(view)
        view.destroy()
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
        // Only HQ's own page, in its top frame, can hand over a sign-in, ask for an update or read the clipboard.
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
        reloadable = false
        pageBack = null
        return view
    }

    /** `#task=<node>/<session>` for a tapped push, as the page writes a task's address; null otherwise. */
    private fun taskHash(intent: Intent?): String? {
        if (intent?.action != OPEN_TASK) return null
        val node = intent.getStringExtra(EXTRA_NODE) ?: return null
        val session = intent.getStringExtra(EXTRA_SESSION) ?: return null
        return "#task=${Uri.encode(node)}/${Uri.encode(session)}"
    }

    /**
     * The page says that it is there, `{"t":"boot"}`, and hears the same back; has the app ask
     * for another address of HQ, `{"t":"address"}`; says who is signed in,
     * `{"t":"signin","token":…}` or `{"t":"signout"}`; asks which release the app is,
     * `{"t":"app"}`; has it update itself, `{"t":"update"}`; asks for the words on the clipboard,
     * `{"t":"clipboard"}`, when the Boss presses Paste in a terminal; or says whether Back has
     * anywhere to go in it, `{"t":"back","can":…}`.
     */
    private fun fromPage(message: String?, reply: JavaScriptReplyProxy) {
        val said = try {
            JSONObject(message ?: return)
        } catch (_: JSONException) {
            return
        }
        // Whatever it says, it is there to say it: an HQ from before `boot` says other things first.
        arrival.arrived()
        when (said.optString("t")) {
            "boot" -> {
                page = reply
                tellPage("""{"t":"boot"}""")
            }
            "address" -> changeAddress()
            "app" -> {
                page = reply
                tellPage(AppUpdate.describe(this))
                tellPage(AppUpdate.state.message())
            }
            "update" -> {
                page = reply
                AppUpdate.start(this, hub)
            }
            "clipboard" -> {
                page = reply
                tellPage(JSONObject().put("t", "clipboard").put("text", clipboardWords()).toString())
            }
            "signin" -> {
                val token = said.optString("token")
                if (token.isEmpty()) return
                receivePushes(reconnect = SavedSignIn.write(this, token))
            }
            "back" -> {
                pageBack = said.optBoolean("can")
                fitBack()
            }
            "signout" -> {
                SavedSignIn.clear(this)
                PushService.stop(this)
                Notices.clear(this)
            }
        }
    }

    /** A WebView never lets a page read the clipboard (ADR-0058). Empty when it holds no words, such as a picture. */
    private fun clipboardWords(): String {
        val clip = getSystemService(ClipboardManager::class.java).primaryClip ?: return ""
        return if (clip.itemCount > 0) clip.getItemAt(0).text?.toString().orEmpty() else ""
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
            // Sent elsewhere on the way to HQ's page: the Boss tapped no link.
            if (arrival.here) openElsewhere(request.url) else arrival.failed(Says.UNREACHABLE)
            return true
        }

        /** Another page has loaded, not another address of the same one: it says for itself where Back goes. */
        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            pageBack = null
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
            reloadable = true
            if (url != null && hub.owns(url)) address = url
            fitBack()
        }

        override fun onPageCommitVisible(view: WebView, url: String?) = arrival.answered()

        /** A page with a screen of its own has said by now that it is there, unless the script for it did not come. */
        override fun onPageFinished(view: WebView, url: String?) {
            if (arrival.here) return
            view.evaluateJavascript("!!window.bossBoot || !document.getElementById('boot')") { arrival.silent(whole = it == "true") }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) arrival.failed(whyFailed(error.errorCode, error.description.toString()))
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
            val status = errorResponse.statusCode
            if (request.isForMainFrame && status >= 500) arrival.failed(whyAnswered(status), status)
        }

        /** Never past it: the Boss's password would go there next. */
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            // A page that is there says for itself what it lost.
            if (!arrival.here) arrival.failed(Says.INSECURE)
        }

        /** The page's renderer died, usually for memory: get the page again, once somebody looks, rather than letting the app go with it. */
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            dropWebView()
            arrival.begin()
            return true
        }
    }

    private inner class Screen : Arrival.Host {
        private var due: Runnable? = null

        override val now: Long get() = SystemClock.elapsedRealtime()

        override val network: Network? get() = getSystemService(ConnectivityManager::class.java).activeNetwork

        override fun load() {
            val view = web ?: newWebView()
            // To loadUrl, an address that differs from the page's only after its # is a step within the page.
            if (reloadable) view.reload() else view.loadUrl(address)
        }

        override fun stop() {
            web?.stopLoading()
        }

        override fun show(says: Says, status: Int, actions: Boolean) {
            val words = words(says, status)
            // The same words set again would be read out again.
            if (coverState.text.toString() != words) coverState.text = words
            coverActions.visibility = if (actions) View.VISIBLE else View.INVISIBLE
            cover.visibility = View.VISIBLE
            frame.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            fitBack()
        }

        /** Not before the page's first picture is ready, since it is blank until then; one that never says so is shown all the same. */
        override fun leave() {
            fitBack()
            openTapped()
            web?.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
                override fun onComplete(requestId: Long) = uncover()
            })
            main.postDelayed({ uncover() }, 500)
        }

        private fun uncover() {
            if (!arrival.here) return
            cover.visibility = View.GONE
            frame.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
        }

        override fun after(ms: Long, then: (() -> Unit)?) {
            due?.let { main.removeCallbacks(it) }
            due = null
            if (then == null) return
            due = Runnable { then() }.also { main.postDelayed(it, ms) }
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

        /** In the activity's saved state: where in HQ's page the Boss was. */
        private const val ADDRESS = "address"
    }
}
