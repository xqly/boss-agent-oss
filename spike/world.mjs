// A real HQ and one Leader with real terminals (tmux), for looking at the terminal page. Nothing here touches the installed services:
// its own tmux server, its own home folder, its own port. ROOT = the checkout whose built code and page are used.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const WEB = process.env.WEB ?? join(ROOT, 'packages/hub/web');
const from = (path) => import(pathToFileURL(join(ROOT, path)).href);
const H = await from('packages/hub/dist/test-harness.js');
const { HubStore, HubClient, hubEndpoints } = await from('packages/hub/dist/index.js');
const { createLinkPair, event, silentLogger } = await from('packages/protocol/dist/index.js');
const { ShellHost } = await from('packages/cli/dist/shell-host.js');
const { composeGatewayLink } = await from('packages/cli/dist/start.js');
const { TERMINAL_HOST_OPTIONS } = await from('packages/cli/dist/terminal.js');

mkdirSync(join(here, 'run'), { recursive: true });
const base = mkdtempSync(join(here, 'run', 'w-'));
const home = join(base, 'home'); mkdirSync(home);
const env = { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: base }; for (const key of Object.keys(env)) if (/^(TMUX|BOSS_|CLAUDE)/.test(key)) delete env[key];
// A machine like the Boss's: Ubuntu's own prompt, a project with a branch, some files.
writeFileSync(join(home, '.bashrc'), String.raw`
export HISTFILE=$HOME/.bash_history
alias ls='ls --color=auto'
alias ll='ls -alF'
alias grep='grep --color=auto'
git_branch() { git branch --show-current 2>/dev/null | sed 's/.*/ (&)/'; }
PS1='\[\033[01;32m\]ubuntu@instance-node-a\[\033[00m\]:\[\033[01;34m\]\w\[\033[01;33m\]$(git_branch)\[\033[00m\]\$ '
export LS_COLORS="$(dircolors -b | sed "s/^LS_COLORS='//;s/';$//;q")"
`);
writeFileSync(join(home, '.profile'), '. ~/.bashrc\n');
const shop = join(home, 'shop'); mkdirSync(join(shop, 'src/components/checkout'), { recursive: true }); mkdirSync(join(shop, 'docs'));
const git = (...args) => execFileSync('git', ['-C', shop, '-c', 'user.name=ann', '-c', 'user.email=ann@example.com', ...args], { env, stdio: 'ignore' });
writeFileSync(join(shop, 'package.json'), JSON.stringify({ name: 'shop', version: '1.4.0', scripts: { build: 'node scripts/build.mjs', test: 'node --test' } }, null, 2));
writeFileSync(join(shop, 'README.md'), '# Shop\n\n商店前台。\n'); writeFileSync(join(shop, 'docs/release.md'), '# 上线步骤\n');
writeFileSync(join(shop, 'src/components/checkout/payment-form.tsx'), Array.from({ length: 60 }, (_, i) => `export const line${i} = ${i};`).join('\n'));
writeFileSync(join(shop, 'src/home.tsx'), 'export default function Home() { return null; }\n'); writeFileSync(join(shop, '.gitignore'), 'node_modules\ndist\n');
execFileSync('git', ['init', '-q', '-b', 'main', shop], { env, stdio: 'ignore' }); git('add', '-A'); git('commit', '-qm', 'feat: first version'); git('checkout', '-qb', 'fix/lazy-images');
writeFileSync(join(shop, 'src/home.tsx'), 'export default function Home() {\n  return <img loading="lazy" />;\n}\n'); git('commit', '-qam', 'fix(home): 商品图按需加载，首屏从 4 MB 降到 600 KB'); 
writeFileSync(join(shop, 'src/components/checkout/payment-form.tsx'), 'export const line0 = 1;\n'); writeFileSync(join(shop, 'notes.txt'), '待办\n');

const root = join(base, 't'); mkdirSync(root, { mode: 0o700 });
const config = join(root, 'tmux.conf'); writeFileSync(config, TERMINAL_HOST_OPTIONS.join('\n') + '\n');
const socket = join(root, 'server.sock');
const server = spawn('tmux', ['-D', '-S', socket, '-f', config], { stdio: 'ignore', env });
export const tmux = (...args) => execFileSync('tmux', ['-S', socket, '-N', ...args], { encoding: 'utf8', env, timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] });
for (let i = 0; i < 200; i++) { try { tmux('display-message', '-p', '#{pid}'); break; } catch { await new Promise((r) => setTimeout(r, 25)); } }

