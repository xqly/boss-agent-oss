import { abbreviateSessionId, projectDisplayName, sessionLabel, type ProjectSummary } from '@boss/protocol';
import { english, type BossTranslator } from '@boss/i18n';

/** An unnamed Session has a stable, translated placeholder, never a stored Title. */
export function displaySessionLabel(sessionId: string, project: string, title?: string | null, i18n: BossTranslator = english, cwd?: string | null): string {
  return sessionLabel(sessionId, project, title || i18n.t('common.unnamedSession', { id: abbreviateSessionId(sessionId) }), cwd);
}

/** A picker keeps its Project ids as values; duplicate folder names need a visible qualifier. */
export function projectPickerLabels(projects: readonly ProjectSummary[]): string[] {
  const names = projects.map((project) => projectDisplayName(project.name, project.cwd));
  return projects.map((project, index) => {
    const name = names[index]!;
    if (names.indexOf(name) === names.lastIndexOf(name)) return name;
    const sameFolder = projects.filter((other) => other.cwd === project.cwd).length > 1;
    return `${name} · ${sameFolder ? project.name : project.cwd}`;
  });
}
