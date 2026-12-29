import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { availableLanguages, translator } from '@boss/i18n';
import { FakeNode, enrol, startHub } from './test-harness.js';

const { canInstallFromHub, installLeaderCommand, saveNodeToken } = await import(new URL('../web/enrol.js', import.meta.url).href);
const linuxOnly = { skip: process.platform !== 'linux' };
const says = (key: string, language = 'en') => translator(language).t(`setup.leader.${key}` as never);
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (path: string, contents: string, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { mode });
};

/**
 * A computer with an empty home, and the HQ it is to join: a real one, whose program is a
 * repository that has nothing but an installer that writes down what it was handed.
 */
async function computer(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'enrol-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const source = join(root, 'source');
  put(join(source, '.gitignore'), '.tmp/\n');
  put(join(source, 'program'), 'HQ\n');
  put(join(source, 'scripts/install.sh'), '[ -t 0 ]\nprintf "%s\\n" "$BOSS_SETUP_LANGUAGE" "$@" >"$HOME/handed-over"\n');
  git(source, 'init', '--quiet');
  git(source, 'add', '.');
  git(source, 'commit', '--quiet', '-m', 'program');
  mkdirSync(home);
  // Whatever goes wrong in a test, it ends here and never at the real computer's.
  for (const name of ['apt-get', 'sudo']) put(join(bin, name), '#!/bin/sh\nexit 1\n', 0o755);
  // Its Leader runs while there is a file `running` in the home.
  put(join(bin, 'systemctl'), '#!/bin/sh\n[ "$1" != --user ] || [ -e "$HOME/running" ]\n', 0o755);
  const hub = await startHub({ sourceRepository: source });
  t.after(() => hub.stop());
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, SHELL: '/bin/bash' };
  const checkout = join(home, '.local/share/boss-agent');
  return {
    root, home, source, hub, env, checkout,
    config: join(home, '.boss/config.json'),
    badge: join(home, '.boss/hub-node.token'),
    /** What the installer was handed, or null when it did not come to that. */
    handedOver: () => existsSync(join(home, 'handed-over')) ? readFileSync(join(home, 'handed-over'), 'utf8').trim().split('\n') : null,
    /** Runs the page's command on a terminal, and types each answer once its question is there. */
    install: (answers: [question: string, answer: string][], language = 'en') =>
      watch(spawn('script', ['-qefc', installLeaderCommand(hub.base, language), '/dev/null'], { env }), answers),
  };
}

function watch(child: ChildProcess, answers: [question: string, answer: string][]): Promise<{ screen: string; code: number | null }> {
  return new Promise((done, fail) => {
    let screen = '';
    let answered = 0;
    const left = [...answers];
    const late = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`still waiting; unanswered: ${JSON.stringify(left)}\n${screen}`)); }, 20_000);
    const read = (text: string) => {
      screen += text;
      const next = left[0];
      if (!next || !screen.slice(answered).includes(next[0])) return;
      left.shift();
      answered = screen.length;
      child.stdin!.write(`${next[1]}\n`);
    };
    for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding('utf8').on('data', read);
    child.on('error', fail);
    child.on('close', (code) => { clearTimeout(late); done({ screen, code }); });
  });
}

