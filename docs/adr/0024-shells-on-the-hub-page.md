---
status: accepted
---

# Shells on the Hub page

> **Amended 2026-12-03** by [ADR-0036](./0036-the-secretary-acts-through-its-accounts-api.md).
> The Secretary may read which Terminals a Leader has — each one's id, folder and what
> runs in it — and propose a card that opens or closes one, which runs only once the
> Operator confirms it. It still never attaches to a Terminal, types into one or reads
> what one shows, and the seam check keeps that vocabulary out of its packages.
> A command the Secretary proposes ([ADR-0038](./0038-the-secretary-runs-commands-and-hands-on-files.md))
> is no Terminal: the Leader's gateway runs it once, with no terminal, and nothing a
> Terminal shows is read.

> **Amended 2027-01-01** by [ADR-0058](./0058-a-terminal-fits-a-phone.md): what a finger and
> a phone's keyboard do in a Terminal, and its layout there. Not every line that leaves the top
> of the screen lands in the page's scrollback: tmux leaves out what scrolls past within one
> drawing. Whoever scrolls back is sent the Terminal's history again.

The Operator wants a terminal on each Node from the Hub page, to run commands in,
that stays once opened until they close it. ADR-0023 left a full Web terminal out.

A **Shell** is an interactive login shell, not a Session: it has no agent, no
Turns and no history, and nothing typed into it or printed by it is recorded. It
is a tmux session `shell-<id>` on ADR-0023's supervised terminal host, beside
Claude's `boss-<uuid>` sessions and never touching them or their records. It
takes no tmux prefix and no status line, holds 5000 lines of scrollback, ends
when its shell exits, and lets a viewer go rather than switching it to another
session when it ends. Living in the host's cgroup, it outlives the page, the
Hub, the gateway, the Runtime and ordinary updates; closing it, its own exit, or
a restart of the host or the machine ends it.

The gateway answers Shell commands itself, as it answers `logs.query`, and never
passes them to the Runtime: no journal sees them, and a Shell stays reachable
while the Runtime is what is broken. Each page connection is one tmux client in a
pty the gateway holds, with a private `xterm-boss` terminal type that has
neither the alternate screen nor a multi-line scroll, so every line leaving the
top of xterm.js's screen lands in its scrollback. A connecting viewer is sent the
Shell's scrollback first and is then drawn afresh by tmux.

The Hub lists, opens and closes Shells over REST and relays one viewer per
`WS /api/v1/shell` connection, authenticated in its first frame and routed by an
attach id. Nothing on the path is queued for an absent Node — a keystroke
delivered late is the late "allow" of a Shell — replayed, saved, put in Activity,
pushed or sent to IM. Signing out closes a sign-in's connections at once. Each
viewer acknowledges what it has drawn, and the gateway pauses the client of one
that falls behind, or all of them while the Hub link is full; tmux then redraws.

The page draws a Shell with xterm.js 6 in a same-origin frame document of its
own. xterm.js fills `<style>` elements by text (xtermjs/xterm.js#4445, still
open; PR #5805 closed unmerged), which the page's `style-src 'self'` blocks, so
only that document allows inline style. It renders no text from anywhere but the
terminal, and holds no words, no token and no connection: the page keeps its own
CSP, gains only `frame-src 'self'`, owns the socket, and says everything the
Operator reads.

Only the Node's owner reaches its Shells. The Admin is refused, the chat link
refuses Shell commands, and the seam check keeps them out of the Assistant's
packages (ADR-0013). Every Node offers Shells unless its config sets
`shells: false`. This widens nothing a sign-in could already do — a Task in
`bypassPermissions` or Codex's `full-access` runs whatever it is asked to — but
it is direct and unrecorded, which ARCHITECTURE.md §5 now says. The gateway also
lowers the host's tmux `escape-time` from 3.4's 500 ms to tmux 3.5's 10 ms, for
every client of the host, persistent Claude terminals included.

Rejected: drawing the Node's own screen model in the page, as Lillecarl/pyterm
chose after measuring both (#465), which keeps the strict CSP but gives up
xterm.js's input methods, mouse and selection; tmux control mode, where a new
viewer joins a raw stream mid-state and its terminal modes must be rebuilt; a pty
in the gateway or the Runtime, which every restart and update would end; a second
tmux server, which would need supervision the host already has; relaxing the
page's own CSP; and installing the host from the updater, which runs the steps of
the build it replaces and so would reach each Node one update late. The measured
tmux and xterm.js behaviour is in [node-shells](../research/node-shells.md).

Shells need Linux and tmux 3.4 or newer. The gateway makes sure of the host:
when the installed `boss-leader` service starts on a Hub-bound Node with Shells on and
the host does not answer, it installs a missing `boss-terminal` unit for its own
config, or starts an enabled one that has stopped, through the user manager so
the host keeps its own cgroup (ADR-0023). It never restarts a running host,
leaves a unit the Operator disabled or masked as it is, and without tmux 3.4
installs nothing. The restarted gateway is the first new code an update runs, so
the update that brings this build brings the host, and an enrolment gets it the
same way. On a Node running as root its Shells are root shells; `shells: false`
keeps a Node out. Two viewers of different sizes share one window, sized by
whichever typed last. A Hub served over plain HTTP carries keystrokes in clear on
its network.
