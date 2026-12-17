import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stableKey } from './adapter.js';
import { buildInlineSettings } from './settings.js';





describe('buildInlineSettings', () => {
  it('carries the hooks and no permission rules of its own', () => {
    // What asks is Claude Code's decision — its mode and the user's settings — never
    // Boss Agent's (ADR-0011). Measured: the hook still fires wherever Claude would ask.
    const settings = buildInlineSettings({ hookCommand: 'node hook.js --owner=boss' });
    assert.equal('permissions' in settings, false);
    // Headless has no form dialog, so without this every MCP form is cancelled unseen.
    assert.equal(settings.hooks.Elicitation[0]!.hooks[0]!.command, 'node hook.js --owner=boss');
    assert.equal('matcher' in settings.hooks.Elicitation[0]!, false);
  });
});

describe('stableKey', () => {
  it('ignores key order but not values', () => {
    assert.equal(stableKey({ a: 1, b: { c: 2, d: 3 } }), stableKey({ b: { d: 3, c: 2 }, a: 1 }));
    assert.notEqual(stableKey({ a: 1 }), stableKey({ a: 2 }));
  });
});
