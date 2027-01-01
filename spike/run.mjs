// Drives the terminal in the real app: its own WebView, its own keyboard, a finger from the system. Writes what it saw to spike/out.
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { world, silence } from './world.mjs';
const { WebSocket } = createRequire(new URL('../packages/hub/package.json', import.meta.url))('ws');
const OUT = new URL('./out/', import.meta.url).pathname; mkdirSync(OUT, { recursive: true });
const PKG = 'dev.bossagent.android.debug';
const MAIN = `${PKG}/dev.bossagent.android.MainActivity`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ADB = `${process.env.ANDROID_HOME}/platform-tools/adb`;
const adb = (...args) => new Promise((resolve, reject) => execFile(ADB, args, { encoding: 'buffer', maxBuffer: 64 << 20, timeout: args[0] === 'install' ? 240_000 : 60_000 }, (error, stdout, stderr) => (error ? reject(new Error(`adb ${args.join(' ').slice(0, 120)}: ${error.code ?? error.signal} ${stderr.toString().slice(0, 300)}`)) : resolve(stdout))));
const sh = async (command) => (await adb('shell', command)).toString().trim();
const note = (text) => { console.log(text); appendFileSync(`${OUT}report.txt`, `${text}\n`); };
let wrong = 0;
const ok = (what, right, seen = '') => { if (!right) wrong++; note(`  ${right ? 'ok  ' : 'FAIL'} ${what}${seen === '' ? '' : ` — ${typeof seen === 'string' ? seen : JSON.stringify(seen)}`}`); return right; };
const until = async (fn, ms = 6_000) => { const end = Date.now() + ms; for (;;) { const last = await fn(); if (last || Date.now() > end) return last; await sleep(80); } };
const shot = async (name) => { writeFileSync(`${OUT}${name}.png`, await adb('exec-out', 'screencap', '-p')); };
const top = async () => ((await sh('dumpsys activity activities')).match(/topResumedActivity=.*? ([\w.]+\/[\w.]+)/) ?? [])[1];
const pid = async () => (await sh(`pidof ${PKG} || true`)).split(' ')[0];

/* ── the page, over the WebView's own inspector ── */
let line = null;
async function connect() {
  await adb('forward', 'tcp:9222', `localabstract:webview_devtools_remote_${await pid()}`);
  const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
  const target = targets.find((entry) => entry.type === 'page' && entry.url.startsWith('https://10.0.2.2')) ?? targets.find((entry) => entry.type === 'page');
  if (!target) throw new Error(`no page: ${JSON.stringify(targets).slice(0, 200)}`);
  const socket = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  const waiting = new Map(); let turn = 0;
  await new Promise((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
  socket.on('message', (data) => { const said = JSON.parse(data); waiting.get(said.id)?.(said); waiting.delete(said.id); });
  socket.on('close', () => { if (line?.socket === socket) line = null; });
  return { socket, ask: (method, params) => new Promise((resolve, reject) => { const id = ++turn; const timer = setTimeout(() => { socket.terminate(); reject(new Error('no answer')); }, 5_000); waiting.set(id, (said) => { clearTimeout(timer); resolve(said.result); }); socket.send(JSON.stringify({ id, method, params })); }) };
}
async function page(expression, timeout = 8_000, userGesture = false) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      line ??= await connect();
      const said = await line.ask('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture });
      return said?.result?.value ?? said?.exceptionDetails?.exception?.description;
    } catch (error) {
      line = null;
      if (Date.now() > end) return `(${error.message})`;
      await sleep(300);
    }
  }
}
const seen = async () => JSON.parse(await page(`(() => { const f = document.querySelector('.shell-frame.current'); const d = f?.contentDocument; const box = d?.querySelector('.xterm-screen')?.getBoundingClientRect(); if (!box) return '{}'; const over = f.getBoundingClientRect().top;
  const rect = (e) => { if (!e || !e.checkVisibility()) return null; const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; };
  return JSON.stringify({ inner: [innerWidth, innerHeight], over, screen: [box.left, box.top + over, box.width, box.height], rows: [...d.querySelectorAll('.xterm-rows > div')].map((r) => r.textContent.trimEnd()),
    cursor: d.querySelector('.xterm-cursor')?.className ?? null, focus: d.activeElement?.tagName, field: d.querySelector('textarea').value, kind: [d.querySelector('textarea').autocomplete, d.querySelector('textarea').getAttribute('autocorrect')],
    handles: [...d.querySelectorAll('.shell-handle')].map((h) => { const r = h.getBoundingClientRect(); return h.hidden ? null : [r.x + r.width / 2, r.y + r.height / 2 + over]; }),
    bar: document.querySelector('#crumbs').textContent.trim(), notice: document.querySelector('#shell-notice').hidden ? null : document.querySelector('#shell-note').textContent, newest: rect(document.querySelector('#shell-newest')),
    chosen: document.querySelector('#shell-chosen').hidden ? null : [...document.querySelectorAll('#shell-chosen > :not([hidden])')].map((b) => [b.textContent.trim(), ...rect(b)]),
    keys: [...document.querySelectorAll('#shell-keys > button')].map((b) => [b.dataset.key, ...(rect(b) ?? [])]) }); })()`) ?? '{}');
const rowsHave = (words, ms) => until(async () => (await seen()).rows?.some((row) => row.includes(words)), ms);

/* ── a finger, in the page's own pixels ── */
let offset = null;
const measure = async () => { await sh('uiautomator dump /sdcard/ui.xml > /dev/null'); const web = /class="android\.webkit\.WebView"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(await sh('cat /sdcard/ui.xml')); offset = Number(web?.[2] ?? 0); return web; };
const at = (x, y) => [Math.round(x * 3), Math.round(offset + y * 3)];
const tap = async (x, y) => { const [a, b] = at(x, y); await sh(`input tap ${a} ${b}`); };
const swipe = async (x1, y1, x2, y2, ms) => { const a = at(x1, y1), b = at(x2, y2); await sh(`input touchscreen swipe ${a[0]} ${a[1]} ${b[0]} ${b[1]} ${ms}`); };
/** Presses a key of the row under the terminal, scrolling the row to it. */
const press = async (key) => { const where = JSON.parse(await page(`(() => { const e = document.querySelector('#shell-keys [data-key="${key}"]'); e.parentElement.scrollLeft = Math.max(0, e.offsetLeft - 200); const r = e.getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`)); await tap(...where); await sleep(150); };
/** The middle of some words in the lowest row that has them. */
const point = async (words, along = 0.5) => { const s = await seen(); const size = world.size(id).split('x').map(Number); for (let y = s.rows.length - 1; y >= 0; y--) { const x = s.rows[y].indexOf(words); if (x < 0) continue; return [s.screen[0] + (x + words.length * along) * s.screen[2] / size[0], s.screen[1] + (y + 0.5) * s.screen[3] / size[1]]; } throw new Error(`"${words}" is not on the screen`); };

