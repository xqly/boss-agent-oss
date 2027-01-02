---
status: accepted
---

# Interns are found by what was said

On 2027-01-02 the Boss wrote: 「我希望可以在实习生中添加搜索功能，重点是在 APP 中」, to be able to search the interns, above all in the app.

Until then an intern was found by scrolling:

- **A phone shows seven or so at a time,** by their Titles and a line or two of each. What was said in them was found only by opening one after another.
- **The archive was out of reach.** The list asks each Leader for a hundred finished interns, and a Leader soon has more.
- **The app has no way to find a word** in an open conversation, which a browser has.

## Decisions

Two are the Boss's own, against what was recommended. They took the rest as recommended.

### Where it looks

- **Where the Boss is says among whom.** 「在哪个页面，对应着哪个范围」: on All Leaders it looks among all interns; on a Leader, a Project or a Repository among those; in an open conversation, in that one. A line over the results names a narrower place, with *Search all Leaders* beside it, for the same words.
- **Show says which of them.** 「如果只选择了未归档，那就只在未归档搜索」. It stands beside the field and can be changed there, for that search alone; the list keeps its own.
- **Found nothing, it offers All tasks,** since what is sought has often been archived. There it looks through every archived intern, past the hundred the list has.

### What it finds

- **Titles, Project names, and what the Boss and the interns said.** Tool calls, commands, changed files and side chats are left out.
- **Every word has to be there,** in any order and any case, in the Title, the Project or the conversation. It guesses at no spelling and no meaning.
- **Those whose Title and Project have every word come first,** then those whose conversation does, each group the most recently active first. An intern is one row, with the sentence that was found, the words marked in it, and in how many places there are any.
- **One found by its conversation opens at that sentence,** with a bar to go to the other places. This is the one exception to opening at the newest ([ADR-0041](./0041-every-conversation-opens-at-its-newest.md)). One found by its name opens as always.
- **Back returns to the results,** with the words, Show and the place as they were.

### How it is used

- **On a phone,** a magnifier in the bar of the Interns list opens a page of its own with the keyboard up, and *Find* on a conversation's ⋯ page looks in that one.
- **On a wide screen,** a field stands over the Interns table, which then lists what was found. A conversation keeps the browser's own Ctrl+F; the bar shows there only for one opened from the results.
- **Results come while the Boss types,** once it rests for a moment, and never for what an input method is still composing.
- **An empty field offers the last five searches.** The browser keeps them, for each account, until it signs out.
- **The Secretary searches too** (`search_tasks`). It has no Show to go by, so it looks in the archive as well unless it is asked not to.

## How it holds

- **Each Leader looks through its own conversations.** They are kept nowhere else, and HQ still keeps none. `search.query` is answered with `search.result` by a Leader that announces `session.search`, and `GET /api/v1/nodes/:node/search` asks one.
- **Without an index** (`packages/daemon/src/search.ts`). SQLite says which interns may have the words in a message, and only those are read. On a log of 60 MB with 300 interns that took up to 65 ms among the unarchived, and 0.3 to 1.2 s among all, by how busy the machine was. It works 8 ms at a time, so that no agent's hook waits for it.
- **One rule says what is found** (`packages/protocol/src/search.ts`): the Leader searches by it, and the page, which loads the same file as `/finder.js`, marks by it. The Leader looks through the words as the page shows them, without Markdown's marks, so a place it counts is there once the conversation is open.
- **The page asks the Leaders side by side** (`search.js`) and shows what has come after a second. A slower one adds its own when it answers, an answer to words no longer looked for is dropped, and a Leader that is offline, too old or silent is named under the results. Nothing is called *not found* before every Leader that is there has answered.
- **A search belongs to its step in the browser's history,** which is how Back has it again. Opening another list ends it. A phone's page of results is a list to Back ([ADR-0053](./0053-a-phone-has-a-layout-of-its-own.md)), at `#search`.
- **The browser paints the marks in a conversation** (`find.js`, `CSS.highlights`). Nothing on the page changes for them, so a selection and a reply being written stay as they are. They are grey: a hue is a state's.

## Consequences

- **HQ and the Leaders have to be updated.** One that is not yet is named as not searched. The app needs no new release.
- **The interns of a Leader that is offline are not found,** by their Titles neither.
- **A terminal intern is found by as much as its conversation shows,** which may not be all that was said in the terminal.
- **The sentences the Secretary finds go to DeepSeek,** as the conversations it reads already do.

## Considered

- **Searching everything from everywhere, whatever Show says.** It was recommended, so that nothing is missed. The Boss wants it to look where they are looking; widening is one press.
- **An index in SQLite (FTS5).** Its word tokenizer takes a run of Chinese for one word, and its trigram one finds nothing shorter than three characters, where most Chinese words have two. It would double the log and need a migration, to save a second at worst.
- **A copy of every conversation on HQ,** which would find those of an offline Leader too. What was said stays on the machine it was said on.
- **The field at the foot of a phone's screen,** in reach of the thumb. The bar of pages stands there, and the keyboard would push the field about.
- **Tool calls as well.** They are most of a log, and a word that is in a file's name somewhere would bury what was said.
- **Forgiving typing errors, or finding Chinese by its pinyin.** More is found and less of it is right.

Orca searches its conversations from an index, and lists the closest Titles before what was said as well; on its phone the field is at the foot ([references](../references.md)).
