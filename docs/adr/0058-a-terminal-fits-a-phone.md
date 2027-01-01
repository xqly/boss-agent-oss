---
status: accepted
---

# A Terminal fits a phone

On 2027-01-01 the Boss wrote: 「当前的在 app 的终端，特别难用，有办法优化吗？显示的内容都不太合理。」

The app shows HQ's own page, so this is the page's Terminal ([ADR-0024](./0024-shells-on-the-hub-page.md)) on any phone. It was the computer's, made narrower. Measured on a page of 360×736 CSS pixels, with real tmux:

- **It held 40 columns and 37 rows,** 17 rows with the keyboard up. A frame, margins and two rows of keys took the rest. A scrollbar lay over the last column, and the lowest row was cut.
- **A new one printed its prompt twice.** It was opened at 120 columns and made narrower once it showed.
- **A finger did nothing.** xterm.js scrolls by a wheel and selects by a mouse, so what had left the screen could not be read, and nothing could be copied.
- **A keyboard's word went in only when it was finished.** Until the space after it, Tab had nothing to complete and Ctrl no letter to go with, and `q` did not leave `less`.
- **Text slid off its columns** by 6px after a Chinese comma.
- **Boxes came apart.** Android's monospace has no lines, blocks or marks. Those of other fonts are wider than a cell, so that a table's lines did not meet and a progress bar was a hatch. `⏵` was an empty square, and `⏸` an orange emoji.
- **Whether it was connected** was behind ⋮, and the way back to an open Terminal behind the menu and a folded Leader. In a list of them Codex was called `node`, and so was Claude Code when Boss Agent's wrapper had started it.

A fault that was on a computer too: of what a program prints fast, most never reached the page's history. Of `seq 1 300`, some 200 lines were missing.

## Decisions

### On a phone (760px or narrower)

- **The Terminal has the screen from edge to edge,** with text of 11px: 52 columns and 49 rows. A new one opens at that size.
- **Its name stands in the bar over its state and its Leader,** as a conversation's does. ⋮ has the text's size, Wrap lines and Close terminal.
- **Lines that do not wrap** are for tables and logs: the Terminal has at least 120 columns, and a finger moves along them.
- **A Leader's page lists its Terminals** before its interns, and the menu lists them under a Leader that is folded too.

### On a touch screen, at any width

- **A drag scrolls,** and runs on when it is thrown. A program that follows the mouse gets a wheel, and a pager such as `less` its arrow keys: neither has left anything in the history. A button leads back to the newest line.
- **A long press chooses a word,** the finger that stays down chooses on, and two handles move the ends. Copy, Select all and Cancel take the place of the row of keys meanwhile.
- **A tap opens the keyboard.** On a web address it chooses the address, whole though it wraps or a program broke it into lines, and offers to open it: an agent's sign-in is the usual one.
- **Two fingers size the text.**
- **One row of keys** has what a phone's keyboard has not, the ones pressed most first: Esc, Tab, Ctrl, Ctrl+C, Paste, ↑, ↓, Enter, then the rest. It scrolls sideways. A press on it leaves the keyboard as it is, up or away.
- **Lines, blocks and marks come from a font of HQ's own,** each as wide as its cell. Letters stay the phone's.

### What is typed

- **It goes in as the keyboard writes it.** What the keyboard changes in a word is erased and typed again, as with Backspace. A Chinese keyboard writes a word once it is chosen, and keeps the letters until then.
- **A command can follow another at once.** Gboard's Pinyin drops the letters it holds when its cursor moves, even by its own Enter: in any field, three out of four words typed right after one lost their first letters. Here Enter does not move it.
- **Nothing runs but by Enter.** Several lines at once, from a keyboard's own clipboard, are pasted.
- **Paste reads the phone's clipboard.** A WebView never lets a page do that, so the app does. Where neither may, a box takes the paste.

### The history is whole

- **Whoever scrolls back gets what the Leader has.** tmux draws a screen at a time, and leaves out what scrolled past in between. Once a screenful has passed, the first scroll back fetches the history again. The place is kept, and so is what a finger has chosen. Select all waits for the missing lines, and Copy for Select all.
- **A reconnect draws nothing twice.** What a new connection sends first is gathered, and takes the place of what is shown in one step.

## How it holds

- **`packages/hub/web/shell-touch.js`** is the finger, **`shell-typing.js`** the keyboard, both inside the Terminal's frame. `shell-bridge.js` keeps the frame's side of the connection, and `shells.js` the page's.
- **The protocol does not change,** so an older Leader's Terminals gain all of this but their names. A Leader says what runs in each, and from its next update it calls a script by the script's own name: `codex`, `claude`.
- **The history is fetched over a second connection,** which takes over from the first once it is attached. What is typed meanwhile goes over the first.
- **The app answers `{"t":"clipboard"}`** with the clipboard's words, and only to HQ's own page in its top frame. It says so as it names its release, `"clipboard": true`; for an app from before, the page has the box.
- **An address is opened only if it is `http` or `https`,** whatever a program printed.
- **The fit is the bridge's own.** `@xterm/addon-fit` keeps room for a scrollbar that a finger has no use for, and is gone.
- **Letters are measured on the page.** xterm.js would measure them on a canvas, which the phone's own setting for larger text does not reach.
- **The font is JuliaMono, cut down to the marks:** 48 KB, which only a touch screen asks for, and keeps. The policy of the Terminal's frame allows a font from HQ, and the page's allows none.

What tmux, xterm.js and a phone's browser do here is in [node-shells](../research/node-shells.md).

## Consequences

- **HQ serves three new files,** so this ships with HQ's update. Paste in the app needs a new release of it; until then it opens the box.
- **A phone and a computer on the same Terminal still share one size,** the one that typed last.
- **Scrolling back costs a fetch** of up to 5,000 lines, once for each time there is something new to fetch.
- **The size of the text and Wrap lines are kept by the browser,** for all its Terminals. A computer has neither control.

## Considered

- **Fixing tmux's drawing on the Leader.** Reading a program's output beside tmux would give every line once, but as tmux control mode does: a viewer that joins has to have its screen and modes rebuilt (ADR-0024). Every Leader would have to be updated, too.
- **A wide Terminal scaled down to the phone,** as some phone clients do. 120 columns on 360px are letters 3px wide.
- **A line to write in, sent when it is done,** as in a conversation. Simple for a keyboard, and useless for Tab, Ctrl, `less` and an agent's questions.
- **The browser's own text selection.** It selects what is on the screen only, and xterm.js draws its rows anew under it.
- **xterm.js's WebGL renderer,** which draws lines and blocks itself. It does not draw marks such as `⏵`, a browser may take its canvas away while the app is out of sight, and the phone's larger text does not reach one.
