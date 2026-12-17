import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig, validateConfig } from './config.js';
import { DirectoryUnavailableError } from './directories.js';
import { addProject, removeProject, ProjectSaveError } from './projects.js';

describe('saving projects on a Node', () => {
  let root: string;
  let configPath: string;
  const raw = () => ({
    projects: [{ name: 'configured-id', cwd: root, agent: 'codex', model: 'custom', extra: 'keep' }],
    connector: { kind: 'none', future: { keep: true } },
    future: ['untouched'],
  });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'boss-projects-'));
    configPath = join(root, 'config.json');
    writeFileSync(configPath, JSON.stringify(raw()));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('saves an existing folder atomically, preserves unrelated configuration and survives a reload', () => {
    const folder = join(root, '项目 with spaces');
    mkdirSync(folder);
    const config = loadConfig(configPath);
    const result = addProject(config, folder);
    assert.equal(result.created, true);
    assert.equal(result.project.cwd, realpathSync(folder));
    assert.equal(result.project.agent, null, 'new projects inherit Node defaults');
    assert.equal(config.projects[1], result.project, 'available without a Daemon restart');
    assert.deepEqual(loadConfig(configPath).projects, config.projects);
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved.projects[0], raw().projects[0]);
    assert.deepEqual(saved.connector, raw().connector);
    assert.deepEqual(saved.future, raw().future);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
    assert.ok(!readdirSync(root).some((name) => name.endsWith('.tmp')));
  });

  it('reuses configured and newly saved folders, including through directory and config file links', () => {
    const folder = join(root, 'another');
    mkdirSync(folder);
    symlinkSync(root, join(root, 'alias'));
    const fileLink = join(root, 'linked-config.json');
    symlinkSync(configPath, fileLink);
    const config = loadConfig(fileLink);
    assert.equal(addProject(config, join(root, 'alias')).project.name, 'configured-id');
    assert.equal(config.projects.length, 1);
    const added = addProject(config, folder);
    assert.equal(addProject(config, folder).created, false);
    assert.equal(config.projects.length, 2);
    assert.equal(loadConfig(fileLink).projects[1]!.name, added.project.name);
    assert.equal(realpathSync(fileLink), configPath, 'the config file link is preserved');
  });

  it('keeps same-named directories separate and creates identifiers usable as command words', () => {
    const config = loadConfig(configPath);
    for (const part of ['a', 'b']) mkdirSync(join(root, part, 'demo'), { recursive: true });
    assert.equal(addProject(config, join(root, 'a', 'demo')).project.name, 'demo');
    assert.equal(addProject(config, join(root, 'b', 'demo')).project.name, 'demo-2');
    const unusual = join(root, '--项目 with spaces');
    mkdirSync(unusual);
    assert.equal(addProject(config, unusual).project.name, '项目-with-spaces');
  });

  it('refuses inaccessible paths before writing anything', () => {
    const config = loadConfig(configPath);
    const before = readFileSync(configPath, 'utf8');
    for (const path of ['relative', join(root, 'missing'), configPath, `${root}\0`]) {
      assert.throws(() => addProject(config, path), DirectoryUnavailableError);
    }
    assert.equal(config.projects.length, 1);
    assert.equal(readFileSync(configPath, 'utf8'), before);
  });

  it('removes only the addressed registration even when its folder no longer exists', () => {
    const folder = join(root, 'gone');
    mkdirSync(folder);
    const config = loadConfig(configPath);
    const { project } = addProject(config, folder);
    rmSync(folder, { recursive: true });
    removeProject(config, project.name);
    assert.deepEqual(loadConfig(configPath).projects, config.projects);
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved, raw(), 'keeps other Projects, unknown fields and Node settings');
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
    assert.ok(!readdirSync(root).some((name) => name.endsWith('.tmp')));
  });

  it('removes the last registration through a config link, keeps files and permits adding after reload', () => {
    const fileLink = join(root, 'linked-config.json');
    symlinkSync(configPath, fileLink);
    const marker = join(root, 'keep.txt');
    writeFileSync(marker, 'keep');
    const config = loadConfig(fileLink);
    removeProject(config, 'configured-id');
    assert.deepEqual(config.projects, []);
    assert.deepEqual(loadConfig(fileLink).projects, []);
    assert.equal(realpathSync(fileLink), configPath);
    assert.equal(readFileSync(marker, 'utf8'), 'keep');
    const after = readFileSync(configPath, 'utf8');
    removeProject(config, 'configured-id');
    assert.equal(readFileSync(configPath, 'utf8'), after, 'an absent registration is an idempotent no-op');
    assert.equal(addProject(loadConfig(fileLink), root).created, true);
  });

  it('does not allocate identifiers still used by saved Sessions, but reuses a registered folder', () => {
    const folder = join(root, 'app');
    mkdirSync(folder);
    const config = loadConfig(configPath);
    assert.equal(addProject(config, folder, ['app', 'app-2']).project.name, 'app-3');
    const again = addProject(config, folder, ['app', 'app-2', 'app-3']);
    assert.equal(again.created, false);
    assert.equal(again.project.name, 'app-3');
  });

  it('preserves an externally changed project list and leaves memory unchanged', () => {
    const config = loadConfig(configPath);
    const folder = join(root, 'new');
    mkdirSync(folder);
    const edited = { ...raw(), projects: [...raw().projects, { name: 'external', cwd: folder }] };
    writeFileSync(configPath, JSON.stringify(edited));
    assert.throws(() => addProject(config, folder), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectConfigChanged');
    assert.throws(() => removeProject(config, 'configured-id'), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectConfigChanged');
    assert.throws(() => removeProject(config, 'absent'), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectConfigChanged');
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), edited);
    assert.equal(config.projects.length, 1);
  });

  it('handles a missing config and failed writes without claiming to save or leaving temporary files', () => {
    const config = loadConfig(configPath);
    const folder = join(root, 'new');
    mkdirSync(folder);
    assert.throws(() => addProject(validateConfig(raw()), folder), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectConfigUnavailable');
    assert.throws(() => removeProject(validateConfig(raw()), 'configured-id'), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectConfigUnavailable');
    rmSync(configPath);
    assert.throws(() => addProject(config, folder), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectSaveFailed');
    assert.throws(() => removeProject(config, 'configured-id'), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectSaveFailed');
    assert.equal(existsSync(configPath), false);
    writeFileSync(configPath, JSON.stringify(raw()));
    // An exclusive temp-file creation cannot succeed in a non-writable directory.
    if (process.getuid?.() !== 0) {
      chmodSync(configPath, 0o400);
      try {
        assert.throws(() => addProject(config, folder), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectSaveFailed');
        assert.throws(() => removeProject(config, 'configured-id'), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectSaveFailed');
      } finally { chmodSync(configPath, 0o600); }
      chmodSync(root, 0o500);
      try {
        assert.throws(() => addProject(config, folder), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectSaveFailed');
        assert.throws(() => removeProject(config, 'configured-id'), (error: unknown) => error instanceof ProjectSaveError && error.key === 'notice.projectSaveFailed');
      } finally { chmodSync(root, 0o700); }
    }
    assert.equal(config.projects.length, 1);
    assert.ok(!readdirSync(root).some((name) => name.endsWith('.tmp')));
  });
});
