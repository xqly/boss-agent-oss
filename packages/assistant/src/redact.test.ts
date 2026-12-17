import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MASK, redact } from './redact.js';

/** A secret in a tool result would leave HQ for DeepSeek and land in hub.db (ADR-0036). */
describe('redact', () => {
  it('masks Boss Agent tokens, keys and named secrets, and leaves ordinary words', () => {
    const text = [
      'badge bal_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA==\n-----END OPENSSH PRIVATE KEY-----',
      'DEEPSEEK_API_KEY=sk-abcdefghijklmnopqrstuv',
      '{"appSecret": "s3cr3t-value", "secret_set": true, "input_tokens": 12}',
      'git clone https://bot:hunter2hunter2@example.com/x.git',
    ].join('\n');
    const out = redact(text);
    for (const secret of ['bal_abcdefghij', 'b3BlbnNzaA', 'sk-abcdefghij', 's3cr3t-value', 'hunter2']) assert.ok(!out.includes(secret), `${secret} in ${out}`);
    assert.ok(out.includes(MASK));
    assert.match(out, /"secret_set": true, "input_tokens": 12/);
    assert.match(out, /https:\/\/bot:••••••@example\.com/);
    assert.equal(redact('Run pnpm test before you push.'), 'Run pnpm test before you push.');
  });
});
