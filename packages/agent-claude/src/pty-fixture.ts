import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A real terminal process and real hook subprocesses, with no model or credentials. */
export function writePtyFixture(root: string) {
  const bin = join(root, 'interactive-agent.cjs');
  const recordPath = join(root, 'records.jsonl');
  const hook = fileURLToPath(new URL('../../hook/dist/main.js', import.meta.url));
  const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
  writeFileSync(bin, SCRIPT);
  chmodSync(bin, 0o755);
  return {
    bin, recordPath, runtimeDir: join(root, 'pty'),
    hookCommand: `${quote(process.execPath)} ${quote(hook)} --owner=boss --socket=${quote(join(root, 'unused.sock'))} --audit=${quote(join(root, 'hook-audit.log'))}`,
    env: { PTY_FIXTURE_LOG: recordPath, PTY_FIXTURE_TRANSCRIPT: join(root, 'transcript.jsonl'), CLAUDE_CONFIG_DIR: join(root, 'claude-config'),
      PTY_FIXTURE_HOOK_PATH: hook, PTY_FIXTURE_HOOK_ARGS: JSON.stringify(['--owner=boss', `--socket=${join(root, 'unused.sock')}`, `--audit=${join(root, 'hook-audit.log')}`, '--agent=claude', '--turns']) },
    expireRequest: () => writeFileSync(join(root, 'transcript.jsonl.expire'), ''),
    finishBackground: () => writeFileSync(join(root, 'transcript.jsonl.continue'), ''),
    records: () => {
      try { return readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>); }
      catch { return []; }
    },
  };
}

