import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@boss/protocol';

/** Also applies to existing services whose saved PATH predates managed tools. */
export function managedToolPath(path = process.env.PATH ?? '', home = homedir()): string {
  return [...new Set([join(home, '.local/share', NAMES.tools, 'bin'), ...path.split(':').filter(Boolean)])].join(':');
}
process.env.PATH = managedToolPath();
