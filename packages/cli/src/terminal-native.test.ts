import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { it } from 'node:test';
import { ClaudeTerminalHost, terminalRoot } from '@boss/agent-claude';
import { shellQuote, resolveHookEntry } from './hook-command.js';

it('recognizes the pinned native Claude empty input without contacting a paid provider', { skip: process.platform !== 'linux' }, async (t) => {
  const version = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (version.status !== 0 || !version.stdout.includes('2.1.316')) { t.skip('Claude Code 2.1.316 is not installed'); return; }
  const located = spawnSync('which', ['claude'], { encoding: 'utf8' });
  const bin = located.stdout.trim();
  const root = mkdtempSync(join(tmpdir(), 'pn-'));
  assert.equal(spawnSync('git', ['init', root], { stdio: 'ignore' }).status, 0);
  const nativeHome = join(root, 'native'); mkdirSync(nativeHome, { mode: 0o700 });
  const id = randomUUID();
  const apiCalls: string[] = [];
  const bodies: string[] = [];
  const api = createServer((req, res) => {
    apiCalls.push(req.url ?? '');
    const parts: Buffer[] = [];
    req.on('data', (part) => parts.push(part));
    req.on('end', () => { bodies.push(Buffer.concat(parts).toString('utf8')); res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":{"type":"overloaded_error","message":"local fixture only"}}'); });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => api.close(() => resolve())));
  const url = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  // No real credentials or hooks are copied; every provider call is fenced to
  // this local rejecting server. No prompt is submitted in this screen probe.
  writeFileSync(join(nativeHome, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: 'local-fixture', ANTHROPIC_API_KEY: '', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } }), { mode: 0o600 });
  writeFileSync(join(nativeHome, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, installMethod: 'test', autoUpdates: false, projects: { [root]: { hasTrustDialogAccepted: true, allowedTools: [], history: [] } } }), { mode: 0o600 });
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ home: root, socketPath: join(root, 'd'), databasePath: join(root, 'g.db'), projects: [], connector: { kind: 'none' } }));
  const host = new ClaudeTerminalHost(terminalRoot(join(root, 'd'))); mkdirSync(host.root, { mode: 0o700 });
  const tmuxConfig = join(root, 'tmux.conf'); writeFileSync(tmuxConfig, 'set -g exit-empty off\nset -g remain-on-exit on\n');
  const server = spawn('tmux', ['-D', '-S', host.socket, '-f', tmuxConfig], { stdio: 'ignore' });
  t.after(() => { try { host.command(['kill-server']); } catch { /* Exited. */ } server.kill('SIGTERM'); });
  for (let at = 0; at < 100 && !host.server(); at++) await delay(20);
  assert.ok(host.server());
  const cli = fileURLToPath(new URL('./main.js', import.meta.url));
  host.store.write({ id, nativeId: id, pane: null, server: host.server(), cwd: root, bin, args: ['--session-id', id], node: process.execPath, entry: cli, config,
    hook: [resolveHookEntry(), '--owner=boss', '--agent=claude', '--turns', `--socket=${join(root, 'd')}`, `--audit=${join(root, 'audit')}`],
    env: { ...Object.fromEntries(Object.entries(process.env).filter((row): row is [string, string] => row[1] !== undefined)), CLAUDE_CONFIG_DIR: nativeHome,
      ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: 'local-fixture', ANTHROPIC_API_KEY: '', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    input: { owner: 'remote', generation: 0, pending: false, attention: false }, state: 'starting', exit: null, transcript: null, deliveries: [], createdAt: Date.now(),
  });
  const command = [process.execPath, cli, 'terminal', 'exec', '--config', config, '--', id].map(shellQuote).join(' ');
  const pane = host.command(['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'boss-' + id, '-x', '100', '-y', '30', command]).trim();
  await host.store.locked(id, (row) => { row.pane = pane; host.command(['set-option', '-p', '-t', pane, '@boss_host', id]); });
  let screen = '';
  let ready = false;
  let declinedImports = false;
  for (let at = 0; at < 180; at++) {
    await delay(100);
    screen = host.command(['capture-pane', '-p', '-e', '-t', pane]);
    if (!declinedImports && screen.includes('Allow external CLAUDE.md file imports?') && screen.includes('No, disable external imports')) {
      assert.equal(host.ready(host.store.read(id)!), false, 'a setup dialog must not accept a remote prompt');
      // This is a negative answer in the isolated fixture's own trust store.
      // Production never answers this dialog on the Operator's behalf.
      await delay(800);
      host.command(['send-keys', '-t', pane, 'Enter']);
      declinedImports = true;
      continue;
    }
    if (host.ready(host.store.read(id)!)) { ready = true; break; }
  }
  const final = host.store.read(id);
  assert.equal(ready, true, screen + '\n' + JSON.stringify({ state: final?.state, exit: final?.exit, pid: final?.pid, pidStart: final?.pidStart, live: final && host.live(final) }));
  assert.equal(apiCalls.some((url) => url.includes('/messages')), false, 'the screen probe must not run a model Turn');
  // Now verify the real terminal's multiline paste and input hook against the
  // local rejecting endpoint. No paid provider is reachable with these credentials.
  const prompt = 'native 中文\nsecond line $literal';
  assert.equal(await host.submit(id, prompt, 'native-input-probe'), true);
  for (let at = 0; at < 100 && !bodies.some((body) => body.includes('native')); at++) await delay(100);
  assert.equal(host.delivery(id, 'native-input-probe'), 'accepted');
  const messages = bodies.flatMap((body) => { try { return JSON.parse(body).messages ?? []; } catch { return []; } });
  assert.ok(messages.some((message: any) => typeof message.content === 'string' ? message.content.includes(prompt)
    : Array.isArray(message.content) && message.content.some((part: any) => typeof part.text === 'string' && part.text.includes(prompt))), 'the native provider request must contain exactly the submitted multiline text');
});
