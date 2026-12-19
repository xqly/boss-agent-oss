package dev.bossagent.android

import android.view.View
import android.webkit.WebView
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding

/** What the app keeps the page clear of: the status and navigation bars, the camera cutout and the keyboard. */
private val padded = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()

/** [insets] with the app's padding already taken out: none of it covers what lies inside. */
private fun inside(insets: WindowInsetsCompat): WindowInsetsCompat =
    WindowInsetsCompat.Builder(insets).setInsets(padded, Insets.NONE).build()

/**
 * Pads [view] clear of the bars, the cutout and the keyboard. Its children are told those cover
 * nothing, rather than not told at all, so a WebView that once heard of a keyboard hears it go.
 */
fun fitSystemBars(view: View) {
    ViewCompat.setOnApplyWindowInsetsListener(view) { target, insets ->
        val bars = insets.getInsets(padded)
        target.updatePadding(left = bars.left, top = bars.top, right = bars.right, bottom = bars.bottom)
        inside(insets)
    }
}

/**
 * The app already shrinks [web] to end above the keyboard; WebView 139 and later would also shrink
 * the page's visible area by the keyboard's height, leaving a blank band the keyboard's size.
 */
fun keepKeyboardOut(web: WebView) {
    ViewCompat.setOnApplyWindowInsetsListener(web) { view, insets -> ViewCompat.onApplyWindowInsets(view, inside(insets)) }
}
