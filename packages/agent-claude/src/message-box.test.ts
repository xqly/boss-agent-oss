import assert from 'node:assert/strict';
import { it } from 'node:test';
import { sameMessage } from './message-box.js';

const message = 'Check this build\n\nand report failures.';
const pasted = `<pasted_content id="a1b2">\n${message}\n</pasted_content id="a1b2">`;

it('confirms a multiline message wrapped by Claude in its input hook', () => {
  assert.equal(sameMessage(`\n\n${pasted}\n`, message), true);
  assert.equal(sameMessage(`[Image #1]\n${pasted}`, `/images/build.png\n${message}`), true);
});

it('refuses a different message or an incomplete paste wrapper', () => {
  assert.equal(sameMessage(pasted.replace('Check', 'Run'), message), false);
  assert.equal(sameMessage(`extra\n${pasted}`, message), false);
  assert.equal(sameMessage(`${pasted}\nextra`, message), false);
  assert.equal(sameMessage(pasted.replace('a1b2', 'c3d4'), message), false);
});

it('keeps literal paste tags in the submitted message', () => {
  assert.equal(sameMessage(pasted, pasted), true);
  assert.equal(sameMessage(message, pasted), false);
});