const now = Date.now(), MIN = 60_000;
const store = new HubStore(':memory:');
const hub = await H.startHub({ store, port: +(process.env.PORT ?? 0), webRoot: WEB });
const nodeToken = H.enrol(store, 'node-a'); const second = H.enrol(store, 'node-b');
const words = (text, ago) => ({ result_id: '1', at: now - ago, outcome: 'completed', text, duration_ms: 92_000, cost_usd: null });
const sessions = [
  H.sessionSummary('s_1', { state: 'settled', title: '首页加载慢，查一下是哪一步', agent: 'claude', project: 'shop', cwd: shop, created_at: now - 90 * MIN, last_activity_at: now - 5 * MIN, last_turn: words('找到了：商品图没有压缩。', 5 * MIN) }),
  H.sessionSummary('s_2', { state: 'working', title: '给导出功能补上测试', agent: 'codex', project: 'shop', cwd: shop, created_at: now - 50 * MIN, last_activity_at: now - MIN }),
];
const pair = createLinkPair();
pair.daemon.onMessage((c) => {
  if (c.type === 'inventory.query') pair.daemon.send(event({ type: 'inventory.result', request_id: c.request_id, sessions, approvals: [] }));
  else if (c.type === 'sessions.query') pair.daemon.send(event({ type: 'sessions.result', request_id: c.request_id, sessions }));
  else if (c.type === 'history.query') pair.daemon.send(event({ type: 'history.result', request_id: c.request_id, session_id: c.session_id, session: sessions[0], entries: [], truncated: false }));
  else if (c.type === 'node.query') pair.daemon.send(event({ type: 'node.result', request_id: c.request_id, projects: [{ name: 'shop', cwd: shop, agent: 'claude', model: null, routes: [] }, { name: 'docs', cwd: join(shop, 'docs'), agent: 'claude', model: null, routes: [] }], channels: [], errors: [] }));
});
let client = null;
const shells = new ShellHost({ root, enabled: true, logger: silentLogger, shell: '/bin/bash', home, umask: '0022',
  emit: (e) => { if (client?.connected) pair.daemon.send(e); }, bufferedAmount: () => client?.bufferedAmount ?? 0 });
const runtime = {
  get closed() { return pair.upstream.closed; }, close: () => pair.upstream.close(), onClose: (h) => pair.upstream.onClose(h),
  onMessage: (h) => pair.upstream.onMessage(h), send: (c) => pair.upstream.send(c), deliver: (e) => pair.daemon.send(e),
};
client = new HubClient({
  link: composeGatewayLink({ runtime, updater: null, logDirectory: base, shells }),
  config: { url: hub.base, ...hubEndpoints(hub.base, false), token: nodeToken, tokenPath: null, caPath: null, allowInsecure: false },
  logger: silentLogger, version: 'test', localFeatures: ['shell'], onLink: (up) => { if (!up) shells.detachAll(); },
});
await client.start();
for (let i = 0; i < 200 && !hub.server.registry.supports('node-a', 'shell'); i++) await new Promise((r) => setTimeout(r, 25));

/* ── the TLS front the app talks to ── */
const key = (name) => readFileSync(join(here, 'keys', name));
const secure = https.createServer({ key: key('good.key'), cert: key('good.pem') }, (req, res) => {
  const up = http.request({ host: '127.0.0.1', port: hub.port, method: req.method, path: req.url, headers: req.headers }, (from) => { res.writeHead(from.statusCode, from.headers); from.pipe(res); });
  up.on('error', () => res.destroy());
  req.pipe(up);
}).on('upgrade', (req, socket, head) => {
  const up = net.connect(hub.port, '127.0.0.1', () => {
    let text = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) text += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    up.write(`${text}\r\n`);
    if (head.length) up.write(head);
    socket.pipe(up).pipe(socket);
  });
  for (const side of [socket, up]) { side.on('error', () => {}); side.on('close', () => { socket.destroy(); up.destroy(); }); }
}).on('tlsClientError', () => {});
const tls = await new Promise((resolve) => secure.listen(0, '127.0.0.1', () => resolve(secure.address().port)));
const pairs = new Set();
await new Promise((resolve) => net.createServer((socket) => {
  const up = net.connect(tls, '127.0.0.1'); const pair = { quiet: false }; pairs.add(pair);
  for (const [from, to] of [[socket, up], [up, socket]]) {
    from.on('data', (bytes) => { if (!pair.quiet) to.write(bytes); });
    from.on('error', () => {});
    from.on('close', () => { if (!pair.quiet) to.destroy(); });
  }
}).listen(8443, '0.0.0.0', resolve));
/** Every connection there is stops carrying anything, with neither end told, as when a phone sleeps; new ones work. */
export const silence = () => { for (const pair of pairs) pair.quiet = true; };

export const api = async (method, path, body) => {
  const res = await fetch(hub.base + path, { method, headers: { Authorization: `Bearer ${hub.token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: res.status === 204 ? {} : await res.json() };
};
export const world = { base: hub.base, token: hub.token, user: hub.user.id, home, shop, hub, shells, client,
  async open(cwd = shop) { const r = await api('POST', '/api/v1/nodes/node-a/shells', { cwd }); if (r.status !== 201) throw new Error(JSON.stringify(r)); return r.json.shell.shell_id; },
  /** Types into a terminal from the Leader's side, as its owner would. */
  type(id, text) { tmux('send-keys', '-t', `=shell-${id}:`, '-l', text); tmux('send-keys', '-t', `=shell-${id}:`, 'Enter'); },
  /** Starts the Shell in it anew. */
  again(id) { tmux('respawn-pane', '-k', '-t', `=shell-${id}:`); },
  /** The same, without Enter. */
  put(id, text) { tmux('send-keys', '-t', `=shell-${id}:`, '-l', text); },
  screen: (id) => tmux('capture-pane', '-p', '-J', '-t', `=shell-${id}:`),
  size: (id) => tmux('display-message', '-p', '-t', `=shell-${id}:`, '#{window_width}x#{window_height}').trim(),
  async stop() { await shells.stop(); await client.stop(); await hub.stop(); store.close(); try { tmux('kill-server'); } catch {} server.kill('SIGTERM'); rmSync(base, { recursive: true, force: true }); } };
if (process.argv[1] === fileURLToPath(import.meta.url)) { console.log(JSON.stringify({ base: world.base, token: world.token, user: world.user })); process.on('SIGTERM', () => world.stop().then(() => process.exit())); process.on('SIGINT', () => world.stop().then(() => process.exit())); setInterval(() => {}, 1e6); }
