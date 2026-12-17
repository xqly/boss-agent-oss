import { randomBytes } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { validateConfig, type DaemonConfig, type ProjectConfig } from './config.js';
import { resolveDirectory } from './directories.js';

export class ProjectSaveError extends Error {
  readonly params = {};

  constructor(readonly key: string, message: string) {
    super(message);
    this.name = 'ProjectSaveError';
  }
}

const changed = () => new ProjectSaveError(
  'notice.projectConfigChanged',
  'The project configuration changed on this Node. Reload its configuration before changing projects.',
);

/** Append to the Node's own configuration, then make the saved Project available immediately. */
export function addProject(config: DaemonConfig, path: string, usedNames: Iterable<string> = []): { project: ProjectConfig; created: boolean } {
  const cwd = resolveDirectory(path);
  return changeProjects(config, (entries, save) => {
    const existing = config.projects.find((project) => {
      if (project.cwd === cwd) return true;
      try { return realpathSync(project.cwd) === cwd; } catch { return false; }
    });
    if (existing) return { project: existing, created: false };

    // Session history still addresses removed Projects by name. Never give that id to new work.
    const taken = new Set([...usedNames, ...config.projects.map((project) => project.name)]);
    const base = (basename(cwd).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[.-]+|[.-]+$/g, '') || 'root').slice(0, 80);
    let name = base;
    for (let suffix = 2; taken.has(name); suffix++) name = `${base}-${suffix}`;
    const project: ProjectConfig = { name, cwd, model: null, description: null, agent: null, repository: null };
    save([...entries, { name, cwd }]);
    config.projects.push(project);
    return { project, created: true };
  });
}

/** Remove only the registration, even if its directory is gone. Sessions keep their saved cwd. */
export function removeProject(config: DaemonConfig, name: string): void {
  changeProjects(config, (entries, save) => {
    const index = config.projects.findIndex((project) => project.name === name);
    if (index === -1) return;
    save(entries.filter((_, i) => i !== index));
    config.projects.splice(index, 1);
  });
}

/** Share conflict detection and atomic persistence; callers update memory only after save returns. */
function changeProjects<T>(config: DaemonConfig, change: (entries: unknown[], save: (entries: unknown[]) => void) => T): T {
  if (!config.configPath) throw new ProjectSaveError('notice.projectConfigUnavailable', 'This Node has no writable configuration file for saving projects.');
  let temporary: string | null = null;
  try {
    // Follow a configured file link, so atomic replacement preserves the link itself.
    const configPath = realpathSync(config.configPath);
    const original = readFileSync(configPath, 'utf8');
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(original);
      const saved = validateConfig(raw, { configPath: config.configPath });
      if (JSON.stringify(saved.projects) !== JSON.stringify(config.projects)) throw changed();
    } catch {
      throw changed();
    }

    return change(raw.projects as unknown[], (entries) => {
      accessSync(configPath, constants.W_OK);
      temporary = join(dirname(configPath), `.${basename(configPath)}.${randomBytes(9).toString('hex')}.tmp`);
      writeFileSync(temporary, `${JSON.stringify({ ...raw, projects: entries }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      if (readFileSync(configPath, 'utf8') !== original) throw changed();
      renameSync(temporary, configPath);
    });
  } catch (error) {
    if (error instanceof ProjectSaveError) throw error;
    throw new ProjectSaveError('notice.projectSaveFailed', 'Could not save changes to projects on this Node. Check that its configuration file is writable, then retry.');
  } finally {
    if (temporary) rmSync(temporary, { force: true });
  }
}