const SCRIPT = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
const settings = JSON.parse(value('--settings'));
const id = value(args.includes('--resume') ? '--resume' : '--session-id');
const log = (record) => fs.appendFileSync(process.env.PTY_FIXTURE_LOG, JSON.stringify(record) + '\n');
const transcript = process.env.PTY_FIXTURE_TRANSCRIPT;
log({ type: 'start', args, pid: process.pid, stdin: process.stdin.isTTY, stdout: process.stdout.isTTY, socket: process.env.BOSS_PTY_SOCKET });
if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(91);
if (process.env.PTY_FIXTURE_START_FAIL) process.exit(9);
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write('\x1b[?2004h');
let number = 0;
let messageNumber = 0;
let draft = '';
let input = '';
let busy = false;
let interrupted = false;
let hanging = false;
// A prompt the model has not answered yet: an Esc gives it back to the box.
let unanswered = null;
let background = null;
// A message Claude Code holds in its queue while it compacts the conversation.
let queued = null;
let dialog = process.env.PTY_FIXTURE_DIALOG || null;
const trustFirst = dialog === 'trust-yes-first' || dialog === 'trust-selected';
const noTrust = { 'trust-backstop': 'No, continue without these permissions', 'trust-repository': 'No, continue without its permissions' }[dialog] ?? 'No, exit';
// Claude Code 2.1.355 asks in other words, and names what a Yes covers: the repository when
// the folder is part of one, and the home folder with it when that is where the repository is.
const covers = { 'trust-reworded': 'this folder', 'trust-repository': 'this repository', 'trust-home': 'this repository and my home folder' }[dialog];
const yesTrust = 'Yes, I trust ' + (covers ?? 'this folder');
const trustOptions = trustFirst ? [yesTrust, noTrust] : [noTrust, yesTrust];
let selection = dialog === 'trust-selected' ? 0 : trustOptions.indexOf(noTrust);
let selectionChangedAt = 0;
let rendered = false;
const hooks = new Set();
// Claude Code's message box between two rules, drawn only when a test reads the screen.
const renderBox = () => {
  if (!process.env.PTY_FIXTURE_BOX || dialog) return;
  const rule = '─'.repeat(60);
  process.stdout.write('\x1b[2J\x1b[H' + rule + '\r\n❯ ' + draft + '\r\n' + rule + '\r\n  ⏵⏵ fixture\r\n');
};
let enterDropped = 0;
// Claude Code reads each pasted line that is nothing but a picture's path, then stands its
// mark in the box ahead of the words. An Enter that arrives while it reads is lost.
let reading = 0;
let pictures = 0;
// Claude Code drops the invisible characters of a paste, such as a zero-width space, and
// composes its accents. A bidi control among them holds the next Enter for a review.
let review = false;
function paste(text) {
  if (/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(text)) review = true;
  text = text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').normalize('NFC');
  const lines = text.split('\n');
  const found = lines.filter((line) => /^\/\S.*\.(png|jpe?g|gif|webp)$/i.test(line) && fs.existsSync(line));
  if (!found.length) { draft += text; renderBox(); return; }
  reading++;
  setTimeout(() => {
    reading--;
    // The rest of such a paste is rebuilt line by line, and its blank lines are lost.
    draft += found.map((_, index) => (index ? ' ' : '') + '[Image #' + (++pictures) + ']').join('') + lines.filter((line) => line.trim() && !found.includes(line)).join('\n');
    renderBox();
  }, Number(process.env.PTY_FIXTURE_PICTURE_MS || 200));
}
const start = () => {
  if (!process.env.PTY_FIXTURE_NO_START) void hook('SessionStart', { source: args.includes('--resume') ? 'resume' : 'startup', model: 'fixture-native-model' });
};
function renderTrust(fragmented = false) {
  const heading = covers
    ? '\x1b[2J\x1b[H' + '─'.repeat(120) + '\r\n \x1b[1mTrust ' + covers.replace('my', 'your') + '?\x1b[0m\r\n\r\n ' + process.cwd()
      + '\r\n\r\n Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions\r\n\r\n'
    : '\x1b[2J\x1b[H\x1b[1mAccessing workspace:\x1b[0m\r\n\r\n ' + process.cwd()
      + '\r\n\r\n Quick safety check: Is this a project you created or one you trust?'
      + '\r\n Claude Code will be able to read, edit, and execute files here.\r\n\r\n Security guide\r\n\r\n';
  const menu = trustOptions.map((label, i) => (i === selection ? '\x1b[36m❯ ' : '  ') + (covers ? '' : (i + 1) + '. ') + label + '\x1b[0m\r\n').join('');
  if (fragmented) {
    process.stdout.write(heading + menu.slice(0, -15));
    setTimeout(() => { rendered = true; process.stdout.write(menu.slice(-15)); }, 60);
  } else {
    rendered = true;
    process.stdout.write(heading + menu);
  }
}
function setupDialog(kind) {
  const content = {
    login: 'Sign in to Claude Code\r\n❯ Yes, continue\r\n  No, exit',
    import: 'Import instructions from another agent?\r\n❯ Yes, import\r\n  No, exit',
    auto: 'Enable auto mode?\r\n❯ Yes, enable auto mode\r\n  No, exit',
    sandbox: 'Configure sandbox?\r\n❯ Yes, enable sandbox\r\n  No, exit',
    settings: 'Managed settings require approval\r\n❯ Yes, I trust these settings\r\n  No, exit',
    unknown: 'Accessing workspace:\r\nQuick safety check: Is this a project you created or one you trust?\r\n❯ No, exit\r\n  Yes, grant everything',
    ambiguous: 'Accessing workspace:\r\nQuick safety check: Is this a project you created or one you trust?\r\n❯ No, exit\r\n❯ Yes, I trust this folder',
    incomplete: 'Trust this folder?\r\n❯ Yes, I trust this folder',
  };
  dialog = kind;
  process.stdout.write('\x1b[2J\x1b[H' + content[kind] + '\r\n');
}
// Claude Code's question at the end of a Turn, once auto mode has blocked five actions:
// it stands over the box with Yes chosen, takes no paste, and its Yes starts a setup wizard.
function renderOffer() {
  const rule = '─'.repeat(60);
  process.stdout.write('\x1b[2J\x1b[H' + rule + '\r\n  Teach auto mode about your environment?\r\n  ❯ 1. Yes\r\n    2. Not now\r\n  Enter to confirm · Esc to cancel\r\n'
    + (process.env.PTY_FIXTURE_BOX ? rule + '\r\n❯ ' + draft + '\r\n' + rule + '\r\n' : ''));
}
function dialogKey(key) {
  log({ type: 'dialog-key', dialog, key, rendered });
  if (dialog === 'offer') {
    if (key !== '\r') return;
    log({ type: 'offer-accepted' });
    fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
    fs.appendFileSync(process.env.CLAUDE_CONFIG_DIR + '/history.jsonl', JSON.stringify({ display: '/auto-mode-setup', pastedContents: {}, timestamp: Date.now(), project: process.cwd(), sessionId: id }) + '\n');
    dialog = 'wizard';
    process.stdout.write('\x1b[2J\x1b[H' + '▔'.repeat(60) + '\r\n  Teach auto mode about your environment?\r\n  ❯ Continue\r\n  Enter to continue · Esc to cancel\r\n');
    return;
  }
  if (dialog === 'wizard') return;
  if (dialog === 'auto') {
    if (key !== '\r') return;
    log({ type: 'auto-enabled' });
    dialog = null;
    process.stdout.write('\x1b[2J\x1b[H');
    start();
    return;
  }
  if (!dialog.startsWith('trust-')) return;
  if (key === '\x1b[A' || key === '\x1b[B') {
    if (dialog === 'trust-frozen') return;
    // A stale repaint precedes the actual selection change.
    renderTrust();
    setTimeout(() => {
      selection = 1 - selection;
      selectionChangedAt = Date.now();
      renderTrust();
    }, 30);
  } else if (key === '\r') {
    if (dialog === 'trust-transient' && Date.now() - selectionChangedAt < 10) process.exit(13);
    if (trustOptions[selection] !== yesTrust) process.exit(12);
    log({ type: 'trusted' });
    const next = dialog === 'trust-login' ? 'login' : dialog === 'trust-auto' ? 'auto' : null;
    dialog = 'accepted';
    // Repaints before SessionStart must never cause another Enter.
    renderTrust();
    setTimeout(() => {
      if (next) setupDialog(next);
      else { dialog = null; process.stdout.write('\x1b[2J\x1b[H'); start(); }
    }, 60);
  }
}
async function hook(event, extra = {}, expire = false) {
  const registry = ['Stop', 'StopFailure', 'SubagentStop'].includes(event) ? { background_tasks: background?.tasks ?? [], session_crons: background?.crons ?? [] } : {};
  const permissionMode = number >= 2 && process.env.PTY_FIXTURE_PERMISSION_MODE_LATER ? process.env.PTY_FIXTURE_PERMISSION_MODE_LATER : process.env.PTY_FIXTURE_PERMISSION_MODE;
  const payload = { session_id: id, cwd: process.cwd(), transcript_path: transcript, turn_id: process.env.PTY_FIXTURE_NO_TURN_ID ? undefined : 'turn-' + number, hook_event_name: event, ...(permissionMode ? { permission_mode: permissionMode } : {}), ...registry, ...extra };
  if (!settings.hooks[event][0].hooks[0].command) throw new Error('missing fixture hook');
  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [process.env.PTY_FIXTURE_HOOK_PATH, ...JSON.parse(process.env.PTY_FIXTURE_HOOK_ARGS)], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    hooks.add(child);
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
    const cancel = expire ? setInterval(() => {
      if (fs.existsSync(transcript + '.expire')) child.kill('SIGTERM');
    }, 10) : null;
    child.on('close', (code) => {
      if (cancel) clearInterval(cancel);
      hooks.delete(child);
      log({ type: 'hook', event, code, output });
      resolve({ code, output });
    });
  });
  const results = await Promise.all(Array.from({ length: process.env.PTY_FIXTURE_DUPLICATES ? 2 : 1 }, run));
  return results[0];
}
const summary = (errors = [], context = []) => fs.appendFileSync(transcript, JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: errors, hookAdditionalContext: context, preventedContinuation: false }) + '\n');
async function say(text, partial = false) {
  const mid = 'message-' + number + '-' + (++messageNumber);
  await hook('MessageDisplay', { message_id: mid, index: 0, final: false, delta: text.slice(0, 5) });
  if (!partial) await hook('MessageDisplay', { message_id: mid, index: 1, final: true, delta: text.slice(5) });
}
const queueOperation = (operation) => fs.appendFileSync(transcript, JSON.stringify({ type: 'queue-operation', operation, timestamp: new Date().toISOString(), sessionId: id }) + '\n');
// Claude Code 2.1.321 takes a queued message once compaction ends, or as Esc cancels it.
function takeQueued() {
  if (!queued) return;
  const { prompt, timer } = queued;
  queued = null; clearTimeout(timer);
  queueOperation('dequeue');
  void submit(prompt, true);
}
async function submit(prompt, dequeued = false) {
  if (busy) { log({ type: 'overlap', prompt }); return; }
  // While it compacts, Claude Code records the message in its queue at once, naming no
  // content, and runs the input hook only when it takes the message from the queue.
  if (prompt.startsWith('during compaction') && !dequeued) {
    queueOperation('enqueue');
    queued = { prompt, timer: setTimeout(takeQueued, Number(process.env.PTY_FIXTURE_QUEUE_MS || 600)) };
    log({ type: 'queued', prompt });
    return;
  }
  if (prompt.startsWith('silent submit')) {
    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n');
    log({ type: 'silent-submit' }); return;
  }
  if (prompt.startsWith('silent history')) {
    fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
    fs.appendFileSync(process.env.CLAUDE_CONFIG_DIR + '/history.jsonl', JSON.stringify({ display: prompt, pastedContents: {}, timestamp: Date.now(), project: process.cwd(), sessionId: id }) + '\n');
    log({ type: 'silent-history' }); return;
  }
  if ((prompt === 'after race' || prompt === 'after race crash') && background) {
    busy = true; number++;
    const wake = await hook('UserPromptSubmit', { prompt: 'Background report raced with chat' });
    if (wake.code !== 0) { log({ type: 'background-blocked' }); busy = false; return; }
    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', turnId: 'turn-' + number, message: { content: 'Background report raced with chat' } }) + '\n');
    await say('Concurrent background report');
    if (prompt === 'after race crash') process.exit(1);
    await hook('Stop', { last_assistant_message: 'Concurrent background report' });
    summary(); busy = false;
  }
  busy = true; interrupted = false;
  number++;
  const confirmation = await hook('UserPromptSubmit', { prompt: process.env.PTY_FIXTURE_MISMATCH ? 'wrong input' : prompt });
  if (confirmation.code !== 0) { log({ type: 'blocked', prompt }); busy = false; return; }
  if (prompt === 'policy blocked') {
    fs.appendFileSync(transcript, JSON.stringify({ type: 'system', subtype: 'informational', preventContinuation: true, promptSubmitEnding: { ending: { kind: 'blocked_by_hook' }, promptKept: false } }) + '\n');
    log({ type: 'policy-blocked' }); busy = false; return;
  }
  log({ type: 'prompt', prompt, number, pid: process.pid });
  fs.appendFileSync(transcript, JSON.stringify({ type: 'user', turnId: 'turn-' + number, message: { role: 'user', content: prompt } }) + '\n');
  // Claude's own terminal titler, which writes while the Turn runs.
  if (process.env.PTY_FIXTURE_AI_TITLE && number === 1) setTimeout(() => fs.appendFileSync(transcript, JSON.stringify({ type: 'ai-title', aiTitle: process.env.PTY_FIXTURE_AI_TITLE }) + '\n'), Number(process.env.PTY_FIXTURE_AI_TITLE_DELAY_MS || 0));
  if (prompt === 'trust-looking output') {
    renderTrust();
    dialog = 'after-start';
    return;
  }
  if (prompt === 'parallel lost' || prompt === 'parallel lost duplicate') {
    const first = { tool_name: 'Bash', tool_input: { command: 'first' } };
    const second = { tool_name: 'Bash', tool_input: { command: 'second' } };
    await hook('PreToolUse', { ...first, tool_use_id: 'parallel-first' });
    const lost = hook('PermissionRequest', first, true);
    await hook('PreToolUse', { ...second, tool_use_id: 'parallel-second' });
    await Promise.all([lost, hook('PermissionRequest', second)]);
    if (prompt === 'parallel lost duplicate') await hook('PermissionRequest', second);
    return;
  }
  if (prompt === 'background' || prompt === 'background legacy' || prompt === 'background snapshot' || prompt === 'background stale' || prompt === 'scheduled wakeup') {
    const tasks = Array.from({ length: 6 }, (_, i) => ({ id: 'agent-' + i, type: 'subagent', status: 'running' }));
    const lifecycle = prompt === 'background' || prompt === 'background legacy' || prompt === 'background stale';
    if (lifecycle) for (const task of tasks) await hook('SubagentStart', { agent_id: task.id });
    await say('Background work is still running');
    const work = prompt === 'background legacy' ? { background_tasks: undefined, session_crons: undefined } : {
      background_tasks: prompt === 'scheduled wakeup' ? [] : tasks,
      session_crons: prompt === 'scheduled wakeup' ? [{ id: 'cron-1', recurring: false }] : [],
    };
    background = { tasks: prompt === 'scheduled wakeup' ? [] : tasks, crons: work.session_crons ?? [] };
    await hook('Stop', { last_assistant_message: 'Background work is still running', ...work });
    summary();
    log({ type: 'background-waiting' });
    busy = false;
    void (async () => {
      while (!fs.existsSync(transcript + '.continue') || busy) await new Promise((resolve) => setTimeout(resolve, 10));
      busy = true;
      // Claude Code 2.1.321 sends SubagentStop before it marks the child finished:
      // the registry still lists that child, and every child yet to stop, as running.
      if (lifecycle && prompt !== 'background stale') for (const [index, task] of tasks.entries()) {
        background = { tasks: tasks.slice(index), crons: [] };
        await hook('SubagentStop', { agent_id: task.id, last_assistant_message: 'Internal subagent report' });
      }
      background = null;
      number++;
      const continuation = await hook('UserPromptSubmit', { prompt: 'Background work completed' });
      if (continuation.code !== 0) { log({ type: 'background-blocked' }); busy = false; return; }
      fs.appendFileSync(transcript, JSON.stringify({ type: 'user', turnId: 'turn-' + number, message: { content: 'Background work completed' } }) + '\n');
      await say('Final report after background work');
      await hook('Stop', { last_assistant_message: 'Final report after background work' });
      summary(); busy = false;
    })();
    return;
  }
  if (prompt === 'background login') {
    background = { tasks: [{ id: 'login', type: 'shell', status: 'running' }], crons: [] };
    await say('Send the authorization code');
    await hook('Stop', { last_assistant_message: 'Send the authorization code' });
    summary(); busy = false;
    if (process.env.PTY_FIXTURE_OFFER) { dialog = 'offer'; renderOffer(); }
    return;
  }
  if (prompt === 'start resident listener') {
    const service = spawn(process.execPath, ['-e', [
      "const server = require('node:net').createServer(s => s.on('data', () => s.write(String(process.pid))));",
      "server.listen(0, '127.0.0.1', () => process.send(server.address().port));",
      "process.on('disconnect', () => process.exit(0));",
    ].join('\n')], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const port = await new Promise(resolve => service.once('message', resolve));
    log({ type: 'listener', pid: service.pid, port });
    background = { tasks: [{ id: 'listener', type: 'shell', status: 'running' }], crons: [] };
  }
  if (prompt === 'authorization code') {
    if (!background?.tasks.some(task => task.id === 'login')) throw new Error('login process was lost');
    log({ type: 'login-continued' }); background = null;
  }
  if (prompt === 'think silently') {
    unanswered = prompt;
    return;
  }
  if (prompt === 'hang' || prompt === 'hang deaf') {
    hanging = prompt;
    await say('Working still', true);
    return;
  }
  if (prompt === 'exit partial') {
    await say('partial before exit', true);
    return process.exit(7);
  }
  if (prompt === 'tool' || prompt === 'question' || prompt === 'form' || prompt === 'lost question' || prompt === 'recovered question') {
    const question = prompt.includes('question');
    const toolName = question ? 'AskUserQuestion' : 'Bash';
    const toolInput = question
      ? { questions: [{ question: 'Tabs or spaces?', header: 'Indentation', options: [{ label: 'Tabs' }, { label: 'Spaces' }], multiSelect: false }] }
      : { command: 'printf fixture' };
    await hook('PreToolUse', { tool_name: toolName, tool_input: toolInput, tool_use_id: 'tool-' + number });
    const result = prompt === 'form'
      ? await hook('Elicitation', { mcp_server_name: 'fixture', mode: 'form', message: 'Fill fixture', requested_schema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] } })
      : await hook('PermissionRequest', { tool_name: toolName, tool_input: toolInput, permission_suggestions: [{ type: 'addRules', destination: 'session', rules: [{ toolName }] }] }, prompt === 'lost question' || prompt === 'recovered question');
    log({ type: 'answer', prompt, output: result.output });
    if (interrupted) { busy = false; return; }
    // Abstaining can leave a real native dialog waiting with no chat return path.
    if (prompt === 'lost question') return;
  }
  if (prompt === 'after race' && !process.env.PTY_FIXTURE_NO_TURN_ID) {
    await hook('MessageDisplay', { turn_id: 'turn-' + (number - 1), message_id: 'late', index: 0, final: true, delta: 'Late native report' });
    await hook('Stop', { turn_id: 'turn-' + (number - 1), last_assistant_message: 'Late native report' });
  }
  const text = 'echo:' + prompt;
  // A model that takes a while to answer, past an interrupt's grace.
  if (prompt.includes('slow')) await new Promise((resolve) => setTimeout(resolve, Number(process.env.PTY_FIXTURE_SLOW_MS || 1500)));
  if (prompt !== 'stop only' && prompt !== 'failure') await say(text);
  if (interrupted) { busy = false; return; }
  if (prompt === 'failure background') background = { tasks: [{ id: 'failed-shell', type: 'shell', status: 'running' }], crons: [] };
  if (prompt !== 'stop hook lost') await hook(prompt.startsWith('failure') ? 'StopFailure' : 'Stop', { last_assistant_message: text });
  if (prompt === 'stop blocked') {
    await new Promise((resolve) => setTimeout(resolve, 250));
    summary(['Operator hook asks for more work']);
    await say('continued after the Operator hook');
    await hook('Stop', { last_assistant_message: 'continued after the Operator hook', stop_hook_active: true });
  }
  if (prompt !== 'stop missing' && prompt !== 'failure') summary();
  busy = false;
}
function interrupt() {
  // Claude Code 2.1.321 puts a prompt the model has not answered back in the box, takes
  // it out of the conversation, and writes no interrupt mark.
  if (busy && unanswered) {
    draft = unanswered; unanswered = null; busy = false;
    log({ type: 'restored', prompt: draft });
    renderBox();
    return;
  }
  if (!busy || hanging === 'hang deaf') return;
  interrupted = true;
  hanging = false;
  for (const child of hooks) child.kill('SIGTERM');
  fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: '[Request interrupted by user]' } }) + '\n');
  log({ type: 'interrupted' });
  busy = false;
}
process.stdin.on('data', (data) => {
  input += data;
  while (input) {
    if (dialog) {
      if (input === '\x1b' || input === '\x1b[') return;
      const key = input.startsWith('\x1b[A') || input.startsWith('\x1b[B') ? input.slice(0, 3) : input[0];
      input = input.slice(key.length);
      dialogKey(key);
    } else if (input.startsWith('\x1b[200~')) {
      const end = input.indexOf('\x1b[201~', 6);
      if (end < 0) return;
      const pasted = input.slice(6, end);
      input = input.slice(end + 6);
      paste(pasted);
    } else if ('\x1b[200~'.startsWith(input) && input !== '\x1b') return;
    else {
      const key = input[0]; input = input.slice(1);
      const drops = /^dropped enter (once|twice)/.exec(draft);
      if (key === '\r' && reading) log({ type: 'enter-lost' });
      else if (key === '\r' && drops && enterDropped < (drops[1] === 'once' ? 1 : 2)) { enterDropped++; log({ type: 'enter-dropped' }); }
      else if (key === '\r' && review) { review = false; log({ type: 'enter-held' }); }
      // Claude Code drops the trailing whitespace of what it submits.
      else if (key === '\r') { const text = draft.trimEnd(); draft = ''; enterDropped = 0; pictures = 0; renderBox(); void submit(text); }
      else if (key === '\x1b') {
        if (queued) { log({ type: 'compaction-cancelled' }); takeQueued(); }
        else interrupt();
      }
      // Ctrl+C clears a box that holds text, and asks to exit on an empty one.
      else if (key === '\x03') { log({ type: draft ? 'draft-cleared' : 'exit-armed' }); draft = ''; renderBox(); }
      else { draft += key; renderBox(); }
    }
  }
});
// Stopped, Claude Code 2.1.321 queues a notification for each background task the stop kills.
if (process.env.PTY_FIXTURE_OFFER) process.on('SIGTERM', () => {
  if (background?.tasks.length) fs.appendFileSync(transcript, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), sessionId: id,
    content: '<task-notification>\n<task-id>' + background.tasks[0].id + '</task-id>\n<status>killed</status>\n</task-notification>' }) + '\n');
  process.exit(143);
});
if (dialog?.startsWith('trust-')) renderTrust(dialog === 'trust-fragmented');
else if (dialog) setupDialog(dialog);
else start();
`;