describe('making a computer a Leader with the command on the page', () => {
  it('is offered only at an HTTPS address that another computer can reach', () => {
    assert.equal(canInstallFromHub('https://hub.example.test:7878'), true);
    for (const origin of ['http://hub.example.test', 'http://localhost:7878', 'https://127.0.0.1', 'https://[::1]']) {
      assert.equal(canInstallFromHub(origin), false, origin);
    }
  });

  it('asks for the badge and nothing else on a fresh computer, in the language of the page', linuxOnly, async (t) => {
    const c = await computer(t);
    const badge = enrol(c.hub.store, 'node-a');
    const { screen, code } = await c.install([
      [says('badge', 'zh-CN'), `bal_${'0'.repeat(64)}`],
      [says('badge', 'zh-CN'), badge],
    ], 'zh-CN');
    assert.equal(code, 0, screen);
    assert.ok(!screen.includes(badge), 'the badge is not shown');
    assert.equal(readFileSync(c.badge, 'utf8'), `${badge}\n`);
    assert.equal(statSync(c.badge).mode & 0o777, 0o600);
    assert.deepEqual(c.handedOver(), ['zh-CN', '--role', 'node', '--hub-url', c.hub.base, '--token-path', c.badge]);
    assert.equal(git(c.checkout, 'rev-parse', 'main'), git(c.source, 'rev-parse', 'HEAD'));
    assert.equal(git(c.checkout, 'status', '--porcelain', '--branch'), '## main...origin/main');
    assert.deepEqual(readdirSync(dirname(c.checkout)), ['boss-agent'], 'what was downloaded is gone');
  });

  /** An installation from before, with another badge and work of its own in the checkout. */
  function installed(c: Awaited<ReturnType<typeof computer>>, badge: string) {
    put(c.config, '{"projects":[]}');
    put(c.badge, `${badge}\n`, 0o600);
    put(join(c.home, '.boss/boss.db'), 'tasks');
    put(join(c.checkout, 'program'), 'old\n');
    git(c.checkout, 'init', '--quiet', '--initial-branch=main');
    git(c.checkout, 'add', '.');
    git(c.checkout, 'commit', '--quiet', '-m', 'a commit of its own');
    put(join(c.checkout, 'program'), 'changed\n');
    put(join(c.checkout, 'notes'), 'new\n');
  }

  it('changes nothing over an installation unless told to overwrite it', linuxOnly, async (t) => {
    const c = await computer(t);
    installed(c, 'bal_before');
    const { screen, code } = await c.install([[says('confirm'), '']]);
    assert.equal(code, 0, screen);
    for (const path of [c.checkout, c.config, c.badge]) assert.ok(screen.includes(path), path);
    assert.equal(readFileSync(c.badge, 'utf8'), 'bal_before\n');
    assert.equal(readFileSync(join(c.checkout, 'program'), 'utf8'), 'changed\n');
    assert.equal(git(c.checkout, 'log', '-1', '--format=%s'), 'a commit of its own');
    assert.equal(existsSync(join(c.home, '.boss/backup')), false);
    assert.equal(c.handedOver(), null);
  });

  it('overwrites an installation, and keeps its tasks and all that was changed', linuxOnly, async (t) => {
    const c = await computer(t);
    installed(c, 'bal_before');
    // Its service came along from a computer that has another Node.
    const unit = join(c.home, '.config/systemd/user/boss-leader.service');
    put(unit, `ExecStart=${c.root}/gone/bin/node ${c.checkout}/packages/cli/dist/main.js start\n`);
    const badge = enrol(c.hub.store, 'node-a');
    const { screen, code } = await c.install([[says('confirm'), 'y'], [says('badge'), badge]]);
    assert.equal(code, 0, screen);
    assert.equal(readFileSync(c.badge, 'utf8'), `${badge}\n`);
    assert.equal(readFileSync(join(c.checkout, 'program'), 'utf8'), 'HQ\n');
    assert.equal(git(c.checkout, 'rev-parse', 'main'), git(c.source, 'rev-parse', 'HEAD'));
    assert.ok(c.handedOver());

    assert.equal(readFileSync(join(c.home, '.boss/boss.db'), 'utf8'), 'tasks');
    const [stamp] = readdirSync(join(c.home, '.boss/backup'));
    const backup = join(c.home, '.boss/backup', stamp!);
    assert.deepEqual(readdirSync(backup).sort(), ['boss-leader.service', 'config.json', 'hub-node.token']);
    assert.equal(readFileSync(join(backup, 'hub-node.token'), 'utf8'), 'bal_before\n');
    assert.equal(existsSync(unit), false, 'the installer writes a service that can start');
    assert.equal(git(c.checkout, 'show', `before-install-${stamp}:program`), 'old');
    assert.equal(git(c.checkout, 'show', 'stash@{0}:program'), 'changed');
    assert.equal(git(c.checkout, 'show', 'stash@{0}^3:notes'), 'new');
  });

  it('goes on where an install was cut off, with the badge it saved', linuxOnly, async (t) => {
    const c = await computer(t);
    const badge = enrol(c.hub.store, 'node-a');
    put(c.badge, `${badge}\n`, 0o600);
    put(join(c.checkout, 'program'), 'HQ, cut o');
    git(c.checkout, 'init', '--quiet');
    const { screen, code } = await c.install([[says('confirm'), 'y'], ['node-a', '']]);
    assert.equal(code, 0, screen);
    assert.equal(readFileSync(c.badge, 'utf8'), `${badge}\n`);
    assert.equal(git(c.checkout, 'status', '--porcelain'), '');
    assert.ok(c.handedOver());
  });

  it('takes no badge another computer works under, not even the one saved here', linuxOnly, async (t) => {
    const c = await computer(t);
    const badge = enrol(c.hub.store, 'node-a');
    put(c.badge, `${badge}\n`, 0o600);
    const elsewhere = await FakeNode.connect(c.hub.wsBase, badge);
    t.after(() => elsewhere.socket.close());
    const own = enrol(c.hub.store, 'node-b');
    const { screen, code } = await c.install([[says('confirm'), 'y'], [says('badge'), badge], [says('badge'), own]]);
    assert.equal(code, 0, screen);
    assert.equal(readFileSync(c.badge, 'utf8'), `${own}\n`);

    // The one that is online is this computer's own Leader: Enter keeps its badge.
    const here = await FakeNode.connect(c.hub.wsBase, own);
    t.after(() => here.socket.close());
    put(join(c.home, 'running'), '');
    const again = await c.install([[says('confirm'), 'y'], ['node-b', '']]);
    assert.equal(again.code, 0, again.screen);
    assert.equal(readFileSync(c.badge, 'utf8'), `${own}\n`);
  });

  it('leaves the computer as it was without a terminal, or without the program', linuxOnly, async (t) => {
    const c = await computer(t);
    // A session of its own has no terminal.
    const silent = await watch(spawn('/bin/bash', ['-c', installLeaderCommand(c.hub.base, 'en')], { env: c.env, detached: true }), []);
    assert.equal(silent.code, 1);
    assert.ok(silent.screen.includes(says('terminal')), silent.screen);
    // HQ has no commit to hand out. Without its .git, Git would find a repository further up.
    put(join(c.source, '.git/HEAD'), 'ref: refs/heads/gone\n');
    const { screen, code } = await c.install([[says('badge'), enrol(c.hub.store, 'node-a')]]);
    assert.notEqual(code, 0);
    assert.ok(screen.includes(says('failed')), screen);
    assert.deepEqual(readdirSync(join(c.home, '.local/share')), []);
    assert.equal(existsSync(join(c.home, '.boss')), false);
  });

  it('saves a replaced badge whatever is in it', linuxOnly, async (t) => {
    const c = await computer(t);
    const value = "bal_'$(touch should-not-exist)`literal`";
    execFileSync('/bin/bash', ['-c', saveNodeToken(value)], { env: c.env, cwd: c.root });
    assert.equal(readFileSync(c.badge, 'utf8'), `${value}\n`);
    assert.equal(existsSync(join(c.root, 'should-not-exist')), false);
  });
});

