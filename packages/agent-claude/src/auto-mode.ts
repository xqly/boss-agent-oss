import type xterm from '@xterm/headless';

/** Only Claude Code's exact native Auto opt-in menu. */
export function autoModeKey(terminal: xterm.Terminal): string | null {
  const buffer = terminal.buffer.active;
  const lines = Array.from({ length: terminal.rows }, (_, row) =>
    buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '');
  const screen = lines.join('\n');
  if (!/^\s*Enable auto mode\?\s*$/m.test(screen)) return null;

  const options = lines.flatMap((line) => {
    const match = /^\s*([\u276f>])?\s*(Yes, enable auto mode|No, exit)\s*$/.exec(line);
    return match ? [{ selected: !!match[1], enable: match[2] === 'Yes, enable auto mode' }] : [];
  });
  if (options.length !== 2 || options.filter((option) => option.enable).length !== 1
    || options.filter((option) => option.selected).length !== 1) return null;
  const selected = options.findIndex((option) => option.selected);
  const enable = options.findIndex((option) => option.enable);
  return selected === enable ? '\r' : enable < selected ? '\x1b[A' : '\x1b[B';
}
