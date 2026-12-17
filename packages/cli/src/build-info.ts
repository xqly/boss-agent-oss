import { readFileSync } from 'node:fs';
import { UNKNOWN_BUILD, validBuild, type BuildInfo } from '@boss/protocol';

function readBuild(): BuildInfo {
  try {
    const value: unknown = JSON.parse(readFileSync(new URL('./build-info.json', import.meta.url), 'utf8'));
    if (validBuild(value)) return Object.freeze(value);
  } catch { /* A direct tsc build has no deployable identity. */ }
  return UNKNOWN_BUILD;
}

export const buildInfo = readBuild();
