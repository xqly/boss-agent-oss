/**
 * Newline-delimited JSON, used on both of the Daemon's byte-level channels: the
 * agent's stdio and the hook's socket.
 */

export interface LineDecoderOptions {
  /**
   * A single agent event can legitimately be large (a whole file read), so the
   * ceiling is generous. It exists only to stop a wedged peer from consuming
   * all memory. Default 32 MiB.
   */
  maxLineBytes?: number;
}

export interface LineDecoder {
  /** Feeds bytes in; returns whatever complete lines that produced. */
  push(chunk: Buffer | string): string[];
  /** Any trailing bytes with no newline. Call at EOF. */
  flush(): string | null;
}

export function createLineDecoder(options: LineDecoderOptions = {}): LineDecoder {
  const maxLineBytes = options.maxLineBytes ?? 32 * 1024 * 1024;
  let buffer = '';

  return {
    push(chunk: Buffer | string): string[] {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (buffer.length > maxLineBytes) {
        buffer = '';
        throw new Error(`NDJSON line exceeded ${maxLineBytes} bytes; stream discarded`);
      }
      const lines: string[] = [];
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.trim() !== '') lines.push(line);
        index = buffer.indexOf('\n');
      }
      return lines;
    },
    flush(): string | null {
      const rest = buffer.trim();
      buffer = '';
      return rest === '' ? null : rest;
    },
  };
}

export function encodeLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/** Parses one NDJSON line, returning `undefined` rather than throwing. */
export function parseLine<T = unknown>(line: string): T | undefined {
  try {
    return JSON.parse(line) as T;
  } catch {
    return undefined;
  }
}
