import type xterm from '@xterm/headless';

/** The rows of the screen as they stand, as text. */
export function screenLines(terminal: xterm.Terminal): string[] {
  const buffer = terminal.buffer.active;
  return Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '');
}

const RULE = /^\s*─{8,}\s*$/;

/**
 * What the screen is asking, for the log: the first words under its last rule, where Claude
 * Code draws a question. Never what stands above that rule, which may be the conversation.
 */
export function screenHeading(lines: readonly string[]): string | null {
  let rule = -1;
  lines.forEach((line, row) => { if (RULE.test(line)) rule = row; });
  if (rule < 0) return null;
  return lines.slice(rule + 1).find((line) => /\p{L}/u.test(line))?.trim().slice(0, 120) ?? null;
}

/**
 * What Claude Code's message box holds: the lines between the screen's last two
 * rules, the first led by the `❯` prompt. Null when no such box is on screen, as
 * while a menu or dialog stands in its place.
 */
export function messageBoxText(lines: readonly string[]): string | null {
  let bottom = -1;
  let top = -1;
  for (let row = lines.length - 1; row >= 0; row--) {
    if (!RULE.test(lines[row]!)) continue;
    if (bottom < 0) bottom = row;
    else { top = row; break; }
  }
  if (top < 0 || bottom - top < 2) return null;
  const box = lines.slice(top + 1, bottom);
  const first = /^\s*[❯>]\s?(.*)$/.exec(box[0]!);
  if (!first) return null;
  return [first[1]!, ...box.slice(1)].map((line) => line.trim()).join(' ').trim();
}

/** Claude's mark for a picture it took from a pasted path, in its box and in what its hooks report. */
const PICTURE_MARK = /\[Image #\d+\] ?/g;
/**
 * A line Claude takes as pictures when it is pasted: nothing but paths ending as a PNG,
 * JPEG, GIF or WebP. It reads each file it finds and stands its mark in the line's place.
 */
const PICTURE_LINE = /^\s*["']?(?:\/|~\/)[^\n]*\.(?:png|jpe?g|gif|webp)["']?\s*$/i;

/** How many pictures the box shows Claude has taken. */
export function pictureMarks(box: string): number {
  return box.match(PICTURE_MARK)?.length ?? 0;
}

/**
 * A message's words, without the pictures in it: neither Claude's marks for the ones it
 * took nor the path lines it was pasted as. Claude leaves a path whose file it could not
 * read as it was, so both forms of a message come out the same.
 */
export function messageWords(text: string): string {
  return text.replace(PICTURE_MARK, '').split('\n').filter((line) => !PICTURE_LINE.test(line)).join('\n').trim();
}

/** Claude may wrap a whole paste in matching tags before reporting it to the hook. */
const PASTED_CONTENT = /^<pasted_content id="([0-9a-f]+)">\r?\n(.*)\r?\n<\/pasted_content id="\1">$/s;

/**
 * Whether Claude's hook reports this message. Claude cleans a paste before its hook
 * sees it: it drops invisible characters, such as the zero-width space Slack copies after
 * formatting, turns tabs and line ends into its own, and composes accents. Both forms of
 * a message read the same by what can be seen of their words.
 */
export function sameMessage(reported: string, message: string): boolean {
  const words = messageWords(reported);
  const expected = visibleText(messageWords(message));
  if (visibleText(words) === expected) return true;
  // Only unwrap the hook's report: the submitted text may itself contain literal tags.
  const paste = PASTED_CONTENT.exec(words);
  return paste !== null && visibleText(paste[2]!) === expected;
}

/** Spacing, controls and characters nobody sees, which Claude may drop or change. */
const UNSEEN = /[\s\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** A text without its spacing and invisible characters, its accents composed (NFC). */
function visibleText(text: string): string {
  return text.replace(UNSEEN, '').normalize('NFC');
}

/** Whether the box still holds this message: its last characters, or Claude's placeholder for a long paste. */
export function boxHoldsMessage(box: string, message: string): boolean {
  if (/\[Pasted text #\d+/.test(box)) return true;
  const held = visibleText(box);
  const sent = visibleText(messageWords(message));
  if (!held) return false;
  // A message of pictures alone stands in the box as Claude's marks for them.
  if (!sent) return pictureMarks(box) > 0;
  return held.includes(sent.slice(-24));
}

/**
 * Whether the box shows a message just pasted into it, so its Enter can go. A message of
 * pictures alone shows as their marks, or as the paths of the ones Claude could not read:
 * anything in the box. A paste the box does not show went to whatever holds the keys.
 */
export function boxShows(box: string, message: string): boolean {
  return boxHoldsMessage(box, message) || (!messageWords(message) && box.trim() !== '');
}
