---
status: accepted
---

# The Boss sees what the connection is doing

On 2026-12-27 the Boss wrote: 「当前的app里面，我退出后重新进入，或者刚进入没连接上，网页一片空白，我不知道状态是啥样的，你能给我优化一下体验吗？」 The same day they brought the app back to a conversation that stood as they had left it, with nothing to say that it was old.

Four things made it so:

- **The page was white until HQ had answered.** Its files, the sign-in and the lists came one after another, and the files were neither compressed nor kept: 1.3 MB on every opening. Without an answer it stayed white. The app had words for a failure only, and tried again only when told to.
- **It asked for a password when HQ was out of reach.** A sign-in that could not be checked was taken for one that had ended.
- **A connection dies without a word.** The phone's sleep, or another network, takes it away with neither end told, and the page went on calling it live. A browser answers HQ's own pings without telling the page.
- **After a reconnect only the list was read again.** The conversation on screen waited for its next frame.

## Decisions

The Boss answered Q1–Q7 on 2026-12-27 and took every recommendation. They hold in the app and in a browser, on a phone and on a computer.

### Opening

- **A screen of its own says what is happening** before anything else shows: the mark, one line, and HQ's address. It never shows what the page held last time.
- **The line names the state:** connecting; slow, after 5 seconds; no network; HQ out of reach, and why; HQ not running, which is also what an update looks like; updating to the new version.
- **Retry now and Change HQ address** come with slow and with a failure, and stay from then on.
- **It tries again by itself,** 3 seconds after a failure, and at once when the network or the Boss is back. A try has 10 seconds. While nobody looks there is none.
- **The sign-in form shows only without a sign-in,** or when HQ says that it has ended.
- **The page opens with what has come.** A list or a conversation that is still being read says so, and one slow Leader holds up nobody else's interns.

### Coming back, and in use

- **What is on screen stays.** A line at the top says that the page is reconnecting, and how old what it shows is. It comes once the connection has been gone for 2 seconds, on every page, and goes when the page has caught up.
- **The connection is asked, not trusted:** when the Boss comes back, when the network changes, and every 25 seconds while the page is in view.
- **Everything on screen catches up in place:** the conversation, its side chats, the list, Activity, Todos and the Secretary. A conversation at its newest message follows to the newest. In one read further up, the lines on screen do not move, not even as the line at the top comes and goes.
- **A tapped notification leads to its conversation's newest message,** also when that conversation is open already, or something lies over it.
- **HQ's new page takes over on return,** as before ([ADR-0047](./0047-an-open-page-follows-the-files-hq-serves.md)), and says so meanwhile.
- **A page the phone took away while nobody looked** comes back at the same conversation and the same lines, with the words that were not sent yet.

## How it holds

- **`packages/hub/web/boot.js` is the page's screen.** It imports nothing, and HQ writes its words into the page in every language, so it speaks when `app.js`, a module or a catalog does not come. It then loads the page again once HQ answers.
- **The app has the same screen for the time before the page:** `Arrival.kt` and `activity_main.xml`, with the page's sizes, places and colours, so that nothing moves as one takes over from the other. A change to one changes both.
- **The page tells the app that it is there,** `{"t":"boot"}`, before anything else, and the app takes its screen away when the page's first picture is ready. The app says the same back, and the page then offers Change HQ address, `{"t":"address"}`.
- **HQ compresses what it answers, and the browser keeps the page's files.** The document names them `/v/<version>/<name>`. A version's files never change, so they are kept for good; the document never is. An older page asking for a file gets the current one, not to be kept, and learns that it is old.
- **HQ answers `ping` on the stream.** On return the page asks over the connection it has and opens another beside it. The first to speak is kept, so a connection that was fine loses nothing.
- **A read has two ways to HQ.** A dead connection holds up every request that a browser sends over it, for as long as a minute. A read kept waiting has HQ's health asked over that connection and another one. It is asked again if the first one is dead, or if HQ must have answered it long ago; a Leader that is only slow is not asked twice. What changes something is sent once, and never again by itself.
- **HQ marks its answers,** `X-Boss-HQ: 1`. The other connection carries no cookies, and a proxy that wants one turns it away: that is not HQ's word, and ends no sign-in. Nor is what a proxy says while there is no HQ behind it.
- **The line at the top goes once what is on screen has been read again,** not once the connection is back. A read that HQ gave no answer to is made again until there is one, and the line comes up should that take more than a moment.
- **A conversation shows the lines of every answer,** not only of the last one asked for. While work went on over a slow network there was always a later one on its way, and the conversation stood still.

Measured with a real HQ and 30 interns at 360×736, the median of three:

| | Before | Now, the first time | Now, from then on |
|---|---|---|---|
| 4G (150 ms, 8 Mbit/s): first words | 3.0 s | 0.2 s | 0.3 s |
| 4G: the list | 3.5 s | 1.5 s | 0.6 s |
| Weak (300 ms, 2 Mbit/s): first words | 7.9 s | 0.4 s | 0.4 s |
| Weak: the list | 8.3 s | 3.2 s | 0.9 s |
| Fetched | 1.3 MB | 377 KB | 17 KB |

## Consequences

- **HQ serves a new file and new addresses,** so this ships with HQ's update. Between a checkout's fast-forward and HQ's restart the page works without its screen, does not ask for a pong, and has one way to read.
- **The app's own screen needs a new release of the app.** One from before is white until the page comes, then shows the page's. A new one takes an older HQ's page for there once it has loaded.
- **In the app, open conversations, unsent words and reading places are kept in the page's lasting storage:** what belongs to a tab goes when the phone takes the page away. Signing out removes them.
- **A page in view sends a few bytes every 25 seconds.**
- **Compressing says nothing to somebody who measures lengths:** the sign-in travels in a header that only HQ's page writes, so no other site can have a signed-in browser ask for anything.

## Considered

- **Last time's list, dimmed, until HQ answers.** Something sooner, but a request that was answered long ago would look like one that waits.
- **A service worker** that keeps the page. One more copy that can grow old, where versioned addresses give the same speed with nothing to go wrong.
- **Loading the page again on every return.** Always fresh, and it would take away the place, a reply half read and 0.6 seconds each time.
- **Shorter waits before saying anything.** A phone loses its connection for a moment many times a day, and a line that flickers says less than none.
