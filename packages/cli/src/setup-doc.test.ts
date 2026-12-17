import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { VERIFIED_AGAINST_CLAUDE_CODE } from '@boss/agent-claude';
import { KNOWN_AGENT_KINDS } from '@boss/daemon';

/**
 * SETUP.md is how an agent sets up and configures Boss Agent, which makes it worth
 * reading only while it is true. Each check holds one kind of thing it names against
 * the repo, both ways: it may neither leave out what the repo has nor name what the
 * repo no longer has. A failure here is fixed in SETUP.md, in the same change.
 */

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const setup = read('SETUP.md');

/** What SETUP.md writes as code, inline or fenced: where its commands are. */
const code = [
  ...[...setup.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1]!),
  ...[...setup.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!),
].join('\n');

/** What `wanted` has that `have` does not, sorted so a failure reads the same each run. */
const absent = (wanted: Iterable<string>, have: Iterable<string>) => {
  const present = new Set(have);
  return [...new Set(wanted)].filter((item) => !present.has(item)).sort();
};

const packageDirs = readdirSync(new URL('packages/', root));

describe('SETUP.md against the repo', () => {
  it('names every root script, and no other', () => {
    const scripts = Object.keys((JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts);
    const named = [...code.matchAll(/\bpnpm (?:run )?([a-z][\w:-]*)/g)].map((match) => match[1]!);
    assert.deepEqual(absent(scripts, named), [], 'scripts SETUP.md never writes as `pnpm <script>`');
    assert.deepEqual(absent(named, [...scripts, 'install']), [], 'scripts SETUP.md names that package.json lacks');
  });

  it('names every boss command, and no other', () => {
    const usage = /const USAGE = `([\s\S]*?)`;/.exec(read('packages/cli/src/main.ts'))?.[1];
    assert.ok(usage, 'found no USAGE in packages/cli/src/main.ts');
    const commandsIn = (text: string) =>
      [...text.matchAll(/\bboss ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g)].map(([, first, second]) =>
        first === 'hq' && second ? `hq ${second}` : first!,
      );
    const commands = commandsIn(usage.split('\n').filter((line) => line.startsWith('  boss ')).join('\n'));
    const named = commandsIn(code);
    assert.deepEqual(absent(commands, named), [], 'commands in `boss help` that SETUP.md never writes');
    // USAGE is what `boss help` prints, so it does not list `help` itself.
    assert.deepEqual(absent(named, [...commands, 'help']), [], 'commands SETUP.md names that `boss help` lacks');
  });

  it('names every BOSS_ variable the code reads, and no other', () => {
    // Spelt like variables, read as something else.
    const notVariables = new Set([
      'BOSS_VERSION', // a constant in packages/cli/src/version.ts
      'BOSS_TTY_CLAUDE_EXITED', // a marker the TTY suite prints into the terminal
    ]);
    const variablesIn = (text: string) => (text.match(/\bBOSS_[A-Z0-9_]*[A-Z0-9]\b/g) ?? []).filter((name) => !notVariables.has(name));
    const sources = [
      ...packageDirs.flatMap((dir) => {
        const src = `packages/${dir}/src/`;
        if (!existsSync(new URL(src, root))) return [];
        return readdirSync(new URL(src, root))
          .filter((name) => name.endsWith('.ts') && name !== 'setup-doc.test.ts')
          .map((name) => `${src}${name}`);
      }),
      ...readdirSync(new URL('scripts/', root)).map((name) => `scripts/${name}`),
    ];
    const inCode = sources.flatMap((path) => variablesIn(read(path)));
    const named = variablesIn(setup);
    assert.ok(inCode.length > 0, 'found no variables at all, so the pattern is wrong');
    assert.deepEqual(absent(inCode, named), [], 'variables the code reads that SETUP.md leaves out');
    assert.deepEqual(absent(named, inCode), [], 'variables SETUP.md names that nothing reads');
  });

  /**
   * Every config surface, and what reads it. Its table in SETUP.md follows a marker
   * naming the same file and functions, `<!-- keys: <file> <function>… -->`. A key is
   * a property read off one of `roots`, the names the parser gives the raw JSON.
   */
  const surfaces: Array<{ file: string; functions: string[]; roots: string[]; also?: readonly string[] }> = [
    {
      file: 'packages/daemon/src/config.ts',
      functions: ['validateConfig'],
      roots: ['raw', 'agentRaw', 'entry', 'section'],
      // `agent.claude` and `agent.codex` are read as agentRaw[kind].
      also: KNOWN_AGENT_KINDS,
    },
    { file: 'packages/hub/src/config.ts', functions: ['parseHubLinkConfig'], roots: ['raw'] },
    { file: 'packages/hub/src/config.ts', functions: ['parseHubServerConfig', 'parseListen'], roots: ['raw', 'value'] },
    // Every Connector with a config of its own, so a new one needs a table too.
    ...packageDirs
      .filter((dir) => dir.startsWith('connector-') && existsSync(new URL(`packages/${dir}/src/config.ts`, root)))
      .map((dir) => ({ file: `packages/${dir}/src/config.ts`, functions: [], roots: ['raw'] })),
  ];

  for (const surface of surfaces) {
    const label = [surface.file, ...surface.functions].join(' ');
    it(`lists every key ${label} reads, and no other`, () => {
      const source = read(surface.file);
      const bodies = surface.functions.length === 0 ? [source] : surface.functions.map((name) => functionBody(source, name));
      const keys = [...bodies.flatMap((body) => keysRead(body, surface.roots)), ...(surface.also ?? [])];
      const listed = keysListed(label);
      assert.ok(keys.length > 0, `found no keys read in ${label}, so the pattern is wrong`);
      assert.deepEqual(absent(keys, listed), [], `keys ${label} reads that its table in SETUP.md leaves out`);
      assert.deepEqual(absent(listed, keys), [], `keys SETUP.md lists for ${label} that it does not read`);
    });
  }

  it('points at paths that exist', () => {
    const paths = [
      // A glob or a placeholder (`packages/connector-*/`, `.tmp/<name>/`) is a pattern, not a path.
      ...[...setup.matchAll(/(?<![\w./~-])((?:packages|scripts|docs|\.github)\/[\w./-]*)([*<]?)/g)]
        .filter((match) => match[2] === '')
        .map((match) => match[1]!),
      ...[...setup.matchAll(/\]\(\.\/([^)#\s]+)/g)].map((match) => match[1]!),
    ].map((path) =>
      path
        .replace(/\.$/, '')
        // Tests and the CLI are named by what they build to.
        .replace(/^(packages\/[^/]+)\/dist\/(.+)\.js$/, '$1/src/$2.ts'),
    );
    assert.ok(paths.length > 0, 'found no paths at all, so the pattern is wrong');
    assert.deepEqual([...new Set(paths.filter((path) => !existsSync(new URL(path, root))))], []);
  });

  it('gives the versions package.json, CI and the Claude adapter use', () => {
    const engines = (JSON.parse(read('package.json')) as { engines: { node: string } }).engines.node;
    const ci = read('.github/workflows/ci.yml');
    const phrases = [
      `Node ${/\d+/.exec(engines)?.[0]}`,
      `Node ${/node-version:\s*(\d+)/.exec(ci)?.[1]}`,
      `pnpm ${/pnpm\/action-setup[\s\S]*?version:\s*(\d+)/.exec(ci)?.[1]}`,
      VERIFIED_AGAINST_CLAUDE_CODE,
    ];
    assert.deepEqual(phrases.filter((phrase) => !setup.includes(phrase)), []);
  });
});

/** From `function <name>(` to the brace that closes it at the start of a line. */
function functionBody(source: string, name: string): string {
  const start = source.search(new RegExp(`^(?:export )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, `found no function ${name}`);
  return source.slice(start, source.indexOf('\n}\n', start));
}

/**
 * The properties read off the raw JSON: `raw.tls.cert` reads `tls` and `cert`. A method
 * called on a value (`raw.url.trim()`) and an array's `length` are not keys.
 */
function keysRead(body: string, roots: string[]): string[] {
  const code = body
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n');
  const chain = new RegExp(`\\b(?:${roots.join('|')})((?:\\.[A-Za-z_$][\\w$]*)+)(\\s*\\()?`, 'g');
  return [...code.matchAll(chain)].flatMap(([, path, call]) => {
    const keys = path!.slice(1).split('.');
    if (call) keys.pop();
    return keys.filter((key) => key !== 'length');
  });
}

/** Every name in the first column of the table after `<!-- keys: label -->`. */
function keysListed(label: string): string[] {
  const marker = `<!-- keys: ${label} -->`;
  const at = setup.indexOf(marker);
  assert.ok(at >= 0, `SETUP.md has no table marked ${marker}`);
  const rows = setup
    .slice(at + marker.length)
    .trimStart()
    .split('\n');
  const table = rows.slice(0, rows.findIndex((row) => !row.startsWith('|'))).slice(2);
  assert.ok(table.length > 0, `the table after ${marker} is empty`);
  return table.flatMap((row) =>
    [...(row.split('|')[1] ?? '').matchAll(/`([^`]+)`/g)].flatMap((match) => match[1]!.split(/[^A-Za-z0-9_]+/).filter(Boolean)),
  );
}
