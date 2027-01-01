---
status: accepted
---

# A file opens over its page, and Markdown reads formatted

Amended by [ADR-0057](./0057-a-phone-shows-its-tables-as-rows.md) (2026-12-31): on a phone,
one row stands over a file, with Back, its name and Reading | Source, and a menu has the rest
of its controls.

On 2026-12-17 the Boss wrote: 「当前的在线读文件的能力，如果是遇到 txt 或者 md 的文件，可以让他以 markdown 的形式展示吗？」
During the same conversation they added: 「我每次从会话中，点进去一个文件，进行预览。回退之后就变成了其他页面，其实我更希望可以回到原来的会话，或者有什么更好的交互方式」

HQ's file viewer showed every text file as source. A `.md` file got line numbers and Prism's Markdown colours, but no formatting.

The viewer was one of the page's views, so opening a file hid the page underneath. Its Back button always led to the Interns list (`showOverview()`). The browser's Back did reach the task again, but the task's conversation was loaded afresh and its side chats were closed.

## Decisions

The Boss answered Q1–Q22 on 2026-12-17 and took every recommendation.

### Markdown in the viewer

- **Only HQ's page**, the Android app with it. These are not part of this change:
  - an IM's `/preview` excerpt;
  - a README under a folder's listing;
  - editing.
- **Which files:** the page decides by the file's name, so every Leader is covered without an update.
  - `.md` and `.markdown` open in **Reading**.
  - `.txt` opens in **Source** but can switch. In Reading it keeps every newline, as a reply does.
  - `.mdx` stays source.
- **Reading | Source:** a two-part switch next to Download and Copy.
  - Each file opens in its default view, and Refresh keeps the current one.
  - A reference that names a line (`plan.md:42`) opens Source at that line.
  - Copy takes the text in both views.
- **The reply renderer, with a document's rules.** `markdown.js` draws both. Replies are unchanged.
  - A single newline continues the paragraph, as GitHub shows a file. Between two Chinese or Japanese characters it joins with no space.
  - Front matter is a code block at the top, at most about eight lines high, scrolling inside.
  - HTML stays visible as text, so placeholders such as `<Leader>` survive. `<!-- -->` comments are left out.
  - Pictures are buttons, as in a reply: a local one opens in the viewer and a remote one in a new tab. Nothing loads inside the document.
  - Code blocks are not coloured. Mermaid and maths show as code. There is no table of contents.
- **Links:**
  - A relative link resolves from the file's own folder and opens in the viewer.
  - `#heading` scrolls within the file and adds no step to history. Heading ids follow GitHub: lower case, punctuation dropped, spaces as hyphens, repeats numbered.
  - `x.md#heading` opens `x.md` at that heading, and so does such a link in a reply, which before tried a file named `x.md#heading`.
  - http, https and mailto links open in a new tab.
- **Size:** a document drawn with more than 50,000 elements opens in Source instead, with "Too large to format. Showing the source." Past 1 MiB a file still shows only its first 1 MiB.

### A file over its page

- **Opening a file lays it over the page it was opened from**, which stays as it was. That keeps:
  - the conversation's place;
  - the unsent words;
  - an open side chat;
  - replies that arrive meanwhile;
  - the selected tab.
- **This holds for every entry point:** a reference in a reply, an attachment, a task's or Project's Browse files, and the Secretary.
- **Wide screens:** the file covers the work column. Activity and Properties stay beside it.
- **Phones:** it covers the screen, side chats included.
- **Back (‹), Escape, or the page's step in the breadcrumb** returns to that page in one step, however many files and folders were opened since. The breadcrumb reads the page's trail, then the file's name. The browser's and the phone's Back step through the files one at a time, then return to the page.
- **An address opened directly** has the Interns list underneath. A file reached by opening a file's address, as after a reload, also closes onto that list.
- **Going anywhere else** closes the file. Opening the task already underneath only closes the file.

### What the survey showed

Before deciding the `.txt` default, pictures and HTML, we surveyed one Leader. The files counted were those named in about 9,000 agent replies that still exist, and those in its Project folders: almost all `.md`, about ten `.txt`.

- **No `.txt` was Markdown.** Formatting would have damaged three: `#` comments became headings and an indent was lost.
- **Pictures appeared only in upstream READMEs.**
- **The "HTML" found was mostly placeholders** such as `<Leader>` and `<commit>`, which a renderer that passes HTML through would drop. SETUP.md holds six comments.
- **Ten files link to a heading in another file**, twelve times each in README and `docs/references.md`.
- **Nine ADRs have a one-line front matter**, and DESIGN.md has 208 lines of it.
- **The largest `.md` is SETUP.md**, 214 KiB. It lexes in about 30 ms here.

## How it holds

- **`packages/hub/web/markdown.js`:**
  - Its `document(source, { node, folder, breaks, budget })` method returns an element marked `data-document`, or `null` past the budget.
  - Headings carry `data-anchor`, never `id`, so a document's heading cannot take one of the page's own ids.
  - `scrollToAnchor(root, fragment)` finds a heading by its anchor.
- **`packages/hub/web/files.js`:**
  - It chooses the view.
  - It pushes each file's address through the page.
  - It reports its file's name for the breadcrumb.
- **`app.js`:**
  - `files` is no longer one of `VIEWS`.
  - `openFiles` and `closeFiles` show the layer.
  - `showView` closes it on any other page.
  - Each file's history entry carries `bossFile: { depth, origin }`. With that, `leaveFiles` can go back `depth` steps to the page, or to the list when there is none.
- **CSS:**
  - `#files` takes the page grid's work area, or the whole grid on a phone.
  - The page under it is hidden with `visibility`, so its layout and scroll positions stand.

The phone layer covers the grid rather than the viewport. A chip's visually hidden label in the composer had widened the whole page to about 608px on a phone. That stretched anything pinned to the viewport's edges. `.composer-options` is now positioned, so the label scrolls inside it.

## Consequences

- **What is shown follows the file's name**, not the Leader's `language`. An older Leader that marks only `.md` still has `.markdown` formatted.
- **The page's HTML stays shut to a file.** Nothing a file holds reaches an HTML parser, and no picture is fetched for it.
- **The page underneath keeps running while a file is open**, so its replies and requests arrive as before, out of sight.
- **Only HQ's page changes.** It goes live when HQ serves the new files; no Leader needs an update.

## Considered

- **Only fixing Back so that it reopened the task.** This is smaller, but the conversation would have loaded again and its side chats closed.
- **A file beside the conversation on wide screens**, as side chats are. This was not chosen, because both columns narrow and code and tables scroll sideways.
- **`.txt` in Reading by default**, as first asked. The survey found no Markdown `.txt` and three it would damage. Reading stays one press away.
- **Pictures inline.** They would be fetched one by one from the Leader, and the survey found almost none.
- **HTML passed through a small allowlist.** That would need an HTML parser on what an agent wrote, and placeholders would vanish.
