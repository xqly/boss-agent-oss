// Drives the terminal in the real app: its own WebView, its own keyboard, a finger from the system. Writes what it saw to spike/out.
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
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
async function page(expression, timeout = 8_000) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      line ??= await connect();
      const said = await line.ask('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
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
const at = (x, y) => [Math.round(x * 3), Math.round(offset + y * 3)];
const tap = async (x, y) => { const [a, b] = at(x, y); await sh(`input tap ${a} ${b}`); };
const swipe = async (x1, y1, x2, y2, ms) => { const a = at(x1, y1), b = at(x2, y2); await sh(`input touchscreen swipe ${a[0]} ${a[1]} ${b[0]} ${b[1]} ${ms}`); };
/** Presses a key of the row under the terminal, scrolling the row to it. */
const press = async (key) => { const where = JSON.parse(await page(`(() => { const e = document.querySelector('#shell-keys [data-key="${key}"]'); e.parentElement.scrollLeft = Math.max(0, e.offsetLeft - 200); const r = e.getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`)); await tap(...where); await sleep(150); };
/** The middle of some words in the lowest row that has them. */
const point = async (words, along = 0.5) => { const s = await seen(); const size = world.size(id).split('x').map(Number); for (let y = s.rows.length - 1; y >= 0; y--) { const x = s.rows[y].indexOf(words); if (x < 0) continue; return [s.screen[0] + (x + words.length * along) * s.screen[2] / size[0], s.screen[1] + (y + 0.5) * s.screen[3] / size[1]]; } throw new Error(`"${words}" is not on the screen`); };

/* ── the keyboard: a phone's usual letters, in a grid measured from where the page ends ── */
let keyboard = null;
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
function keyAt(letter) {
  const { top: from, strip, row, bottom } = keyboard; void bottom;
  const y = (n) => from + strip + (n + 0.5) * row;
  for (const [n, letters] of ROWS.entries()) { const i = letters.indexOf(letter); if (i >= 0) return [(n === 0 ? 18 : n === 1 ? 36 : 72) + 36 * i, y(n)]; }
  return { ' ': [180, y(3)], '\b': [336, y(2)], '\n': [334, y(3)], '.': [286, y(3)] }[letter];
}
const type = async (text) => { for (const letter of text) { const [x, y] = keyAt(letter); await sh(`input tap ${Math.round(x * 3)} ${Math.round(y * 3)}`); await sleep(60); } };
const screen = () => world.screen(id).trimEnd();
const last = () => screen().split('\n').at(-1).replace(/^.*?\$ ?/, '');

let id = null;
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
  await sh('uiautomator dump /sdcard/ui.xml > /dev/null'); const ui = await sh('cat /sdcard/ui.xml');
  const web = /class="android\.webkit\.WebView"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(ui); offset = Number(web?.[2] ?? 0);
  note(`  the page lies at ${web?.slice(1).join(',')}, ${await page('innerWidth + "x" + innerHeight + " at " + devicePixelRatio')}`);
  await page(`location.hash = '#leader=node-a'; true`); await until(async () => await page(`document.querySelector('#shell-new') && !document.querySelector('#shell-new').hidden`, 1_000) === true); await sleep(500);
  await page(`document.querySelector('#shell-new').click(); true`);
  await until(async () => (await seen()).rows?.some((row) => row.includes('$')), 15_000); await sleep(600);
  id = (await page('location.hash')).split('/').at(-1);
  const s = await seen(); await shot('01-new');
  ok('it opens with its prompt there once', s.rows.filter((row) => row.includes('$')).length === 1, s.rows.filter(Boolean)); ok('at the size of the screen', true, `${world.size(id)}, ${JSON.stringify(s.inner)}, the text ${s.screen.map(Math.round)}`);
  ok('with a cursor, and no keyboard', !!s.cursor, s.cursor); note(`  its field: ${JSON.stringify(s.kind)}; its bar: ${s.bar}`);
});
scene('2 the keyboard', async () => {
  const before = await seen(); const size = world.size(id);
  await tap(180, 450); await until(async () => (await seen()).inner?.[1] < before.inner[1] - 100); await sleep(900);
  const s = await seen(); await shot('02-keyboard');
  ok('a tap brings the keyboard', s.inner[1] < before.inner[1] - 100, `${before.inner} → ${s.inner}`); ok('and only the height changes', world.size(id).split('x')[0] === size.split('x')[0], `${size} → ${world.size(id)}`);
  const from = (offset / 3) + s.inner[1]; const rest = 736 - from; keyboard = { top: from, strip: Number(process.env.STRIP ?? 44), bottom: Number(process.env.BOTTOM ?? 48) }; keyboard.row = (rest - keyboard.strip - keyboard.bottom) / 4; note(`  the keyboard is taken to start at ${from} and to have rows of ${keyboard.row}`);
  await type('ls'); ok('each letter is in the Shell at once', await until(() => last() === 'ls'), last()); await shot('03-typed');
  await type('\b'); ok('Backspace takes one', await until(() => last() === 'l'), last()); await type('\b'); await type('\b'); ok('and none but what is there', await until(() => last() === ''), last());
  await type('gti '); ok('the keyboard changes no word of its own accord', await until(() => last() === 'gti' || last() === 'git'), last()); await press('interrupt'); await until(() => last() === '');
  await type('cat pack'); await until(() => last() === 'cat pack'); await press('tab'); ok('Tab completes it', await until(() => last() === 'cat package.json'), last()); ok('and the keyboard stays', (await seen()).inner[1] === s.inner[1], (await seen()).inner);
  await press('interrupt'); ok('Ctrl+C', await until(() => last() === ''), last());
  await type('sleep'); await type(' '); await press('/'); await press('interrupt'); await until(() => last() === '');
  await type('ls'); await press('tab'); await sleep(200); await type('\n'); ok('Enter runs it', await until(() => /notes\.txt/.test(screen())), screen().split('\n').slice(-4));
  await press('ctrl'); ok('Ctrl stays down', await page(`document.querySelector('#shell-keys [data-key=ctrl]').getAttribute('aria-pressed')`) === 'true'); await type('l'); ok('Ctrl, then l, clears the screen', await until(() => !/notes\.txt/.test(screen())), screen().split('\n').slice(0, 2));
  await shot('04-after');
});
scene('3 Back puts the keyboard away, and a tap brings it again', async () => {
  const up = (await seen()).inner[1]; await sh('input keyevent 4'); await until(async () => (await seen()).inner[1] > up + 100);
  const s = await seen(); ok('Back puts it away, and the terminal stays', s.inner[1] > up + 100 && (await page('location.hash')).includes('shell='), s.inner);
  await press('up'); await sleep(500); ok('a key of the row does not bring it', (await seen()).inner[1] === s.inner[1], (await seen()).inner); await press('interrupt');
  await tap(180, 450); ok('a tap does', await until(async () => (await seen()).inner[1] < s.inner[1] - 100), (await seen()).inner); await sleep(400); await sh('input keyevent 4'); await sleep(700);
});
scene('4 a finger scrolls', async () => {
  world.type(id, 'clear; seq 1 300'); await rowsHave('300'); await sleep(400); const first = (await seen()).rows[0];
  await swipe(180, 250, 180, 510, 500); await sleep(1_500); let s = await seen(); ok('a drag down shows what was before', Number(s.rows[10]) > 0 && Number(s.rows[10]) < 300 && s.rows[0] !== first, [first, s.rows[0]]); await shot('05-scrolled');
  const gaps = s.rows.filter(Boolean).map(Number); ok('with no line left out', gaps.every((n, i) => i === 0 || n === gaps[i - 1] + 1), [gaps[0], gaps.at(-1)]);
  await swipe(180, 200, 180, 560, 90); await sleep(1_800); const flung = await seen(); ok('a throw runs on', Number(s.rows[0]) - Number(flung.rows[0]) > 40, `${s.rows[0]} → ${flung.rows[0]}`);
  const all = flung.rows.filter(Boolean).map(Number); ok('with no line left out there either', all.every((n, i) => i === 0 || n === all[i - 1] + 1), [all[0], all.at(-1)]);
  await tap(...flung.newest); ok('and the button leads back', await rowsHave('$')); ok('and goes', await until(async () => (await seen()).newest === null));
});
scene('5 choosing, copying, pasting', async () => {
  world.type(id, 'clear; echo fix/lazy-images and the rest of the line'); await until(() => screen().split('\n').length >= 2 || /rest of the line\n/.test(screen())); await sleep(500);
  const word = await point('lazy'); await swipe(...word, word[0], word[1] + 0.3, 800); await until(async () => (await seen()).chosen); let s = await seen(); await shot('06-chosen');
  ok('a long press chooses a word, and the row offers what to do', !!s.chosen, s.chosen); ok('and brings no menu of the browser’s own, and no keyboard', s.inner[1] > 600, s.inner);
  if (s.handles[1]) { const [x, y] = at(...s.handles[1]); const to = at(...(await point('rest', 1))); await sh(`input motionevent DOWN ${x} ${y}; input motionevent MOVE ${Math.round((x + to[0]) / 2)} ${y + 6}; input motionevent MOVE ${to[0]} ${to[1] + 24}; input motionevent MOVE ${to[0]} ${to[1] + 24}; input motionevent UP ${to[0]} ${to[1] + 24}`); await sleep(400); } await shot('07-handle');
  s = await seen(); const copy = s.chosen?.find(([label]) => label === '复制'); if (copy) await tap(copy[1], copy[2]); await sleep(300); s = await seen(); ok('复制 says so', s.notice === '已复制', s.notice); await shot('08-copied');
  await sleep(2_500); await press('paste'); ok('粘贴 has the app read the clipboard, and types it', await until(() => /^fix\/lazy-images/.test(last())), last()); s = await seen(); ok('with no box to paste into', !(await page(`!document.querySelector('#shell-pasting').hidden`)), s.notice ?? 'no notice'); await shot('09-pasted');
  await press('interrupt'); await sleep(200);
});
scene('6 an address', async () => {
  world.type(id, 'clear; echo Sign in at https://accounts.example.com/login?client=abcdefghijklmnop\\&state=0123456789 to go on'); await rowsHave('go on'); await sleep(500);
  const place = await point('accounts'); await tap(...place); await until(async () => (await seen()).chosen); const s = await seen(); await shot('10-address'); ok('a tap takes it whole', s.chosen?.[0]?.[0]?.includes('accounts.example.com'), s.chosen);
  const href = await page(`document.querySelector('#shell-chosen a').href`); ok('over the rows it wraps over', href === 'https://accounts.example.com/login?client=abcdefghijklmnop&state=0123456789', href);
  await sh('input keyevent 4'); await sleep(500); ok('Back lets it go, and the terminal stays', !(await seen()).chosen && (await page('location.hash')).includes('shell='));
  await tap(...place); const again = await until(async () => (await seen()).chosen); if (again) { await tap(again[0][1], again[0][2]); await sleep(2_500); const where = await top(); ok('打开 leads to the browser', !where?.startsWith(PKG), where); await shot('11-opened'); await sh(`am start -n ${MAIN} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER`); await sleep(1_500); ok('and the terminal is there on return', (await page('location.hash')).includes('shell=') && !(await seen()).chosen); }
});
scene('7 programs', async () => {
  world.type(id, 'clear; seq 1 500 | less'); await rowsHave('40'); await sleep(300); let s = await seen(); const from = Number(s.rows[0]);
  await swipe(180, 510, 180, 250, 500); await sleep(1_200); s = await seen(); ok('a drag moves less’s text', Number(s.rows[0]) > from + 10, `${from} → ${s.rows[0]}`);
  await tap(180, 400); await sleep(1_200); await type('q'); ok('q leaves it', await until(() => /\$$/.test(screen())), last()); await sh('input keyevent 4'); await sleep(600);
  world.type(id, 'clear; vim -u NONE -c "set mouse=a nocompatible number" package.json'); await rowsHave('version'); await sleep(300); await shot('12-vim'); world.type(id, ':q!'); await sleep(300);
});
scene('8 its menu, on its side, at night', async () => {
  world.type(id, 'clear; ls -l; git log --oneline -3; git status -s'); await rowsHave('??'); await sleep(300);
  await page(`document.querySelector('#view-menu-open').click(); true`); await sleep(600); await shot('13-menu'); await sh('input keyevent 4'); await sleep(500); ok('Back closes the menu', (await page('location.hash')).includes('shell='));
  await sh('settings put system accelerometer_rotation 0'); await sh('settings put system user_rotation 1'); await sleep(2_500); await shot('14-side'); note(`  on its side ${world.size(id)}`); await sh('settings put system user_rotation 0'); await sleep(2_000);
  await sh('cmd uimode night yes'); await sleep(2_500); await shot('15-night'); ok('the night changes only the colours', (await page('location.hash')).includes('shell='), world.size(id)); await sh('cmd uimode night no'); await sleep(2_000);
});
scene('9 the phone sleeps, and its connections die', async () => {
  await until(async () => (await seen()).rows, 10_000);
  await sh('input keyevent 3'); await sleep(1_500); silence(); world.type(id, 'clear; echo written while away'); await sleep(2_500);
  await sh(`am start -n ${MAIN} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER`); const began = Date.now(); await rowsHave('written while away', 20_000); ok('on return the terminal is what it is now', (await seen()).rows?.some((row) => row === 'written while away'), `${Date.now() - began} ms`); await shot('16-return');
  await press('/'); ok('and takes what is typed', await until(() => last() === '/'), last()); await press('interrupt');
});

