# Shells: what tmux and xterm.js actually do

For [ADR-0024](../adr/0024-shells-on-the-hub-page.md), 2026-11-20. The tmux side was
measured with tmux 3.4 on Ubuntu 24.04 (arm64), against a private server configured as
`boss terminal start` configures the terminal host, and is pinned by
`packages/cli/src/shell-host.test.ts`. The xterm.js side was read from the
`@xterm/xterm` 6.0.0 build and its upstream issues; no browser was available to watch
it, so the Shell view's manual checks are what confirm it. What follows them under
"On a phone" was measured in Chromium on 2027-01-01, for
[ADR-0058](../adr/0058-a-terminal-fits-a-phone.md). Re-check all of it on an upgrade.

## tmux 3.4

| Behaviour | Measured | Consequence |
|---|---|---|
| `-N` | A client with `-N` and no server fails ("error connecting to …") and starts none. | Every gateway call uses `-N`. A server the gateway started would live in `boss-leader.service`'s cgroup and die with it. |
| Session targets | `set-option -t =shell-x` and `show-options -t =shell-x` answer "no such session", even for a session that exists, because their `-t` is read as a pane target. `=shell-x:` matches the session exactly, and not `shell-xy`. `kill-session` and `has-session` accept `=shell-x`. | Option and pane commands use `=shell-<id>:`. |
| One invocation | `set -g history-limit 5000 ; new-session … ; set -g history-limit 1000 ; set-option -t =name: …` runs in order before anything else: the new pane has `#{history_limit}` 5000 and the global value is 1000 again. | A Shell is created and tagged in one call, with no gate in its command. No argument may end in `;`, which tmux reads as a separator. |
| `history-limit` | Read when a pane is created. | Raised only around the Shell's own `new-session`. |
| A new pane | Listed at once after `new-session` returns, on a loaded CI runner, its `#{pane_current_path}` was the tmux server's own folder: the forked process had not yet changed directory. | ShellHost waits up to a second for the pane to run the shell in its folder before it lists the new Shell. |
| Option scopes | `status`, `prefix`, `prefix2`, `mouse`, `detach-on-destroy` and user options are session options; `remain-on-exit` is a window option; `escape-time` is a server option, 500 ms by default (tmux 3.5 lowered it to 10). | Per-Shell settings never reach Claude's sessions. `escape-time` is the one change to the whole host. |
| `prefix None` | Ctrl-b reaches the program (`cat -v` shows `^B`); the host's `bind-key w` is unreachable. | Nothing typed in a Shell reaches tmux. |
| Terminal type | The client reads terminfo itself: `TERMINFO=<dir> TERM=xterm-boss` works, and `list-clients` reports `xterm-boss`. Compiled from `smcup@, rmcup@, indn@, E3@, Tc, use=xterm-256color`, the client never sent `CSI ?1049h` or `CSI n S`. | Only the page's clients change; SSH clients keep `xterm-256color` and their alternate screen. |
| Size | With `window-size latest`, resizing the client's pty resizes the window to match. | The viewer that typed last sets the size. |
| Fast output | Of output that tmux reads in one go, it draws only what is on the screen at the end of it. `seq 1 300` in 49 rows: about 200 lines never reached the client, and some 2,300 of `seq 1 3000`; the pane's own history has every one. A line printed every few milliseconds is never left out. It takes more than a screenful at once. | The client's scrollback cannot be relied on. Whoever scrolls back is given the pane's history again. |
| A client's first drawing | It begins with `CSI ?1h`, and the whole screen has come within 50 ms of it, in one piece or a few. | What a new connection sends can be gathered and drawn in one step. |
| `pane_current_command` | The first word of the command line in front. A script's is what reads it: `node` for Codex, and for Claude Code behind Boss Agent's wrapper. | ShellHost reads the script's own name from `/proc`. |
| Leaving | SIGHUP to the client's process group detaches it; the session stays with `session_attached` 0. An `exit` ends the session (`remain-on-exit off`) and the client prints mode resets and `[exited]` before exiting 0. | The gateway drops that last line, and tells the viewer `ended`. |

## xterm.js 6.0, read from its build