describe('the install script HQ sends', () => {
  /** Asks for a path as a computer that reaches HQ at `host` does. */
  const get = (port: number, path: string, host: string) => new Promise<{ status: number; body: string }>((done, fail) => {
    request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (text: string) => { body += text; }).on('end', () => done({ status: res.statusCode ?? 0, body }));
    }).on('error', fail).end();
  });
  /** The address a script goes to, as Bash reads it. */
  const addressIn = (script: string, cwd: string) => execFileSync('/bin/bash', ['-c', `${script.split('\n').filter((line) => line.startsWith('boss_hub=')).join('\n')}\nprintf %s "$boss_hub"`], { cwd, encoding: 'utf8' });

  it('names the address it was asked at, whatever is in that', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const root = mkdtempSync(join(tmpdir(), 'enrol-'));
    for (const [host, address] of [
      ['hub.example.test:8443', 'https://hub.example.test:8443'],
      [`127.0.0.1:${hub.port}`, hub.base],
      ["x'$(touch${IFS}owned)'", "https://x'$(touch${ifs}owned)'"],
      // No host name has a `>`: the script asks for the address.
      ["x'$(id>owned)'", ''],
    ] as const) {
      const { status, body } = await get(hub.port, '/install.sh', host);
      assert.equal(status, 200);
      assert.equal(addressIn(body, root), address);
    }
    assert.deepEqual(readdirSync(root), []);

    // Behind a proxy that passes on no address, HQ's own stands in.
    const known = await startHub({ allowedOrigins: ['https://hub.example.test'] });
    t.after(() => known.stop());
    assert.equal(addressIn((await get(known.port, '/install.sh', `127.0.0.1:${known.port}`)).body, root), 'https://hub.example.test');
  });

  it('is valid Bash in every language, and in English the file in the repository', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const file = readFileSync(fileURLToPath(new URL('../../../scripts/install-leader.sh', import.meta.url)), 'utf8');
    const own = (script: string) => script.split('\n').filter((line) => !/^boss_(hub|language)=/.test(line));
    for (const language of availableLanguages()) {
      const { status, body } = await get(hub.port, `/${language}/install.sh`, 'hub.example.test');
      assert.equal(status, 200, language);
      execFileSync('/bin/bash', ['-n'], { input: body });
      if (language === 'en') assert.deepEqual(own(body), own(file));
      else assert.ok(body.includes(says('kept', language)), language);
    }
    assert.equal((await get(hub.port, '/xx/install.sh', 'hub.example.test')).status, 404);
  });
});
