import type { SessionSummary } from './session.js';

/**
 * Finding Sessions by what they are called and by what was said in them (ADR-0061).
 *
 * A Node looks through its own conversations, and the page that opens one of them finds the
 * same places in it again. Both use this file, which the page loads as it is built: it
 * imports nothing that runs.
 */

/** The longest text looked for, and the most words of it that count. */
export const SEARCH_TEXT_MAX = 200;
export const SEARCH_WORDS_MAX = 10;
/** The most Sessions one Node names in an answer. */
export const SEARCH_HITS_MAX = 200;

/** One Session that was found. */
export interface SearchHit {
  session: SessionSummary;
  /** Its Title and its Project's name have every word: its conversation was not read. */
  named: boolean;
  /** The sentence to show for it: where its newest message that says the most of the words does so last. Null when `named`. */
  said: { kind: 'prompt' | 'output'; at: number; text: string } | null;
  /** In how many places its conversation says what was looked for; 0 when `named`. */
  places: number;
}

/** One place in a conversation: characters `from` to `to` of its text number `text`. */
export interface SearchPlace {
  text: number;
  from: number;
  to: number;
}

export interface Finder {
  /** The words looked for, as they were typed. */
  readonly words: readonly string[];
  /** Whether `text` has this one of the words. */
  has(text: string, word: number): boolean;
  /**
   * Every place the texts of one conversation, oldest first, say what is looked for: as it was typed when any of
   * them does, else each of its words. `best` is the place to show first: the last in the newest text that says
   * the most of the words. -1 when there is none.
   */
  find(texts: readonly string[]): { places: SearchPlace[]; best: number };
}

/** The words of what was typed: spaces tell them apart, and each counts once, whatever its case. */
export function searchWords(typed: string): string[] {
  const words = new Map<string, string>();
  for (const word of typed.trim().slice(0, SEARCH_TEXT_MAX).split(/\s+/)) {
    if (word && words.size < SEARCH_WORDS_MAX && !words.has(word.toLowerCase())) words.set(word.toLowerCase(), word);
  }
  return [...words.values()];
}

/** The most of a sentence that is shown, in characters. */
const SENTENCE_MAX = 240;
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;
const SENTENCE_END = /[。！？!?；;\n]/;
const IN_WORD = /[\p{L}\p{N}_]/u;

/**
 * The words around a place, as one line: it begins where its sentence does, or, cut short, close enough for
 * the place to be seen: `lead` columns before it, a Chinese character taking two.
 */
export function sentenceAt(text: string, from: number, lead = 28): string {
  let start = from;
  let cut = false;
  for (let room = lead; start > 0; start--) {
    const before = text[start - 1]!;
    if (SENTENCE_END.test(before) || before === ' ' && text[start - 2] === '.') break;
    room -= WIDE.test(before) ? 2 : 1;
    if (room >= 0) continue;
    cut = true;
    // With a whole word first, where words have spaces between them, and with a whole character.
    const rest = text.slice(start, from);
    const next = WIDE.test(before) || !IN_WORD.test(before) || !IN_WORD.test(rest) ? 0 : rest.search(/[^\p{L}\p{N}_]/u);
    start += Math.max(next, 0);
    if (/[\udc00-\udfff]/.test(text[start]!)) start++;
    break;
  }
  const line = [...text.slice(start, start + 2 * SENTENCE_MAX).replace(/\s+/g, ' ').trim()].slice(0, SENTENCE_MAX).join('');
  return cut ? `…${line}` : line;
}

const literally = (word: string): string => word.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** Null when nothing was typed. */
export function createFinder(typed: string): Finder | null {
  const words = searchWords(typed);
  if (words.length === 0) return null;
  const alone = words.map((word) => new RegExp(literally(word), 'iu'));
  const phrase = new RegExp(words.map(literally).join('\\s+'), 'giu');
  // The longest first: of two that begin alike, a place is the longer one's.
  const any = new RegExp([...words].sort((a, b) => b.length - a.length).map(literally).join('|'), 'giu');
  const all = (pattern: RegExp, texts: readonly string[]): SearchPlace[] => texts.flatMap((text, index) =>
    [...text.matchAll(pattern)].map((match) => ({ text: index, from: match.index, to: match.index + match[0].length })));
  return {
    words,
    has: (text, word) => alone[word]!.test(text),
    find(texts) {
      const whole = all(phrase, texts);
      if (whole.length > 0 || words.length === 1) return { places: whole, best: whole.length - 1 };
      const places = all(any, texts);
      let most = 0;
      let best = -1;
      const counted = new Map<number, number>();
      places.forEach((place, index) => {
        if (!counted.has(place.text)) counted.set(place.text, alone.filter((word) => word.test(texts[place.text]!)).length);
        if (counted.get(place.text)! < most) return;
        most = counted.get(place.text)!;
        best = index;
      });
      return { places, best };
    },
  };
}
