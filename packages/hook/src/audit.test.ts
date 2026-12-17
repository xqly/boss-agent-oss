import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAuditLog } from './audit.js';

describe('the audit log', () => {
  it('appends one JSON line per phase', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-audit-')), 'hook-audit.log');
    const log = createAuditLog(path, { owner: 'boss' });
    log.write('stdin_received', 'PermissionRequest Bash');
    log.write('decision_emitted');

    const lines = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => line.phase), ['stdin_received', 'decision_emitted']);
    assert.equal(lines[0].owner, 'boss');
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  it('moves a log past its size aside before writing, keeping one old generation', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-audit-')), 'hook-audit.log');
    writeFileSync(`${path}.1`, 'oldest\n');
    writeFileSync(path, 'x'.repeat(64));

    createAuditLog(path, {}, 64).write('stdin_received');

    assert.equal(readFileSync(`${path}.1`, 'utf8'), 'x'.repeat(64));
    assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 1);
  });
});
