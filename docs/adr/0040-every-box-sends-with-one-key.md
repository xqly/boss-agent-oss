---
status: accepted
---

# Every box sends with one key, which the Boss chooses in Settings

On 2026-12-08 the Boss wrote: 「当前整体的发送逻辑不统一，在秘书和工作区的发送按 enter 是换行，在聊天页是直接 enter，我希望你能对整个项目这种文本发送逻辑进行统一。」

A task's box and a side chat sent on Enter, as decided on 2026-11-02. The Secretary's window,
added on 2026-11-29, sent on Ctrl/⌘+Enter. The new conversation's prompt sent only from its
button. Each box had also grown its own way of clearing, keeping a draft, taking a refusal,
growing and taking files. Three of them lost words, or put them in the wrong box, when a send
failed.

## Decisions

The Boss's answers, 2026-12-08:

- **One send key for every message box, chosen in Settings.** Enter is the default, with
  Shift+Enter starting a line. The other choice is Ctrl+Enter, shown as ⌘+Enter on a Mac;
  then Enter and Shift+Enter both start a line. Ctrl/⌘+Enter sends with either choice.
- **The message boxes** are a task's box, a side chat's, the Secretary's (the User's and the
  Admin's) and the new conversation's prompt. Enter there creates the conversation when the
  prompt has words; an empty prompt still needs Create.
- **A touch keyboard always starts a line with Enter.** A touch keyboard is one with no hover
  and a coarse pointer, as on a phone or in the Android app. The Send button sends, and
  Settings does not show the send key.
- **An input method's Enter never sends**, and never acts in a one-line field. That covers
  `isComposing`, and key code 229, which Safari's confirming keydown carries after
  `compositionend`.
- **Enter in an open skill list** picks the highlighted skill. It does nothing while the list
  loads or matches nothing: Claude refuses a `/word` sent without its skill.
- **Boxes where words are edited, then saved**, keep Enter as a new line and save with their
  button: Todo notes, Project knowledge, and a Secretary card's step prompts and notes.
  One-line fields keep Enter as their own action, or the browser's. Terminals and chat apps are
  outside all this.
- **Settings is a new view under Management**, with Language, Sound and Send key. The Admin's
  page has its own, with Language and Send key. The account menu keeps the version, the account
  and Sign out. All three choices stay in the browser (`localStorage`), as language and sound
  already did.
- **Sending works alike in every box:**
  - The words leave the box at once and show as being sent.
  - A refused message goes back to the box it came from, ahead of anything written since. That
    holds even after the Boss has left its task: the words wait in that task's box, and the
    reason shows when it opens again.
  - Each box sends one message at a time.
  - Unsent words survive switching views and reloading the tab (`sessionStorage`), and go at
    sign-out.
  - A box grows with its words to about a quarter of the window.
  - After a send the conversation scrolls to its end.
  - A mouse click on Send leaves the cursor in the box; a tap lets a phone's keyboard close over
    the reply.
  - The Secretary takes dropped files, and its Send waits for uploads.
- **Fixed along the way:**
  - A side chat forked twice on a second Enter.
  - A side chat put a refused question in another side chat's box, or lost it with the panel
    closed.
  - A question asked from New came back as New's draft.
  - A message over HQ's 64 KB limit showed raw English.
  - The Secretary's box silently cut a paste at 16,000 characters.
  - The Admin's empty Secretary box raised the browser's own bubble.
  - Enter in a Model ID field sent the task's message, or created a conversation.
- **Kept as they were:**
  - A task box's Send turns into Stop.
  - The Secretary trims spaces; interns get their words as typed.
  - The skill list stays in a task's box and the new prompt only.
  - A message sent while an intern or the Secretary is busy queues.
  - A new task's box does not take the cursor.

## How it holds

`packages/hub/web/boxes.js` holds the rule:

- It is the only page script that reads Enter, a key code or `isComposing`.
- One listener wires every textarea marked `data-enter="send"`. The send key does what the
  form's Send button does, and nothing while that button is disabled.
- A box where Enter starts a line is marked `data-enter="newline"`.

`scripts/eslint-page.mjs` adds two lint rules:

- `boss/box-keys` fails any other page script that reads keys this way.
- `boss/box-kind` fails a textarea marked neither way, in `index.html` or built with `el()`.

A new box cannot pick a rule of its own, as the Secretary's did.

## Consequences

- `boxes.js` is a new file on HQ's list of page files (`packages/hub/src/static.ts`). The
  page therefore needs HQ restarted, by Update HQ, not only its checkout moved forward.
- Help says the rule once (`web.help.continue.keys`). No box shows a hint.
