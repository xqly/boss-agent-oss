import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';
import { english } from '@boss/i18n';

const { createSkillPicker, slashQuery } = await import(new URL('../web/skills.js', import.meta.url).href);
const skills = [
  { id: 'review', name: 'review', invocation: '/review', description: 'Review changes', argument_hint: '[files]' },
  { id: 'plugin:tests', name: 'plugin:tests', invocation: '/plugin:tests', description: 'Write tests <script>bad</script>' },
];
const context = { node: 'alpha', agent: 'claude', cwd: '/project one' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function page(api: (...args: any[]) => Promise<any> = async () => ({ status: 200, body: { skills } })) {
  const { document, Event } = parseHTML('<html><body><textarea id="prompt"></textarea></body></html>');
  const input: any = document.getElementById('prompt');
  let focused: any = input;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  input.focus = () => { focused = input; };
  input.setSelectionRange = (start: number) => { input.selectionStart = start; };
  let changed = 0;
  const picker = createSkillPicker(input, { api, t: english.t, changed: () => changed++ });
  picker.setContext(context);
  const type = (text: string, caret = text.length) => { input.value = text; input.selectionStart = caret; input.dispatchEvent(new Event('input')); };
  const press = (key: string, extra = {}) => {
    const event = new Event('keydown', { cancelable: true, bubbles: true });
    Object.assign(event, { key, ...extra }); input.dispatchEvent(event); return event;
  };
  return { document, input, picker, type, press, Event, changed: () => changed, menu: () => document.querySelector('.skill-menu')! };
}

it('selects a filtered skill without sending, keeps arguments and renders metadata as text', async () => {
  const calls: any[] = [];
  const p = page(async (...args) => { calls.push(args); return { status: 200, body: { skills } }; });
  let sent = 0;
  p.input.addEventListener('keydown', (event: any) => { if (event.key === 'Enter' && !event.defaultPrevented) sent++; });
  p.type('/'); await tick();
  assert.match(calls[0][1], /agent=claude&cwd=%2Fproject%20one/);
  assert.equal(p.document.querySelectorAll('[role=option]').length, 2);
  assert.equal(p.document.querySelectorAll('script').length, 0);
  p.type('/rev update the API', 4);
  assert.equal(p.document.querySelectorAll('[role=option]').length, 1);
  assert.equal(p.press('Enter').defaultPrevented, true);
  assert.equal(sent, 0);
  assert.equal(p.input.value, '/review update the API');
  assert.equal(p.input.selectionStart, 8);
  assert.deepEqual(p.picker.selection(), { id: 'review' });
  assert.equal(p.menu().hidden, true);
  p.press('Enter'); assert.equal(sent, 1);
});

it('supports arrows, Tab, touch selection and Escape without stealing IME or newlines', async () => {
  const p = page(); p.type('/'); await tick();
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }]) assert.equal(p.press('Enter', extra).defaultPrevented, false);
  p.press('ArrowDown'); p.press('Tab');
  assert.equal(p.input.value, '/review ');
  p.type('/'); p.press('Escape'); assert.equal(p.menu().hidden, true);
  p.type('/tests');
  p.document.querySelector('[role=option]')!.dispatchEvent(new p.Event('click'));
  assert.equal(p.input.value, '/plugin:tests ');
});

it('ignores late results across contexts and retains only the requirement when changing agent', async () => {
  const replies: Array<(value: any) => void> = [];
  const p = page(() => new Promise((resolve) => replies.push(resolve)));
  p.type('/');
  p.picker.setContext({ ...context, agent: 'codex' }); p.type('/');
  replies[0]!({ status: 200, body: { skills } }); await tick();
  assert.equal(p.document.querySelectorAll('[role=option]').length, 0);
  replies[1]!({ status: 200, body: { skills: [{ ...skills[0], invocation: '$review' }] } }); await tick();
  p.press('Enter'); p.type('$review the API');
  const saved = p.picker.snapshot();
  p.picker.reset(); p.picker.setContext({ ...context, agent: 'codex' }); p.picker.restore(saved);
  assert.deepEqual(p.picker.selection(), { id: 'review' });
  p.picker.setContext(context);
  assert.equal(p.input.value, 'the API'); assert.equal(p.picker.selection(), undefined);
  p.picker.restore(saved); assert.equal(p.picker.selection(), undefined);
});

it('offers retry for unavailable catalogs and rejects a modified selection', async () => {
  const calls: string[] = [];
  const p = page(async (_method, path) => {
    calls.push(path);
    return calls.length === 1 ? { status: 409, body: { error: { code: 'skills_unsupported' } } } : { status: 200, body: { skills } };
  });
  p.type('/'); await tick();
  assert.match(p.menu().textContent!, /Update Boss Agent/);
  assert.equal(p.press('Enter').defaultPrevented, true, 'an empty or loading list must not submit a slash');
  p.document.querySelector('.skill-menu button')!.dispatchEvent(new p.Event('click')); await tick();
  assert.match(calls[1]!, /refresh=1/);
  p.type('/rev'); p.press('Enter'); p.type('/clear');
  assert.equal(p.picker.selection(), undefined);
});

it('recognizes only a slash token at the start, never a URL or path', () => {
  for (const text of ['https://example.com', 'see /review', '/home/user', '//server', 'a\n/review', '/review more']) assert.equal(slashQuery(text, text.length), null);
  assert.equal(slashQuery('  /plugin:re', 12), 'plugin:re');
});