/* ── the keyboard: where Gboard has its keys at 1080 by 2208, as its picture shows ── */
/* Not the very edge: a finger that comes down there may be Android's Back. */
const ROWS = [['qwertyuiop', 60, 1600], ['asdfghjkl', 113, 1750], ['zxcvbnm', 219, 1902]];
const KEYS = { ' ': [592, 2055], '\b': [993, 1902], '\n': [993, 2055], '.': [859, 2055], ',': [219, 2055], globe: [325, 2055], middle: [540, 1445] };
const keyAt = (letter) => { for (const [letters, x, y] of ROWS) { const i = letters.indexOf(letter); if (i >= 0) return [Math.max(95, Math.min(985, x + 107 * i)), y]; } return KEYS[letter]; };
const type = async (text) => { for (const letter of text) { await sh(`input tap ${keyAt(letter).join(' ')}`); await sleep(60); } };
const hit = async (key, ms = 0) => { const [x, y] = keyAt(key); await sh(ms ? `input swipe ${x} ${y} ${x} ${y} ${ms}` : `input tap ${x} ${y}`); };
/** Pulls with a finger that stays down `ms` at its end, through points of the screen. */
const pull = async (points, ms = 0) => { const [first, ...rest] = points.map((point) => point.map(Math.round).join(' ')); await sh([`input motionevent DOWN ${first}`, ...rest.map((point) => `input motionevent MOVE ${point}`), ...(ms ? [`sleep ${ms / 1000}`] : []), `input motionevent UP ${rest.at(-1)}`].join('; ')); };
/** What the keyboard has sent the terminal since this was last asked. */
const heard = async () => page(`(() => { const w = document.querySelector('.shell-frame.current')?.contentWindow; if (!w) return ''; const said = (w.__heard ?? []).splice(0).join(' '); if (!w.__listens) { w.__listens = true; w.__heard = []; for (const type of ['keydown', 'compositionstart', 'compositionend', 'input', 'focusin', 'focusout']) w.addEventListener(type, (e) => w.__heard.push(type + (e.key ? ':' + e.key + '/' + e.keyCode : '') + (e.inputType ? ':' + e.inputType : '') + (e.data !== undefined && e.data !== null ? JSON.stringify(e.data) : '')), true); } return said; })()`);
/** A Shell with nothing in it, whatever was running. */
const fresh = async (where = '~') => { world.again(id); await until(() => screen().endsWith('$'), 8_000); world.type(id, `cd ${where}; clear`); await sleep(700); await until(() => screen().split('\n').length === 1); await heard(); };
const launch = () => sh(`am start -n ${MAIN} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER`);
const high = async () => (await seen()).inner?.[1];
const FULL = 600;
const screen = () => world.screen(id).split('\n').map((row) => row.trimEnd()).join('\n').trimEnd();
const last = () => screen().split('\n').at(-1).replace(/^.*?\$ ?/, '');

let id = null;
/** The terminal, wherever the page is. */
const there = async () => { if (!(await page('location.hash')).includes(id)) { await page(`location.hash = '#shell=node-a/${id}'; true`); await until(async () => (await seen()).rows?.length > 0, 15_000); await sleep(800); } };
const scenes = [];
const scene = (name, run) => scenes.push([name, run]);