- **Inline style.** It fills `<style>` elements by `textContent` in `DomRenderer` and in
  `Viewport` (its scrollbar), and has no nonce option, so `style-src 'self'` blocks
  them. The WebGL renderer avoids `DomRenderer`'s but not `Viewport`'s. Upstream:
  [#4445](https://github.com/xtermjs/xterm.js/issues/4445), open since 2023;
  [#5805](https://github.com/xtermjs/xterm.js/pull/5805) closed unmerged.
- **Scrollback.** Lines leave the top into scrollback only from the normal screen with
  the full screen as the scroll region; the alternate screen keeps none, and
  `CSI n S` drops the lines it scrolls. In a buffer without scrollback, the mouse wheel
  becomes arrow keys unless a wheel handler says otherwise.
- **Its own words.** An OSC 8 link opens a hard-coded English confirmation, then
  `window.open`; a `linkHandler` replaces both. `Terminal.strings.promptLabel` and
  `tooMuchOutput` are the only localisable strings.
- **Fitting.** A hidden terminal measures as a sliver, and must not be fitted.
  `@xterm/addon-fit` always leaves 14px for a scrollbar. The size of a cell is the size
  of `.xterm-screen`, which the page sets, divided by the columns and rows.
- **Packaging.** `lib/xterm.mjs` is an ES module with no imports of its own, served as it
  is. There is no exports map.

## On a phone

xterm.js 6.0.0 in Chromium, a page of 360×736 CSS pixels with a touch screen, 2027-01-01. What
is said of the app, a keyboard, the clipboard and the phone's settings was seen in the app itself,
in an emulator with Android 16, WebView 133 and Gboard.

| Behaviour | Measured | Consequence |
|---|---|---|
| A finger | It neither scrolls nor selects. xterm.js listens to a wheel and a mouse, and the mouse events a browser makes of a tap start a selection. | `shell-touch.js` does both, and keeps those events from xterm.js. |
| Rows under a finger | The DOM renderer puts new elements in place of a row as it draws it, and the one the finger came down on is gone: no more events come from it. | The pointer is captured by the document's body. |
| A throw | Chromium takes a fast drag in a frame for a scroll of its own even where `touch-action: none` leaves nothing to scroll, and swallows the next second's taps on the whole page as ones that stop it. | `touchstart` is listened to without `passive`, and its default prevented. |
| The first press | The app's page has no focus before a press that the browser takes for its own. Where `touchstart` was always prevented, the first tap in a Terminal brought no keyboard. | It is prevented only once `document.hasFocus()`. |
| A word being composed | xterm.js sends it on `compositionend`. Until then there is a `keydown` 229 and an `input` for each change. | `shell-typing.js` mirrors the field on each `input`, and keeps those events from xterm.js. |
| A Chinese word | Gboard's Pinyin keeps the letters in its own strip and writes the word that is chosen, in one `input`. Enter writes the letters as they stand. | Nothing of it is in the Shell before. `q` leaves `less` after an Enter, or with the keyboard in English. |
| A command right after another | Gboard's Pinyin drops the letters it holds when the cursor moves by anything but its own writing, its own Enter too. Typed with no pause after an Enter, 21 of 80 words were whole in a field that no script touches, and 2 of 20 in the Terminal, where xterm.js empties it. With 0.4 s between, all were. Where Enter was kept from the field, all 20 were. In English nothing is held, and nothing lost. | For a keyboard that writes whole words, Enter leaves the field as it is, and so does a key of the row. Any other gets a new line, or it takes the next word for the rest of the last one. |
| An empty field | Backspace changes nothing in it, so there is no `input`. | The field always holds one character that stands for what is in the Shell already. |
| The keyboard, put away by Back | The field keeps its focus. Another `focus()` brings no keyboard, and a press anywhere else on the page does. | The field gives up its focus as the screen grows again, and before it is given it anew. |
| The cursor | Not drawn before the first focus. `CSI ?1047l`, which leaves an alternate screen that was never entered, makes it show. | Written once, where nothing focuses the terminal. |
| Chinese marks | Chromium's `text-spacing-trim` draws 「，」 half as wide beside another mark, or where `WidthCache` measures it, repeated. The rest of the line was 6px off its columns. | `text-spacing-trim: space-all` on the terminal: 0px. |
| Lines, blocks and marks | Android's `monospace`, Droid Sans Mono, has none. At 11px, where a cell is 6.6px wide, `─│█░●` come from another font at 11px. No font has `⏵`, which is an empty square, and `⏸⏺` are emoji in colour. | A font of HQ's own stands before it. |
| A font that comes late | xterm.js's `WidthCache` measures each mark once for each `fontFamily`, and spaces it as it was then. | The font is named only once it is there. |
| Larger text in the phone's settings | At 1.3 the WebView draws 11px as 14.3px. xterm.js measures letters on an `OffscreenCanvas`, which is not told: they lay 6.6px apart, pressed together. | The Terminal's frame has no `OffscreenCanvas`, and xterm.js measures an element of the page instead. |
| Made narrower | bash writes its prompt again under the lines that were wrapped. | A phone opens a Shell at its own size. |
| The clipboard | `navigator.clipboard.readText()` is refused in an Android WebView, whatever the gesture. | The app reads it. |

### The font of lines and marks

`packages/hub/web/shell-marks.woff2` is [JuliaMono](https://github.com/cormullion/juliamono)
0.63.2, Regular, cut down to what programs draw with and Droid Sans Mono has not: lines, blocks,
braille, arrows, shapes, and the marks of prompts and agents. `①`, `Ⅱ` and `℃` are in it too, as a
Chinese font draws them wider than the one cell they have. Every one is 0.6em wide, as a letter of
Droid Sans Mono is. What Android draws as an emoji of two cells (`⏳`, `✅`) is left to it.

JuliaMono's lines reach past their cell, and meet. Its blocks end with the cell, which left seams
between them, so their edges are moved out as far. The SIL Open Font License it is under lies
beside the font, and reserves its name: the font here has none.

To make it again, with `fonttools` and `brotli` from PyPI, `python3 marks.py JuliaMono-Regular.ttf
shell-marks.woff2`, and the same ranges in `shell-frame.css`:

```python
import sys
from fontTools import subset
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

MARKS = """
2010-2012 2016 2023 2025 203B 203E 2043 2103 2109 2139 2150-216B 2170-2179 2190-21FF
2208 2212 2218-221A 221E 2227-222B 2234-2235 223C 2248 2260-2261 2264-2265 2295-2299
22A2-22A5 22C5 22EE-22EF 2300-2319 231C-23E8 23ED-23EF 23F1-23F2 23F4-23FF 2460-2473
24EA 2500-25FC 25FF 2605-2606 2610-2612 2630 2639-263A 2660-2667 2669-266F 2690-2691
2699 26A0 2700-2704 2706-2709 270C-2727 2729-274B 274D 274F-2752 2756 2758-2794
2798-27AF 27B1-27BE 27F2-27F3 2800-28FF 29C9 2B05-2B07 2B21-2B22 E0A0-E0D4
"""

font = TTFont(sys.argv[1], recalcTimestamp=False)
names, glyphs = font.getBestCmap(), font.getGlyphSet()
across, down = {0: -90, 1200: 1290}, {-450: -1000, 1900: 2400}
for code in [*range(0x2580, 0x2591), *range(0x2594, 0x25A0)]:
    drawn, pen = DecomposingRecordingPen(glyphs), TTGlyphPen(None)
    glyphs[names[code]].draw(drawn)
    for what, points in drawn.value:
        getattr(pen, what)(*[(across.get(x, x), down.get(y, y)) for x, y in points])
    glyph = font['glyf'][names[code]] = pen.glyph()
    glyph.recalcBounds(font['glyf'])
    # Or the whole glyph is drawn that much further right.
    font['hmtx'][names[code]] = (1200, glyph.xMin)
options = subset.Options(flavor='woff2', hinting=False, layout_features=[], obfuscate_names=True, name_IDs=['*'])
cut = subset.Subsetter(options)
cut.populate(unicodes=subset.parse_unicodes(MARKS))
cut.subset(font)
subset.save_font(font, sys.argv[2], options)
```
