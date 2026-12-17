import type xterm from '@xterm/headless';

/** Only the native startup folder-trust menu, never a tool or setup approval. */
export function workspaceTrustKey(terminal: xterm.Terminal): string | null {
  const buffer = terminal.buffer.active;
  const lines = Array.from({ length: terminal.rows }, (_, row) =>
    buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '');
  const screen = lines.join('\n');
  if (!/^\s*Accessing workspace:\s*$/m.test(screen)
    || !/Quick safety check:\s+Is this a project you created or one you trust\?/.test(screen)) return null;

  const options = lines.flatMap((line) => {
    const match = /^\s*([❯>])?\s*(?:\d+\.\s*)?(Yes, I trust this folder|No, exit|No, continue without these permissions)\s*$/.exec(line);
    return match ? [{ selected: !!match[1], trust: match[2] === 'Yes, I trust this folder' }] : [];
  });
  if (options.length !== 2 || options.filter((option) => option.trust).length !== 1
    || options.filter((option) => option.selected).length !== 1) return null;
  const selected = options.findIndex((option) => option.selected);
  const trust = options.findIndex((option) => option.trust);
  return selected === trust ? '\r' : trust < selected ? '\x1b[A' : '\x1b[B';
}