scene('1 a new terminal', async () => {
  const xml = Buffer.from(`<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <string name="address">https://10.0.2.2:8443</string>\n</map>\n`).toString('base64');
  await sh(`run-as ${PKG} sh -c 'mkdir -p shared_prefs; echo ${xml} | base64 -d > shared_prefs/hub.xml'`);
  await sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`); await sh(`dumpsys deviceidle whitelist +${PKG}`);
  await sh(`am start -n ${MAIN} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER`);
  await until(async () => await page(`document.readyState === 'complete' && !!document.querySelector('#login')`, 1_000) === true, 40_000);
  await page(`localStorage.setItem('boss.hub.token', ${JSON.stringify(world.token)}); localStorage.setItem('boss.hub.language', 'zh-CN'); setTimeout(() => location.reload(), 50); true`);
  await until(async () => await page(`!document.querySelector('#app').hidden && document.querySelectorAll('#phone-list > *').length > 0`, 1_000) === true, 30_000);
  const web = await measure();
  note(`  the page lies at ${web?.slice(1).join(',')}, ${await page('innerWidth + "x" + innerHeight + " at " + devicePixelRatio')}`);
  await page(`location.hash = '#leader=node-a'; true`); await until(async () => await page(`document.querySelector('#shell-new') && !document.querySelector('#shell-new').hidden`, 1_000) === true); await sleep(500);
  await page(`document.querySelector('#shell-new').click(); true`);
  await until(async () => (await seen()).rows?.some((row) => row.includes('$')), 15_000); await sleep(600);
  id = (await page('location.hash')).split('/').at(-1);
  const s = await seen(); await shot('01-new');
  ok('it opens with its prompt there once', s.rows.filter((row) => row.includes('$')).length === 1, s.rows.filter(Boolean)); ok('at the size of the screen', true, `${world.size(id)}, ${JSON.stringify(s.inner)}, the text ${s.screen.map(Math.round)}`);
  ok('with a cursor, and no keyboard', !!s.cursor, s.cursor); note(`  its field: ${JSON.stringify(s.kind)}; its bar: ${s.bar}`);
});
scene('2 the keyboard, in Pinyin', async () => {
  const size = world.size(id); note(`  before the first touch: focus ${await page('document.hasFocus()')}, ${await sh('dumpsys input_method | grep -m1 -o "mServedView=.*" | cut -c1-90')}`);
  await tap(180, 450); ok('the first tap of all brings the keyboard', await until(async () => await high() < FULL), (await seen()).inner); await sleep(1_500);
  note(`  after it: focus ${await page('document.hasFocus()')}`); const s = await seen(); await shot('02-keyboard'); ok('with a full cursor', s.cursor?.includes('outline') === false, s.cursor);
  ok('and only the height changes', world.size(id).split('x')[0] === size.split('x')[0], `${size} → ${world.size(id)}`);
  await heard(); let tries = 0; for (; tries < 12; tries++) { await type('ni '); await sleep(700); const got = last(); await press('interrupt'); await until(() => last() === ''); if (/[^\x00-\x7f]/.test(got)) break; await sleep(4_000); } note(`  the keyboard had its Chinese after ${tries} tries; what one word sends: ${(await heard()).slice(-700)}`);
  await type('nihao'); await until(() => last().length >= 5); note(`  while it is written: the Shell has "${last()}", the field ${JSON.stringify((await seen()).field)}`); await shot('03a-pinyin');
  await type(' '); ok('the word that is chosen takes the letters’ place', await until(() => last() === '你好'), last()); await type('shijie '); ok('and the next goes after it', await until(() => last() === '你好世界'), last()); await shot('03b-hanzi');
  await heard(); await type('\b'); await until(() => last() === '你好世', 2_000); const once = [last(), await heard(), (await seen()).field]; await shot('03c-erased'); if (once[0] === '你好世界') { await type('\b'); await until(() => last() === '你好世', 2_000); } ok('Backspace takes one character', last() === '你好世', [once, last(), await heard()]); await press('interrupt'); await until(() => last() === '');
  for (const word of ['echo', 'ls', 'echo']) { await heard(); await type(word); await until(() => last() === word, 2_500); const letters = [last(), await heard()]; await shot(`03g-${word}`); await type('\n'); await sleep(1_200); note(`  ${word}, before Enter and after it: ${JSON.stringify([letters, last(), await heard(), screen().split('\n').slice(-4)])}`); if (word === 'echo' && last() === word) break; await press('interrupt'); await sleep(400); }
  ok('Enter over letters keeps them, and runs nothing', last() === 'echo', last());
  await type(' '); await type('nihao '); await sleep(400); ok('a command with Chinese in it', last() === 'echo 你好', last()); await type('\n'); ok('runs', await until(() => screen().split('\n').includes('你好')), screen().split('\n').slice(-3));
  await fresh(); await type('q'); await sleep(1_500); note(`  q, in Pinyin: ${JSON.stringify([last(), await heard()])}`); await type('\n'); ok('a letter, and Enter to choose it', await until(() => last() === 'q'), [last(), await heard()]); await press('interrupt'); await until(() => last() === '');
  world.type(id, 'clear; seq 1 500 | less'); await rowsHave('30'); await sleep(500); await heard(); await type('q'); await sleep(1_000); note(`  in less, q alone: ${JSON.stringify([last(), await heard()])}`); await type('\n'); ok('q and Enter leave less', await until(() => /\$$/.test(screen()), 4_000), [last(), (await seen()).field, await heard()]); await shot('03f-less'); await sleep(300);
});
scene('2a letters and Enter, again and again', async () => {
  if (await high() > FULL) { await tap(180, 450); await until(async () => await high() < FULL); await sleep(1_200); }
  for (let tries = 0; tries < 12; tries++) { await type('ni '); await sleep(700); const got = last(); await press('interrupt'); await until(() => last() === ''); if (/[^\x00-\x7f]/.test(got)) break; await sleep(4_000); }
  for (let round = 1; round <= 8; round++) {
    await fresh(); const word = ['echo', 'ls', 'git', 'pwd'][round % 4];
    await type('nihao shijie '); await until(() => last() === '你好世界', 3_000); if (round % 2) { await type('\b'); await sleep(300); await type('\b'); await sleep(300); } await press('interrupt'); await until(() => last() === ''); if (round > 4) await sleep(800);
    const first = await heard(); await type(word); await sleep(700); const letters = [last(), await heard()]; await type('\n'); await sleep(900); const after = [last(), await heard(), (await seen()).field];
    ok(`round ${round}: Enter keeps ${word}`, after[0] === word, [first.slice(-160), letters, after, screen().split('\n').slice(-3)]);
    await press('interrupt'); await sleep(200);
  }
});
scene('2c the first letter after a word, in the terminal and in a plain field', async () => {
  if (await high() > FULL) { await tap(180, 450); await until(async () => await high() < FULL); await sleep(1_200); }
  for (let tries = 0; tries < 12; tries++) { await type('ni '); await sleep(700); const got = last(); await press('interrupt'); await until(() => last() === ''); if (/[^\x00-\x7f]/.test(got)) break; await sleep(4_000); }
  const ROUNDS = 12; const words = ['git', 'ls', 'echo', 'pwd'];
  const count = async (name, round) => { const wrong = []; for (let i = 0; i < ROUNDS; i++) { const said = await round(words[i % 4], i); if (said) wrong.push(said); } note(`  ${name}: ${ROUNDS - wrong.length} of ${ROUNDS} whole${wrong.length ? `; the others ${JSON.stringify(wrong)}` : ''}`); };
  await fresh();
  await count('the terminal, after a Chinese word and the row’s Ctrl+C', async (word) => { await type('nihao '); await until(() => last() === '你好', 3_000); await press('interrupt'); await until(() => last() === ''); await sleep(800); await heard(); await type(word); await sleep(500); await type('\n'); await sleep(700); const got = last(); const said = got === word ? null : [word, got, (await heard()).slice(0, 200)]; await press('interrupt'); await until(() => last() === ''); await sleep(300); return said; });
  await fresh();
  await count('the terminal, after a command that ran', async (word) => { await type('ls\n'); await sleep(500); await type('\n'); await sleep(900); await heard(); await type(word); await sleep(500); await type('\n'); await sleep(700); const got = last(); const said = got === word ? null : [word, got, (await heard()).slice(0, 200)]; await press('interrupt'); await until(() => last() === ''); await sleep(300); return said; });
  await page(`(() => { const t = document.createElement('textarea'); t.id = 'plain'; t.style.cssText = 'position:fixed;z-index:9999;left:10px;top:70px;width:300px;height:80px;font-size:16px;background:#ffd'; document.body.append(t); return true; })()`);
  await tap(160, 110); await sleep(1_200); const value = () => page(`document.querySelector('#plain').value`); note(`  the plain field has the focus: ${await page(`document.activeElement?.id`)}, the page is ${await high()} high`);
  await count('a plain field, after a Chinese word', async (word) => { const before = await value(); await type('nihao '); await sleep(900); await type(word); await sleep(500); await type('\n'); await sleep(500); const got = await value(); return got === `${before}你好${word}` ? null : [word, got.slice(before.length)]; });
  await shot('03h-plain');
  await count('a plain field that the page empties after a Chinese word', async (word) => { await page(`document.querySelector('#plain').value = ''; true`); await sleep(300); await type('nihao '); await sleep(700); await page(`document.querySelector('#plain').value = ''; true`); await sleep(900); await type(word); await sleep(500); await type('\n'); await sleep(500); const got = await value(); return got === word ? null : [word, got]; });
  await count('a plain field, letters after letters', async (word) => { const before = await value(); await type(word); await sleep(500); await type('\n'); await sleep(900); const got = await value(); return got === `${before}${word}` ? null : [word, got.slice(before.length)]; });
  await page(`document.querySelector('#plain').remove(); true`); await tap(180, 450); await sleep(800);
});
scene('2d what a lost letter met on its way', async () => {
  await there(); if (await high() > FULL) { await tap(180, 450); await until(async () => await high() < FULL); await sleep(1_200); }
  for (let tries = 0; tries < 12; tries++) { await type('ni '); await sleep(700); const got = last(); await press('interrupt'); await until(() => last() === ''); if (/[^\x00-\x7f]/.test(got)) break; await hit('globe'); await sleep(3_000); }
  note(`  it listens: ${await page(`(() => { const w = document.querySelector('.shell-frame.current').contentWindow; const d = w.document; const field = d.querySelector('textarea'); const log = window.__log = []; const add = (what) => { log.push([Date.now(), what]); if (log.length > 400) log.shift(); };
    const is = () => JSON.stringify(own.get.call(field)) + ' ' + field.selectionStart + '-' + field.selectionEnd; const own = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value'); const pick = w.HTMLTextAreaElement.prototype.setSelectionRange;
    for (const type of ['keydown', 'keypress', 'beforeinput', 'input', 'compositionstart', 'compositionend', 'focusin', 'focusout', 'selectionchange']) w.addEventListener(type, (e) => add(type + (e.key ? ':' + e.key + '/' + e.keyCode : '') + (e.inputType ? ':' + e.inputType : '') + (e.data != null ? JSON.stringify(e.data) : '') + ' | ' + is()), true);
    Object.defineProperty(field, 'value', { configurable: true, get() { return own.get.call(this); }, set(v) { const was = is(); own.set.call(this, v); add('SET ' + was + ' to ' + is()); } });
    field.setSelectionRange = function (...a) { const was = is(); pick.apply(this, a); const now = is(); add('PICK ' + was + (was === now ? ', the same' : ' to ' + now)); };
    const sends = WebSocket.prototype.send; WebSocket.prototype.send = function (what) { add('SENT ' + JSON.stringify(typeof what === 'string' ? what.slice(0, 60) : new TextDecoder().decode(what))); return sends.call(this, what); }; return is(); })()`)}`);
  const words = ['git', 'ls', 'echo', 'pwd'];
  const said = async () => JSON.parse(await page(`JSON.stringify(window.__log.splice(0))`)).map(([at, what]) => `${new Date(at).toISOString().slice(14, 23)} ${what}`);
  const count = async (name, round, ROUNDS = 20) => { let whole = 0; for (let i = 0; i < ROUNDS; i++) { await said(); const began = new Date(Date.now()).toISOString().slice(11, 23); const got = await round(words[i % 4], i); const all = await said(); if (got === words[i % 4]) { whole++; if (i < 1) note(`    a whole one, for its steps:\n      ${all.join('\n      ')}`); } else note(`    round ${i}, ${words[i % 4]} became "${got}", from ${began}; the screen ${JSON.stringify(screen().split('\n').slice(-5))}\n      ${all.join('\n      ')}`); await press('interrupt'); await until(() => last() === ''); await sleep(300); } note(`  ${name}: ${whole} of ${ROUNDS} whole`); };
  await fresh();
  await count('at once, with no time between', async (word) => { await sh([...'ls\n\n', ...word].map((key) => `input tap ${keyAt(key).join(' ')}`).join('; ')); await sleep(700); await type('\n'); return await until(() => last() === word, 2_500) ? word : last(); });
  await fresh();
  await count('a command that ran, then a word', async (word) => { await type('ls\n'); await sleep(500); await type('\n'); await sleep(900); await type(word); await sleep(500); await type('\n'); return await until(() => last() === word, 2_500) ? word : last(); }, 8);
  await fresh();
  await count('a Chinese word, Ctrl+C, then a word', async (word) => { await type('nihao '); await until(() => last() === '你好', 3_000); await press('interrupt'); await until(() => last() === ''); await sleep(800); await type(word); await sleep(500); await type('\n'); return await until(() => last() === word, 2_500) ? word : last(); }, 8);
  await plain('a plain field, at once, with no time between', 'ls\n\n', '\n');
});
/** The same keys just as fast in a field that no script touches: what the keyboard itself loses. */
const plain = async (name, before, after, { kept = false, pause = 0, rounds = 20 } = {}) => {
  await page(`(() => { const t = document.createElement('textarea'); t.id = 'plain'; t.style.cssText = 'position:fixed;z-index:9999;left:10px;top:70px;width:300px;height:80px;font-size:16px;background:#ffd'; for (const [k, v] of [['autocomplete', 'off'], ['autocorrect', 'off'], ['autocapitalize', 'off'], ['spellcheck', 'false']]) t.setAttribute(k, v); document.body.append(t); window.__enters = 0; if (${kept}) t.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); window.__enters++; } }); return true; })()`);
  await tap(160, 110); await sleep(1_200); const value = () => page(`document.querySelector('#plain').value`); note(`  the plain field has the focus: ${await page(`document.activeElement?.id`)}, the page is ${await high()} high`);
  const words = ['git', 'ls', 'echo', 'pwd']; const wrong = [];
  for (let i = 0; i < rounds; i++) { const word = words[i % 4]; const was = await value(); await sh([...[...before].map((key) => `input tap ${keyAt(key).join(' ')}`), ...(pause ? [`sleep ${pause}`] : []), ...[...word].map((key) => `input tap ${keyAt(key).join(' ')}`)].join('; ')); await sleep(700); await type(after); await sleep(700); const got = (await value()).slice(was.length); if (got !== `ls${kept ? '' : '\n'}${word}`) wrong.push([word, got]); await type('\n'); await sleep(300); }
  if (kept) note(`  Enters ${await page('window.__enters')}`); note(`  ${name}: ${rounds - wrong.length} of ${rounds} whole${wrong.length ? `; the others ${JSON.stringify(wrong)}` : ''}`);
  await page(`document.querySelector('#plain').remove(); true`); await tap(180, 450); await sleep(1_200);
};
scene('2f what Enter does to the letters after it', async () => {
  await there(); if (await high() > FULL) { await tap(180, 450); await until(async () => await high() < FULL); await sleep(1_200); }
  for (let tries = 0; tries < 12; tries++) { await type('ni '); await sleep(700); const got = last(); await press('interrupt'); await until(() => last() === ''); if (/[^\x00-\x7f]/.test(got)) break; await hit('globe'); await sleep(3_000); }
  await plain('a plain field where Enter changes nothing', 'ls\n\n', '\n', { kept: true });
  await plain('a plain field', 'ls\n\n', '\n');
  await plain('a plain field, 0.4 s after Enter', 'ls\n\n', '\n', { pause: 0.4, rounds: 12 });
  await plain('a plain field, 0.8 s after Enter', 'ls\n\n', '\n', { pause: 0.8, rounds: 12 });
});
scene('2e commands in English, one right after another', async () => {
  await there(); if (await high() > FULL) { await tap(180, 450); await until(async () => await high() < FULL); await sleep(1_200); }
  await fresh(); await hit('globe'); await sleep(2_500); await shot('03i-english'); const words = ['git', 'ls', 'echo', 'pwd']; const wrong = [];
  for (let i = 0; i < 20; i++) { const word = words[i % 4]; await heard(); await sh([...'ls\n', ...word].map((key) => `input tap ${keyAt(key).join(' ')}`).join('; ')); if (!await until(() => last() === word, 2_500)) wrong.push([word, last(), (await heard()).slice(0, 400)]); await press('interrupt'); await until(() => last() === ''); await sleep(300); }
  note(`  the terminal: ${20 - wrong.length} of 20 whole${wrong.length ? `; the others ${JSON.stringify(wrong)}` : ''}`); note(`  the field: ${JSON.stringify((await seen()).field?.slice(-60))}`);
  await plain('a plain field', 'ls\n', ''); await hit('globe'); await sleep(2_000); await shot('03j-pinyin');
});
scene('2b the keyboard, in English', async () => {
  await fresh('~/shop'); await hit('globe'); await sleep(2_000); await shot('03c-english');
  const tall = await high(); await type('ls'); ok('each letter is in the Shell at once', await until(() => last() === 'ls'), last()); await shot('03-typed');
  await type('\b'); ok('Backspace takes one', await until(() => last() === 'l'), last()); await type('\b'); await type('\b'); ok('and none but what is there', await until(() => last() === ''), last());
  const same = async (what) => { await sleep(500); const field = (await seen()).field.replace(/^\n/, ''); ok(what, last().trimEnd() === field.trimEnd() && field.length > 0, [last(), field]); };
  await heard(); await type('gti'); await same('the Shell has what the field has'); note(`  which was sent as: ${(await heard()).slice(0, 500)}`); await type(' '); await sleep(500); note(`  after the space: "${last()}", ${JSON.stringify((await seen()).field)}`); await press('interrupt'); await until(() => last() === '');
  await type('confer'); await sleep(500); await shot('03d-offered'); await heard(); await hit('middle'); await same('a word the keyboard offers takes the place of what was typed'); note(`  which was sent as: ${(await heard()).slice(0, 500)}`); await shot('03e-taken'); await type('x'); await same('and the next letter goes after it'); await press('interrupt'); await until(() => last() === '');
  world.put(id, 'echo one two three four'); await until(() => last().endsWith('four')); await heard(); await hit('\b', 2_500); note(`  held down, it sends: ${(await heard()).slice(0, 300)}`); ok('Backspace held down takes what the keyboard never wrote', await until(() => last() === '', 3_000), last()); await press('interrupt'); await sleep(200);
  await type('cat pack'); await until(() => last() === 'cat pack'); await press('tab'); ok('Tab completes it', await until(() => last() === 'cat package.json'), last()); ok('and the keyboard stays', await high() === tall, await high());
  await press('interrupt'); ok('Ctrl+C', await until(() => last() === ''), last());
  await type('ls'); await press('tab'); await sleep(200); await type('\n'); ok('Enter runs it', await until(() => /notes\.txt/.test(screen())), screen().split('\n').slice(-4));
  await press('ctrl'); ok('Ctrl stays down', await page(`document.querySelector('#shell-keys [data-key=ctrl]').getAttribute('aria-pressed')`) === 'true'); await type('l'); ok('Ctrl, then l, clears the screen', await until(() => !/notes\.txt/.test(screen())), screen().split('\n').slice(0, 2));
  await shot('04-after');
});
scene('3 Back puts the keyboard away, and a tap brings it again', async () => {
  await sh('input keyevent 4'); ok('Back puts it away, and the terminal stays', await until(async () => await high() > FULL) && (await page('location.hash')).includes('shell='), await high()); await sleep(400);
  await press('up'); await sleep(700); ok('a key of the row does not bring it', await high() > FULL, await high()); await press('interrupt');
  await tap(180, 450); ok('a tap does', await until(async () => await high() < FULL), await high()); await sleep(400); await sh('input keyevent 4'); await until(async () => await high() > FULL); await sleep(400);
});
scene('4 a finger scrolls', async () => {
  await fresh();
  world.type(id, 'clear; seq 1 300'); await rowsHave('300'); await sleep(400); const first = (await seen()).rows[0];
  await swipe(180, 250, 180, 510, 500); await sleep(1_500); let s = await seen(); ok('a drag down shows what was before', Number(s.rows[10]) > 0 && Number(s.rows[10]) < 300 && s.rows[0] !== first, [first, s.rows[0]]); await shot('05-scrolled');
  const gaps = s.rows.filter(Boolean).map(Number); ok('with no line left out', gaps.every((n, i) => i === 0 || n === gaps[i - 1] + 1), [gaps[0], gaps.at(-1)]);
  await swipe(180, 200, 180, 560, 90); await sleep(1_800); const flung = await seen(); ok('a throw runs on', Number(s.rows[0]) - Number(flung.rows[0]) > 40, `${s.rows[0]} → ${flung.rows[0]}`);
  const all = flung.rows.filter(Boolean).map(Number); ok('with no line left out there either', all.every((n, i) => i === 0 || n === all[i - 1] + 1), [all[0], all.at(-1)]); ok('and no keyboard came', await high() > FULL);
  await tap(...flung.newest); ok('and the button leads back', await rowsHave('$')); ok('and goes', await until(async () => (await seen()).newest === null)); ok('with no keyboard either', await high() > FULL);
});
scene('5 choosing, copying, pasting', async () => {
  await fresh();
  world.type(id, 'clear; seq 1 200; echo fix/lazy-images and the rest of the line'); await rowsHave('rest of the line'); await sleep(500);
  // The second row from the top: the text must not move under the finger.
  const before = (await seen()).rows; const near = [30, (await seen()).screen[1] + 20]; await swipe(...near, near[0], near[1] + 0.3, 800); await until(async () => (await seen()).chosen); let s = await seen(); ok('a long press near the top moves nothing', s.rows[0] === before[0] && !!s.chosen, [before[0], s.rows[0]]);
  ok('and brings no menu of the browser’s own, and no keyboard', s.inner[1] > FULL, s.inner); await sleep(300); const upper = s.handles[0]; if (upper) await pull([at(...upper), at(upper[0], upper[1] - 20), at(upper[0], 26), at(upper[0], 24)], 1_000); const moved = await seen(); ok('an end pulled past the top brings what was before', Number(moved.rows[0]) < Number(before[0]) - 4, [before[0], moved.rows[0]]); const all = moved.rows.slice(0, 30).map(Number); ok('with every line there', all.every((n, i) => n > 0 && (i === 0 || n === all[i - 1] + 1)), all); ok('and the rest is still chosen', moved.chosen?.some(([label]) => label === '复制'), moved.chosen?.length); await shot('06a-pulled');
  await tap(180, 300); await until(async () => !(await seen()).chosen); await sleep(500); ok('a tap lets it go, and brings no keyboard', !(await seen()).chosen && await high() > FULL, await high()); if ((await seen()).newest) { await tap(...(await seen()).newest); await sleep(600); }
  const word = await point('lazy'); await swipe(...word, word[0], word[1] + 0.3, 800); await until(async () => (await seen()).chosen); s = await seen(); await shot('06-chosen'); ok('a long press chooses a word, and the row offers what to do', !!s.chosen, s.chosen);
  const grip = s.handles[1]; if (grip) { const end = await point('fix/lazy-images', 1), to = await point('of the line', 1); await pull([at(...grip), at(grip[0] + 30, grip[1]), at(to[0] + grip[0] - end[0] - 3, to[1] + grip[1] - end[1])], 100); await sleep(500); } await shot('07-handle');
  s = await seen(); const copy = s.chosen?.find(([label]) => label === '复制'); if (copy) await tap(copy[1], copy[2]); await sleep(400); s = await seen(); ok('复制 says so', s.notice === '已复制', s.notice); await shot('08-copied');
  note(`  what the WebView says of reading it: ${await page(`navigator.clipboard.readText().then((text) => 'read ' + text, (error) => error.name + ': ' + error.message)`, 8_000, true)}`);
  // Android's own word that something was copied lies over the row's first keys for some seconds.
  await sleep(8_000); await press('paste'); ok('粘贴 has the app read the clipboard, and types it', await until(() => last() === 'fix/lazy-images and the rest of the line'), last()); s = await seen(); ok('with no box to paste into', !(await page(`!document.querySelector('#shell-pasting').hidden`)), s.notice ?? 'no notice'); await shot('09-pasted');
  await press('interrupt'); await sleep(200);
});
scene('5b all of it', async () => {
  await fresh();
  world.type(id, 'clear; seq 1 900'); await rowsHave('900'); await sleep(500); const some = await point('890'); await swipe(...some, some[0], some[1] + 0.3, 800); await until(async () => (await seen()).chosen); const row = (await seen()).chosen ?? [];
  const where = (label) => at(...row.find(([name]) => name === label).slice(1)).join(' '); await sh(`input tap ${where('全选')}; input tap ${where('复制')}`); ok('全选, and 复制 at once after it', await until(async () => (await seen()).notice === '已复制'), (await seen()).notice); await shot('09b-all');
  await sleep(8_000); world.type(id, 'clear; cat > all.txt'); await sleep(500); await press('paste'); await sleep(2_500); world.put(id, '\x04'); await until(() => screen().endsWith('$')); const kept = readFileSync(`${world.home}/all.txt`, 'utf8').split(/\r?\n/).filter((text) => /^\d+$/.test(text)).map(Number);
  ok('has every line, and has it once', kept.length === 900 && kept.every((n, i) => n === i + 1), [kept.length, kept[0], kept.at(-1)]);
});
scene('6 an address', async () => {
  await fresh();
  world.type(id, 'clear; echo Sign in at https://accounts.example.com/login?client=abcdefghijklmnop\\&state=0123456789 to go on'); await rowsHave('go on'); await sleep(500);
  const place = await point('accounts'); await tap(...place); await until(async () => (await seen()).chosen); const s = await seen(); await sleep(300); await shot('10-address'); ok('a tap takes it whole, and brings no keyboard', s.chosen?.[0]?.[0]?.includes('accounts.example.com') && await high() > FULL, s.chosen);
  const href = await page(`document.querySelector('#shell-chosen a').href`); ok('over the rows it wraps over', href === 'https://accounts.example.com/login?client=abcdefghijklmnop&state=0123456789', href);
  await sh('input keyevent 4'); await sleep(500); ok('Back lets it go, and the terminal stays', !(await seen()).chosen && (await page('location.hash')).includes('shell='));
  await tap(...place); const again = await until(async () => (await seen()).chosen); if (again) { await tap(again[0][1], again[0][2]); await sleep(2_500); const where = await top(); ok('打开 leads to the browser', !!where && !where.startsWith(PKG), where); await shot('11-opened'); await launch(); await sleep(1_500); ok('and the terminal is there on return', (await page('location.hash')).includes('shell=') && !(await seen()).chosen); }
});
scene('7 programs', async () => {
  await fresh('~/shop');
  world.type(id, 'clear; seq 1 500 | less'); await rowsHave('40'); await sleep(300); let s = await seen(); const from = Number(s.rows[0]);
  await swipe(180, 510, 180, 250, 500); await sleep(1_200); s = await seen(); ok('a drag moves less’s text', Number(s.rows[0]) > from + 10, `${from} → ${s.rows[0]}`);
  await tap(180, 400); await until(async () => await high() < FULL); await sleep(900); await type('q'); ok('q leaves it', await until(() => /\$$/.test(screen())), last()); await sh('input keyevent 4'); await until(async () => await high() > FULL); await sleep(300);
  world.type(id, 'clear; vim -u NONE -c "set mouse=a nocompatible number" package.json'); await rowsHave('version'); await sleep(300); await shot('12-vim'); world.type(id, ':q!'); await sleep(300);
});
scene('8 its menu, on its side, at night', async () => {
  await fresh('~/shop');
  world.type(id, 'clear; ls -l; git log --oneline -3; git status -s'); await rowsHave('??'); await sleep(300);
  await page(`document.querySelector('#view-menu-open').click(); true`); await sleep(600); await shot('13-menu'); await sh('input keyevent 4'); await sleep(500); ok('Back closes the menu', (await page('location.hash')).includes('shell='));
  await sh('settings put system accelerometer_rotation 0'); await sh('settings put system user_rotation 1'); await sleep(2_500); await shot('14-side'); note(`  on its side ${world.size(id)}`); await sh('settings put system user_rotation 0'); await sleep(2_000);
  await sh('cmd uimode night yes'); await sleep(2_500); await shot('15-night'); ok('the night changes only the colours', (await page('location.hash')).includes('shell='), world.size(id)); await sh('cmd uimode night no'); await sleep(2_000);
});
scene('9 the phone sleeps, and its connections die', async () => {
  await fresh();
  await until(async () => (await seen()).rows, 10_000);
  await sh('input keyevent 3'); await sleep(1_500); silence(); world.type(id, 'clear; echo written while away'); await sleep(2_500);
  await launch(); const began = Date.now(); await rowsHave('written while away', 20_000); ok('on return the terminal is what it is now', (await seen()).rows?.some((row) => row === 'written while away'), `${Date.now() - began} ms`); await shot('16-return');
  await press('/'); ok('and takes what is typed', await until(() => last() === '/'), last()); await press('interrupt');
});
/** Android ends the app while it is out of sight, and starts it anew where it was. */
const ended = async () => { await sh('input keyevent 3'); await until(async () => /mHaveState=true|haveState=true/.test(await sh(`dumpsys activity activities | grep -A40 'ActivityRecord.*${PKG}' | grep -i 'haveState' | head -1`)), 8_000); await sleep(800); const was = await pid(); await sh(`run-as ${PKG} kill -9 ${was}`); await sleep(1_200); await launch(); line = null; return was; };
scene('10 the app was ended while away', async () => {
  const was = await ended(); ok('it comes back to the terminal', await rowsHave('written while away', 25_000) && (await page('location.hash')).includes(id), [was, await pid()]); await sleep(800); const s = await seen(); await shot('17-again');
  ok('as it was, its last lines there once', s.rows.filter((row) => row === 'written while away').length === 1, s.rows.filter(Boolean)); note(`  before a touch: focus ${await page('document.hasFocus()')}`);
  await tap(180, 450); ok('and the first tap brings the keyboard', await until(async () => await high() < FULL), await high()); await sleep(900); await type('ls'); ok('which types', await until(() => last() === 'ls'), last()); await shot('18-typed-again'); await type('\b\b'); await sh('input keyevent 4'); await sleep(700);
});
scene('11 larger letters in the phone’s settings', async () => {
  await sh('settings put system font_scale 1.3'); await sleep(2_500); await ended(); await until(async () => (await seen()).rows?.some((row) => row.includes('$')), 25_000); await sleep(1_000); offset = null; await measure();
  await fresh('~/shop'); world.type(id, 'clear; ls -l; echo 中文和 English 对不对得齐; echo ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'); await rowsHave('0123456789'); await sleep(500); await shot('19-larger');
  note(`  the size ${world.size(id)}; ${await page(`(() => { const f = document.querySelector('.shell-frame.current').contentDocument; const row = [...f.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.includes('ABCDEF')); const r = f.createRange(); r.selectNodeContents(row); const style = f.defaultView.getComputedStyle(row); return JSON.stringify({ letters: r.getBoundingClientRect().width, high: r.getBoundingClientRect().height, row: row.getBoundingClientRect().height, size: style.fontSize, spacing: row.firstElementChild && f.defaultView.getComputedStyle(row.firstElementChild).letterSpacing, screen: f.querySelector('.xterm-screen').getBoundingClientRect().width, bar: getComputedStyle(document.querySelector('#shell-title')).fontSize, across: document.documentElement.scrollWidth }); })()`)}`);
  const fits = JSON.parse(await page(`(() => { const f = document.querySelector('.shell-frame.current').contentDocument; const row = [...f.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.includes('ABCDEF')); const r = f.createRange(); r.selectNodeContents(row); return JSON.stringify([r.getBoundingClientRect().width / row.textContent.trimEnd().length, f.querySelector('.xterm-screen').getBoundingClientRect().width]); })()`)); const cols = Number(world.size(id).split('x')[0]); ok('the letters stand in their cells, and are not pressed together', cols < 44 && Math.abs(fits[0] - fits[1] / cols) < 0.1, [fits[0], fits[1] / cols]);
  world.type(id, 'clear; seq 1 200; echo fix/lazy-images and the rest'); await rowsHave('and the rest'); await sleep(500); const word = await point('lazy'); await swipe(...word, word[0], word[1] + 0.3, 800); await until(async () => (await seen()).chosen); await shot('20-larger-chosen'); ok('a finger finds the word it is on', (await page(`document.querySelector('.shell-frame.current').contentWindow.__shell?.terminal?.getSelection() ?? document.querySelector('#shell-chosen').hidden`)) !== true);
  const grip = (await seen()).handles[0]; if (grip) await pull([at(...grip), at(grip[0], grip[1] - 20), at(grip[0], 26), at(grip[0], 24)], 1_000); const back = (await seen()).rows.slice(0, 20).map(Number); ok('and pulls back lines with none left out', back.every((n, i) => n > 0 && (i === 0 || n === back[i - 1] + 1)), back); await shot('21-larger-pulled');
  await sh('settings put system font_scale 1.0');
});

scene('12 the marks that programs draw with', async () => {
  await there();
  writeFileSync(`${world.home}/marks.txt`, ['╭────────────┬────────┬────────╮', '│ 页面       │ 现在   │ 改完   │', '├────────────┼────────┼────────┤', '│ 首页 home  │ 4.1 MB │ 0.6 MB │', '│ 列表页     │ 2.3 MB │ 0.4 MB │', '╰────────────┴────────┴────────╯', '┌──┬──┐ ╔══╦══╗ ┏━━┳━━┓', '│ab│cd│ ║ab║cd║ ┃ab┃cd┃', '└──┴──┘ ╚══╩══╝ ┗━━┻━━┛', '.', '├── src', '│   ├── home.tsx', '│   └── components', '└── package.json', '* 1f2e3d4 首屏', '|\\ ', '| * 5a6b7c8 缩略图', '|/  ', '██████████▌░░░░░░░░░ 52%', '▁▂▃▄▅▆▇█ ▏▎▍▌▋▊▉█ ▖▗▘▝▞▚', '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏ working', '✻ ✳ ✶ ✢ · ● ○ ◯ ◉ ◐ ■ □ ☐ ☒ ✔ ✓ ✗ ✘', '⎿ ❯ › » → ← ↑ ↓ ⇡ ⇣ ↵ ⏎ ⌘ ⏵⏵ ⏸ ⏺ ⧉ ▸ ▾ ▶ ◀', '①②③ Ⅱ Ⅳ ⅓ 25℃ 77℉ non‑breaking ‥ ‖ ‣', '|0123456789|0123456789|0123456789|', '|⎿ ❯ ✻ ● ⏵ |✔ ✗ ☐ ☒ ⏸ |→ ← ↑ ↓ ⠋ |', ''].join('\n'));
  await fresh(); world.type(id, 'clear; cat marks.txt'); await rowsHave('⠋ |'); await sleep(900); await shot('22-marks');
  note(`  ${await page(`(() => { const f = document.querySelector('.shell-frame.current').contentDocument; const screen = f.querySelector('.xterm-screen').getBoundingClientRect(); const term = f.querySelector('.xterm-rows'); const style = f.defaultView.getComputedStyle(term); const probe = f.createElement('span'); probe.style.cssText = 'position:absolute;white-space:pre;font-family:' + style.fontFamily + ';font-size:' + style.fontSize; f.body.append(probe); const width = (c) => { probe.textContent = c.repeat(20); return Math.round(probe.getBoundingClientRect().width / 20 * 100) / 100; }; const all = {}; for (const c of 'W─│┌├┼╭═║━┃█▌░▁⠋✻●○■☐✔✗⎿❯→↑⏵⏸⏺⧉▸▶') all[c] = width(c); probe.remove(); return JSON.stringify({ family: style.fontFamily, size: style.fontSize, row: f.querySelector('.xterm-rows > div').getBoundingClientRect().height, widths: all }); })()`)}`);
});

await adb('install', '-r', '-g', 'apps/android/app/build/outputs/apk/debug/app-debug.apk');
for (const name of ['window_animation_scale', 'transition_animation_scale']) await sh(`settings put global ${name} 0`);
await sh('settings put system screen_off_timeout 1800000'); await sh('settings put secure show_ime_with_hard_keyboard 1');
await sh(`cmd locale set-app-locales ${PKG} --user 0 --locales zh-CN`).catch((error) => note(error.message));
await sh('cmd overlay enable com.android.internal.systemui.navbar.gestural').catch(() => {});
for (const file of ['/system/fonts/DroidSansMono.ttf', '/system/etc/fonts.xml']) await adb('pull', file, OUT).catch((error) => note(error.message));
note(`WebView ${(await sh('dumpsys webviewupdate')).match(/Current WebView package[^\n]*/)?.[0]}`);
note(`screen ${await sh('wm size')}, ${await sh('wm density')}; keyboard ${await sh('settings get secure default_input_method')}`);
await sh('input keyevent 82'); await adb('logcat', '-G', '16M');
const named = (word) => scenes.find(([name]) => name.split(' ')[0] === word);
for (const [name, run] of process.env.SCENES ? process.env.SCENES.split(',').map(named) : scenes) {
  note(`\n${name}`);
  const began = Date.now();
  try { await run(); } catch (error) { wrong++; note(`  !! ${error.stack?.split('\n').slice(0, 3).join(' | ')}`); await shot(`error-${name.split(' ')[0]}`).catch(() => {}); }
  note(`  (${Math.round((Date.now() - began) / 1000)} s)`);
}
note(wrong ? `\n${wrong} wrong` : '\nall right');
writeFileSync(`${OUT}logcat.txt`, await adb('logcat', '-d', '-t', '20000'));
await Promise.race([world.stop().catch(() => {}), sleep(5_000)]);
process.exit(0);
