import type xterm from '@xterm/headless';
import { screenLines } from './message-box.js';

/**
 * Claude Code's words for trusting what a task opens: its folder, the repository the folder
 * is part of, or both. A Yes that covers more ("… and my home folder", "every listed
 * worktree") is the Operator's to give.
 */
const TRUST = /^Yes, I trust this (?:folder|repository|folder and its repository)$/;

/**
 * The key that takes Claude Code's startup trust menu one step towards its Yes; null for
 * any other screen, and for a menu still being drawn. The menu is known by its two answers,
 * not by the question above them: the answer is what gets agreed to, and Claude rewrites
 * the question (2.1.355 did, and no task could start in a new folder).
 */
export function workspaceTrustKey(terminal: xterm.Terminal): string | null {
  const options = screenLines(terminal).flatMap((line) => {
    const match = /^\s*([❯>])?\s*(?:\d+\.\s*)?((?:Yes|No), \S.*?)\s*$/.exec(line);
    return match ? [{ selected: !!match[1], trust: TRUST.test(match[2]!) }] : [];
  });
  if (options.length !== 2 || options.filter((option) => option.trust).length !== 1
    || options.filter((option) => option.selected).length !== 1) return null;
  const selected = options.findIndex((option) => option.selected);
  const trust = options.findIndex((option) => option.trust);
  return selected === trust ? '\r' : trust < selected ? '\x1b[A' : '\x1b[B';
}