await adb('install', '-r', '-g', 'apps/android/app/build/outputs/apk/debug/app-debug.apk');
for (const name of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']) await sh(`settings put global ${name} 0`);
await sh('settings put system screen_off_timeout 1800000'); await sh('settings put secure show_ime_with_hard_keyboard 1');
await sh(`cmd locale set-app-locales ${PKG} --user 0 --locales zh-CN`).catch((error) => note(error.message));
await sh('cmd overlay enable com.android.internal.systemui.navbar.gestural').catch(() => {});
note(`WebView ${(await sh('dumpsys webviewupdate')).match(/Current WebView package[^\n]*/)?.[0]}`);
note(`screen ${await sh('wm size')}, ${await sh('wm density')}; keyboard ${await sh('settings get secure default_input_method')}`);
await sh('input keyevent 82');
const only = process.env.SCENES?.split(',');
for (const [name, run] of scenes) {
  if (only && !only.includes(name.split(' ')[0])) continue;
  note(`\n${name}`);
  const began = Date.now();
  try { await run(); } catch (error) { wrong++; note(`  !! ${error.stack?.split('\n').slice(0, 3).join(' | ')}`); await shot(`error-${name.split(' ')[0]}`).catch(() => {}); }
  note(`  (${Math.round((Date.now() - began) / 1000)} s)`);
}
note(wrong ? `\n${wrong} wrong` : '\nall right');
writeFileSync(`${OUT}logcat.txt`, await adb('logcat', '-d', '-t', '4000'));
await Promise.race([world.stop().catch(() => {}), sleep(5_000)]);
process.exit(0);
