# Shells: what tmux and xterm.js actually do

For [ADR-0024](../adr/0024-shells-on-the-hub-page.md), 2026-11-20. The tmux side was
measured with tmux 3.4 on Ubuntu 24.04 (arm64), against a private server configured as
`boss terminal start` configures the terminal host, and is pinned by
`packages/cli/src/shell-host.test.ts`. The xterm.js side was read from the
`@xterm/xterm` 6.0.0 build and its upstream issues; no browser was available to watch
it, so the Shell view's manual checks are what confirm it. Re-check both on an
upgrade.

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
- **Fitting.** `FitAddon.proposeDimensions()` returns 2×1 for a container of no size, so
  a hidden terminal must not be fitted.
- **Packaging.** `lib/xterm.mjs` and `@xterm/addon-fit`'s `lib/addon-fit.mjs` are ES
  modules with no imports of their own, served as they are. There is no exports map.
