import type { AgentMode, AgentModelOption, AgentOptions } from '@boss/protocol';
import { ControlProcess } from './control-process.js';
import { CLAUDE_MANAGED_DEFAULT_MODE } from './settings.js';

interface NativeModel {
  value?: unknown;
  displayName?: unknown;
  resolvedModel?: unknown;
  supportsEffort?: unknown;
  supportedEffortLevels?: unknown;
  defaultEffortLevel?: unknown;
  supportsAutoMode?: unknown;
}

export interface ClaudeOptionsReaderOptions {
  bin?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

/**
 * Resolves Boss Agent's managed Claude policy against Claude's native model catalog.
 * Unknown capability is not evidence against Auto; only an explicit false falls
 * back to Edit automatically.
 */
export function resolveClaudeManagedMode(
  options: AgentOptions,
  model: string | null,
  mode: AgentMode = CLAUDE_MANAGED_DEFAULT_MODE,
): AgentMode {
  if (mode !== CLAUDE_MANAGED_DEFAULT_MODE) return mode;
  const wanted = model || options.default_model;
  const selected = options.models.find((entry) => entry.id === wanted)
    ?? options.models.find((entry) => entry.resolved_model === wanted);
  return selected?.supports_auto_mode === false ? 'acceptEdits' : CLAUDE_MANAGED_DEFAULT_MODE;
}

/**
 * Read Claude Code's own model catalog and effective settings. Only control
 * requests are sent: no prompt, title request or model Turn. Startup hooks and
 * MCP servers are disabled for this process, and no transcript is persisted.
 * The settings response stays here; account details, credentials and rules must
 * never cross the adapter seam.
 */
export async function readClaudeOptions(cwd: string, options: ClaudeOptionsReaderOptions = {}): Promise<AgentOptions> {
  const env = { ...process.env, ...options.env };
  const helper = new ControlProcess({
    bin: options.bin ?? 'claude',
    cwd,
    env,
    requestPrefix: 'boss_metadata_',
    // Native errors may contain private settings; callers only need a retry.
    refused: 'Claude metadata request failed',
    exited: 'Claude metadata process exited',
  });
  const request = (subtype: string) => helper.request(subtype);
  const deadline = setTimeout(() => helper.terminate(new Error('Claude metadata discovery timed out')), options.timeoutMs ?? 5_000);

  try {
    const native = await request('initialize');
    if (!Array.isArray(native.models) || native.models.length === 0) throw new Error('Claude returned no model catalog');
    let incomplete = false;
    const models: AgentModelOption[] = [];
    for (const entry of native.models) {
      if (!record(entry) || !text(entry.value)) {
        incomplete = true;
        continue;
      }
      const model: NativeModel = entry;
      const levels = Array.isArray(model.supportedEffortLevels) ? model.supportedEffortLevels : [];
      const efforts = [...new Set(levels.flatMap((level) => text(level) ? [text(level)!] : []))];
      // Older binaries may name models without reporting their effort support.
      // Missing information is not evidence that every model supports every level.
      const effortsKnown = model.supportsEffort === false
        || (Array.isArray(model.supportedEffortLevels) && levels.every((level) => text(level) !== null)
          && (model.supportsEffort !== true || efforts.length > 0));
      if (!effortsKnown) incomplete = true;
      const id = text(model.value)!;
      if (models.some((known) => known.id === id)) continue;
      models.push({
        id,
        label: text(model.displayName) ?? id,
        reasoning_efforts: model.supportsEffort === false ? [] : efforts,
        default_reasoning_effort: model.supportsEffort === false ? null : text(model.defaultEffortLevel),
        ...(!effortsKnown ? { reasoning_efforts_known: false } : {}),
        ...(text(model.resolvedModel) ? { resolved_model: text(model.resolvedModel)! } : {}),
        ...(typeof model.supportsAutoMode === 'boolean' ? { supports_auto_mode: model.supportsAutoMode } : {}),
      });
    }
    if (models.length === 0) throw new Error('Claude returned no usable model catalog');

    let settings: Record<string, unknown> = {};
    try {
      const result = await request('get_settings');
      if (record(result.effective)) settings = result.effective;
      else incomplete = true;
    } catch {
      incomplete = true;
    }
    const settingsEnv = record(settings.env) ? settings.env : {};
    const environment = (name: string) => text(settingsEnv[name]) ?? text(env[name]);
    const defaultModel = models.find((model) => model.id === 'default');
    const effort = environment('CLAUDE_CODE_EFFORT_LEVEL');
    const permissions = record(settings.permissions) ? settings.permissions : {};
    return {
      models,
      reasoning_efforts: [...new Set(models.flatMap((model) => model.reasoning_efforts))],
      // Claude's plan is a permission mode, not an independent work mode.
      work_modes: [],
      default_model: environment('ANTHROPIC_MODEL') ?? text(settings.model) ?? defaultModel?.resolved_model ?? defaultModel?.id ?? null,
      default_reasoning_effort: effort === 'auto' ? null : effort ?? text(settings.effortLevel),
      default_permission_mode: text(native.current_permission_mode) ?? text(permissions.defaultMode),
      ...(incomplete ? { incomplete: true } : {}),
    };
  } finally {
    clearTimeout(deadline);
    await helper.close();
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
