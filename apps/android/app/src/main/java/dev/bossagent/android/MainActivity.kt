package dev.bossagent.android

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.os.Bundle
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

/**
 * The Hub's own page, full screen. The page signs in, keeps its token and talks to the
 * Client API itself; the app only frames it, and sends every other site to the browser.
 */
class MainActivity : ComponentActivity() {
    private lateinit var hub: HubAddress
    private lateinit var frame: FrameLayout
    private lateinit var unreachable: View
    private var web: WebView? = null
    private var pendingFiles: ValueCallback<Array<Uri>>? = null

    /** Back steps through the page's own history first, and leaves the app once there is none. */
    private val back = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            web?.goBack()
        }
    }

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        pendingFiles?.onReceiveValue(chosenFiles(result.resultCode, result.data))
        pendingFiles = null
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
        if (savedInstanceState == null || view.restoreState(savedInstanceState) == null) view.loadUrl(hub.page)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web?.saveState(outState)
    }

    override fun onResume() {
        super.onResume()
        web?.onResume()
    }

    override fun onPause() {
        web?.onPause()
        super.onPause()
    }

    override fun onDestroy() {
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
        // The page downloads a file through a blob: address, which only the page itself can read.
        view.setDownloadListener { _, _, _, _, _ ->
            Toast.makeText(this, R.string.app_page_downloadUnavailable, Toast.LENGTH_LONG).show()
        }
        frame.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web = view
        back.isEnabled = false
        return view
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

        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
            back.isEnabled = view.canGoBack()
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
}
