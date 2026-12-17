import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSecretPath } from './secret-paths.js';

/** A secret file the Secretary read would leave HQ for DeepSeek (ADR-0036). */
describe('isSecretPath', () => {
  it('withholds keys, credentials and their folders wherever they are, and nothing else', () => {
    for (const path of ['/home/op/.ssh/config', '~/.boss/hub-node.token', '/srv/app/.env.production', '/work/certs/server.key', '/home/op/.config/gh/hosts.yml', 'C:\\Users\\op\\.aws\\credentials']) {
      assert.equal(isSecretPath(path), true, path);
    }
    for (const path of ['/work/web/README.md', '/work/web/src/keyboard.ts', '~/projects/env-tools/main.go', '/work/web']) {
      assert.equal(isSecretPath(path), false, path);
    }
  });
});
