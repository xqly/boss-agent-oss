/**
 * What a touch keyboard writes, sent to the Shell as it is written (ADR-0058).
 *
 * Such a keyboard composes each word in the field and may change it until the word is done.
 * xterm.js sends a word only then, so until a space nothing of it was in the Shell: Tab had
 * nothing to complete, Ctrl found no letter to go with, and `q` did not leave `less`.
 *
 * Here the field's last line is the Shell's. Whenever it changes, what went from its end is
 * erased in the Shell, and what came is typed. xterm.js still has every key that writes
 * nothing, such as an arrow or Ctrl+C on a keyboard that is plugged in; the Shell's line is
 * then its own again, and the field starts over.
 *
 * A keyboard may hold letters that it has not written yet. Where anyone else changes the field
 * it drops them, and a command typed right after another lost its first ones. So Enter is kept
 * from xterm.js, which empties the field: the line that ran stays in it, and the next one follows.
 */
import { composing, enterPressed } from './boxes.js';

/**
 * What the field holds when nothing is written in it. A keyboard erases nothing from an empty
 * field, so this stands for all that is in the Shell already. A line's end, because a keyboard
 * reads no word in it and starts the next line afresh.
 */
const START = '\n';
/** Characters of the lines that ran that the field may hold. */
const LONGEST = 4_000;
/** Erases one character, as a terminal's Backspace does. */
const ERASE = '\x7f';

/**
 * What the Shell is told when `before` becomes `after`: characters erased from the end of its line, then those typed.
 * `ran` is what the field holds before that line.
 */
export function change(before, after, ran = '') {
  const from = [...before];
  const to = [...after];
  const open = [...ran].length;
  let same = 0;
  while (same < from.length && same < to.length && from[same] === to[same]) same++;
  if (same >= open) return { erased: from.length - same, typed: to.slice(same).join('') };
  // The keyboard's cursor was before the line. What it does there is meant for the line, and all that is before counts as one character.
  let rest = 0;
  while (rest < Math.min(from.length, to.length) - same && from.at(-1 - rest) === to.at(-1 - rest)) rest++;
  const end = from.length - rest;
  return { erased: end > same ? 1 + Math.max(0, end - open) : 0, typed: to.slice(same, to.length - rest).join('') };
}

/**
 * `field` is xterm.js's own, inside `root`. `send` types into the Shell and says whether Ctrl
 * took the letter; `paste` puts several lines in without running them.
 */
export function createTyping({ root, field, send, paste }) {
  /** What the field held when the Shell was last told, and what of it is before the Shell's line. */
  let known = START;
  let ran = START;
  /** Whether the keyboard holds letters until it writes them as a word, as a Chinese one does. */
  let holds = false;

  function toEnd() {
    const { length } = field.value;
    if (field.selectionStart !== length || field.selectionEnd !== length) field.setSelectionRange(length, length);
  }

  /** What is typed next is a word of its own. A keyboard that holds letters never changes one that it has written. */
  function startOver() {
    const { value } = field;
    if (value === '' || value.length > LONGEST || !(holds || value.endsWith(START))) field.value = START;
    known = ran = field.value;
    toEnd();
  }

  /** Tells the Shell what the field has become. `line` is true when the key was Enter. */
  function tell(line = false) {
    const { erased, typed } = change(known, field.value, ran);
    if (erased === 0 && !typed) return;
    known = field.value;
    if (erased > 0) send(ERASE.repeat(erased));
    const words = typed.replace(/\n$/, '');
    if (!typed.includes('\n')) {
      // Ctrl and a letter write nothing: what is typed next is a word of its own.
      if (typed && send(typed)) return startOver();
    } else if (typed === '\n' || (line && !words.includes('\n'))) {
      if (words) send(words);
      send('\r');
      return startOver();
    } else {
      // The keyboard's own clipboard: a command must not run because a line ends in it.
      paste(typed);
      return startOver();
    }
    if (!known.startsWith(ran)) startOver();
  }

  const on = (type, handler) => root.addEventListener(type, handler, { capture: true });
  /** Keeps xterm.js, which listens on the field itself, from sending the same words again. */
  const only = (handler) => (event) => {
    if (event.target !== field) return;
    event.stopPropagation();
    handler?.(event);
  };

  on('compositionstart', only());
  on('compositionupdate', only());
  on('compositionend', only(() => tell()));
  on('input', only(({ inputType, data }) => {
    if (inputType === 'insertCompositionText' || /^[a-z]$/i.test(data)) holds = false;
    else if (inputType === 'insertText' && (data?.length > 1 || data > '~')) holds = true;
    tell(inputType === 'insertLineBreak' || inputType === 'insertParagraph');
  }));
  const writes = (event) => composing(event)
    || (!event.ctrlKey && !event.altKey && !event.metaKey && (enterPressed(event) || event.key === 'Backspace' || [...(event.key ?? '')].length === 1));
  on('keydown', (event) => {
    if (event.target !== field) return;
    if (!writes(event)) {
      setTimeout(startOver, 0);
      return;
    }
    event.stopPropagation();
    // xterm.js empties its field when it loses focus, and there is nothing to erase in an empty one.
    if (field.value === '') startOver();
    if (!enterPressed(event)) return;
    // It runs the whole line, wherever in it the keyboard has its cursor.
    toEnd();
    if (!holds) return;
    event.preventDefault();
    send('\r');
    startOver();
  });
  on('keypress', only());
  // xterm.js reads the clipboard; the browser must not write it into the field as well.
  on('paste', (event) => {
    if (event.target !== field) return;
    event.preventDefault();
    setTimeout(startOver, 0);
  });
  on('focusin', (event) => { if (event.target === field) startOver(); });

  field.setAttribute('autocomplete', 'off');
  startOver();
  return { startOver };
}
