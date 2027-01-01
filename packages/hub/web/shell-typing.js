/**
 * What a touch keyboard writes, sent to the Shell as it is written (ADR-0058).
 *
 * Such a keyboard composes each word in the field and may change it until the word is done.
 * xterm.js sends a word only then, so until a space nothing of it was in the Shell: Tab had
 * nothing to complete, Ctrl found no letter to go with, and `q` did not leave `less`.
 *
 * Here the field is the word. Whenever it changes, what went from its end is erased in the
 * Shell, and what came is typed. xterm.js still has every key that writes nothing, such as an
 * arrow or Ctrl+C on a keyboard that is plugged in; the Shell's line is then its own again,
 * and the field starts over.
 */
import { composing } from './boxes.js';

/**
 * What the field holds when nothing is written in it. A keyboard erases nothing from an empty
 * field, so this stands for all that is in the Shell already. A line's end, because a keyboard
 * reads no word in it and starts the next line afresh.
 */
const START = '\n';
/** Erases one character, as a terminal's Backspace does. */
const ERASE = '\x7f';

/** What makes `after` of `before`: characters erased from its end, then those typed. */
export function change(before, after) {
  const from = [...before];
  const to = [...after];
  let same = 0;
  while (same < from.length && same < to.length && from[same] === to[same]) same++;
  return { erased: from.length - same, typed: to.slice(same).join('') };
}

/**
 * `field` is xterm.js's own, inside `root`. `send` types into the Shell and says whether Ctrl
 * took the letter; `paste` puts several lines in without running them.
 */
export function createTyping({ root, field, send, paste }) {
  /** What the field held when the Shell was last told. */
  let known = START;

  function startOver() {
    known = START;
    if (field.value !== START) field.value = START;
    field.setSelectionRange?.(START.length, START.length);
  }

  /** Tells the Shell what the field has become. `line` is true when the key was Enter. */
  function tell(line = false) {
    const { erased, typed } = change(known, field.value);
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
    if (!field.value.startsWith(START)) startOver();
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
  on('input', only((event) => tell(event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph')));
  const writes = (event) => composing(event)
    || (!event.ctrlKey && !event.altKey && !event.metaKey && (event.key === 'Backspace' || [...(event.key ?? '')].length === 1));
  on('keydown', (event) => {
    if (event.target !== field) return;
    if (!writes(event)) {
      setTimeout(startOver, 0);
      return;
    }
    event.stopPropagation();
    // xterm.js empties its field when it loses focus, and there is nothing to erase in an empty one.
    if (field.value === '') startOver();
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
