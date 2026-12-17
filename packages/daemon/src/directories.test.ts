import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { validateConfig } from './config.js';
import {
  createDirectory, DIRECTORY_LIMIT, DirectoryCreateError, DirectoryNameError, DirectoryUnavailableError,
  listDirectories, projectForDirectory, resolveDirectory,
} from './directories.js';

describe('folders on a Node', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'boss-folders-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('lists only immediate folders, including hidden names and links to folders', async () => {
    mkdirSync(join(root, '项目 with spaces', 'nested'), { recursive: true });
    mkdirSync(join(root, '.hidden'));
    writeFileSync(join(root, 'file.txt'), 'hello');
    symlinkSync(join(root, '项目 with spaces'), join(root, 'linked-folder'));
    symlinkSync(join(root, 'file.txt'), join(root, 'linked-file'));
    symlinkSync(join(root, 'missing'), join(root, 'broken'));
    const result = await listDirectories(root);
    assert.equal(result.error, null);
    assert.equal(result.path, realpathSync(root));
    assert.equal(result.parent, dirname(realpathSync(root)));
    assert.deepEqual(result.directories.map((entry) => entry.name), ['.hidden', 'linked-folder', '项目 with spaces']);
    assert.ok(result.directories.every((entry) => entry.path === join(result.path, entry.name)));
    assert.equal(result.truncated, false);
    assert.equal((await listDirectories(join(root, 'linked-folder'))).path, realpathSync(join(root, '项目 with spaces')));
  });

  it('starts at the Node account home, and gives the filesystem root no parent', async () => {
    assert.equal((await listDirectories(null)).path, realpathSync(homedir()));
    assert.equal(resolveDirectory('~'), realpathSync(homedir()));
    assert.equal((await listDirectories(parse(root).root)).parent, null);
  });

  it('bounds large listings while still accepting a directly entered folder', async () => {
    for (let index = 0; index <= DIRECTORY_LIMIT; index++) mkdirSync(join(root, `folder-${index}`));
    const result = await listDirectories(root);
    assert.equal(result.directories.length, DIRECTORY_LIMIT);
    assert.equal(result.truncated, true);
    const direct = await listDirectories(join(root, `folder-${DIRECTORY_LIMIT}`));
    assert.equal(direct.error, null);
    assert.equal(direct.path, realpathSync(join(root, `folder-${DIRECTORY_LIMIT}`)));
  });

  it('refuses relative paths, missing folders, files and NUL without creating anything', async () => {
    writeFileSync(join(root, 'file'), 'x');
    for (const path of ['relative/path', join(root, 'missing'), join(root, 'file'), `${root}\0`]) {
      const result = await listDirectories(path);
      assert.equal(result.error, 'unavailable', path);
      assert.deepEqual(result.directories, []);
      assert.throws(() => resolveDirectory(path), (error: unknown) => {
        assert.ok(error instanceof DirectoryUnavailableError);
        assert.equal(error.key, 'notice.directoryUnavailable');
        assert.deepEqual(error.params, { path });
        return true;
      });
    }
  });

  it('keeps an exact configured folder’s defaults, including through a symlink', () => {
    mkdirSync(join(root, 'configured'));
    symlinkSync(join(root, 'configured'), join(root, 'alias'));
    const config = validateConfig({
      projects: [{ name: 'app', cwd: join(root, 'alias'), agent: 'codex', model: 'project-model' }],
      connector: { kind: 'none' },
    });
    const selected = projectForDirectory(config, resolveDirectory(join(root, 'configured')));
    assert.equal(selected.name, 'app');
    assert.equal(selected.agent, 'codex');
    assert.equal(selected.model, 'project-model');
    mkdirSync(join(root, 'configured', 'child'));
    const other = projectForDirectory(config, resolveDirectory(join(root, 'configured', 'child')));
    assert.equal(other.name, realpathSync(join(root, 'configured', 'child')));
    assert.equal(other.agent, null);
    assert.equal(other.model, null);
    assert.equal(config.projects.length, 1, 'browsing does not add config entries');
  });

  it('creates one folder inside the browsed one and answers with its real path', async () => {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'alias'));
    const made = createDirectory(join(root, 'alias'), '新 project');
    assert.deepEqual(made, { path: join(realpathSync(root), 'real', '新 project'), created: true });
    assert.ok(statSync(made.path).isDirectory());
    assert.deepEqual((await listDirectories(join(root, 'real'))).directories.map((entry) => entry.name), ['新 project']);
  });

  it('answers an existing folder, or a link to one, without changing it', () => {
    mkdirSync(join(root, 'existing'));
    writeFileSync(join(root, 'existing', 'kept.txt'), 'x');
    mkdirSync(join(root, 'target'));
    symlinkSync(join(root, 'target'), join(root, 'linked'));
    assert.deepEqual(createDirectory(root, 'existing'), { path: join(realpathSync(root), 'existing'), created: false });
    assert.deepEqual(readdirSync(join(root, 'existing')), ['kept.txt']);
    assert.deepEqual(createDirectory(root, 'linked'), { path: join(realpathSync(root), 'target'), created: false });
    assert.equal(createDirectory(`${root}/`, 'existing').created, false, 'a retry changes nothing');
  });

  it('expands ~ in the parent', () => {
    // A stand-in home, so the test never writes into the real one.
    const home = process.env.HOME;
    process.env.HOME = root;
    try {
      assert.deepEqual(createDirectory('~', 'in-home'), { path: join(realpathSync(root), 'in-home'), created: true });
      assert.deepEqual(createDirectory('~/in-home', 'child'), { path: join(realpathSync(root), 'in-home', 'child'), created: true });
    } finally {
      process.env.HOME = home;
    }
  });

  it('refuses a name that is not one folder, creating nothing', () => {
    mkdirSync(join(root, 'parent'));
    for (const name of ['', '.', '..', 'a/b', '/abs', 'nul\0', 'line\nbreak', 'x'.repeat(256), '文'.repeat(86)]) {
      assert.throws(() => createDirectory(join(root, 'parent'), name), (error: unknown) => {
        assert.ok(error instanceof DirectoryNameError, JSON.stringify(name));
        assert.equal(error.key, 'notice.directoryNameInvalid');
        assert.deepEqual(error.params, { name });
        return true;
      });
    }
    assert.deepEqual(readdirSync(join(root, 'parent')), []);
    assert.equal(existsSync(join(root, 'a')), false);
    assert.equal(createDirectory(join(root, 'parent'), 'x'.repeat(255)).created, true, 'the longest name is allowed');
  });

  it('refuses a parent that cannot be browsed, before looking at the name', () => {
    writeFileSync(join(root, 'file'), 'x');
    for (const parent of ['relative/path', join(root, 'missing'), join(root, 'file'), `${root}\0`]) {
      assert.throws(() => createDirectory(parent, 'child'), (error: unknown) => {
        assert.ok(error instanceof DirectoryUnavailableError, parent);
        assert.deepEqual(error.params, { path: parent });
        return true;
      });
    }
    assert.equal(existsSync(join(root, 'missing')), false, 'never recursive');
  });

  it('refuses a name already used by a file or a broken link', () => {
    writeFileSync(join(root, 'taken'), 'x');
    symlinkSync(join(root, 'missing'), join(root, 'broken'));
    for (const name of ['taken', 'broken']) {
      assert.throws(() => createDirectory(root, name), (error: unknown) => {
        assert.ok(error instanceof DirectoryCreateError, name);
        assert.equal(error.key, 'notice.directoryCreateFailed');
        assert.deepEqual(error.params, { path: join(realpathSync(root), name) });
        return true;
      });
    }
    assert.equal(existsSync(join(root, 'missing')), false);
  });
});
