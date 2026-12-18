import { parseBuffer } from 'music-metadata';
import { randomBytes } from 'node:crypto';
import { basename, isAbsolute, resolve } from 'node:path';
import { FileAccessError, FileClient, FILE_BYTES_LIMIT, turnCompletion, fileHash, fileReference, inlineFileReference, type ControlEvent, type FileAccess, type FileInfo, type NotificationCategory, type NotificationGate } from '@boss/protocol';
import type { BossTranslator } from '@boss/i18n';
import { parseInline, parseMarkdown, type MdInline } from './markdown.js';
import type { KnownSession } from './inventory.js';

export interface FileButton { label: string; command?: string; url?: string }
interface Action { node: string | null; path: string | null; kind: 'list' | 'preview' | 'references'; references?: Action[]; page?: number; line?: number | null; at?: number }

/** The same explicit browsing flow on every surface; adapters own the media wire format. */
export class FileInbox {
  private actions = new Map<string, Action>();
  private offered = new Set<string>();
  private output = new Map<string, string>();
  private controller: AbortController | null = null;
  private stopped = false;
  constructor(private readonly deps: {
    access?: FileAccess;
    i18n: BossTranslator;
    sessions: ReadonlyMap<string, KnownSession>;
    /** The User's choice; the files offered after a Turn are a category of their own (ADR-0029). */
    notifications?: NotificationGate;
    /** Every message names its category (ADR-0044): an answer to the Operator's own command or tap, or the offer after a Turn. */
    say(text: string, buttons: FileButton[], category: NotificationCategory): Promise<unknown>;
    deliver(file: FileInfo, data: Uint8Array, category: NotificationCategory): Promise<'native' | 'file' | 'unsupported'>;
  }) {}
  stop(): void { this.stopped = true; this.controller?.abort(); this.actions.clear(); this.output.clear(); }
  start(): void { this.stopped = false; }
  private ref(action: Action): FileButton {
    for (const [id, entry] of this.actions) if (Date.now() - entry.at! > 86400000) this.actions.delete(id);
    const id = randomBytes(8).toString('hex');
    this.actions.set(id, { ...action, at: Date.now() });
    while (this.actions.size > 500) this.actions.delete(this.actions.keys().next().value!);
    return { label: '', command: `/files --ref ${id}` };
  }
  private button(label: string, action: Action): FileButton { return { ...this.ref(action), label: Array.from(label).length > 40 ? Array.from(label).slice(0, 39).join('') + '…' : label }; }
  /** An answer to what the Operator asked for. */
  private async say(text: string, buttons: FileButton[] = []): Promise<void> {
    if (!this.stopped) await this.deps.say(text, buttons, 'reply');
  }
  async text(verb: string | null, argument: string): Promise<boolean> {
    if (verb !== '/files' && verb !== '/preview') return false;
    if (this.controller) { await this.say(this.deps.i18n.t('files.busy')); return true; }
    const controller = this.controller = new AbortController();
    try {
      if (!this.deps.access) throw new FileAccessError('unsupported');
      const reference = /^--ref ([a-f\d]{16})$/.exec(argument);
      if (reference) {
        const action = this.actions.get(reference[1]!);
        if (!action || Date.now() - action.at! > 86400000) await this.say(this.deps.i18n.t('files.expired'));
        else await this.run(action, controller.signal);
        return true;
      }
      let node: string | null = null;
      let cwd: string | null = null;
      const flag = /^(--node|--session)\s+(\S+)(?:\s+|$)/.exec(argument);
      if (flag) {
        argument = argument.slice(flag[0].length);
        if (flag[1] === '--node') node = flag[2]!;
        else {
          const matches = [...this.deps.sessions].filter(([id]) => id === flag[2] || id.startsWith(flag[2]!));
          if (matches.length !== 1) throw new FileAccessError('invalid');
          const [id, session] = matches[0]!;
          cwd = session.cwd ?? null;
          node = id.includes('~') ? id.slice(id.lastIndexOf('~') + 1) : null;
        }
      }
      if (argument.startsWith('--') || verb === '/preview' && !argument) { await this.say(this.deps.i18n.t('files.usage')); return true; }
      if (/^(["']).*\1$/.test(argument)) argument = argument.slice(1, -1);
      const ref = argument ? fileReference(argument) : null;
      let path = ref?.path ?? (argument || null);
      if (path && !isAbsolute(path) && !path.startsWith('~/') && path !== '~') {
        if (!cwd) throw new FileAccessError('invalid');
        path = resolve(cwd, path);
      }
      await this.run({ node, path, kind: verb === '/files' ? 'list' : 'preview', line: ref?.line }, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) await this.say(error instanceof FileAccessError ? this.deps.i18n.t(`files.error.${error.code}`) : this.deps.i18n.t('files.failed'));
    } finally { if (this.controller === controller) this.controller = null; }
    return true;
  }
  private async run(action: Action, signal: AbortSignal): Promise<void> {
    const t = this.deps.i18n.t;
    if (action.kind === 'references') {
      const refs = action.references ?? [];
      const page = action.page ?? 0;
      const buttons = refs.slice(page * 4, page * 4 + 4).map((entry) => this.button(basename(entry.path!), entry));
      if (page) buttons.push(this.button(t('files.previous'), { ...action, page: page - 1 }));
      if ((page + 1) * 4 < refs.length) buttons.push(this.button(t('files.next'), { ...action, page: page + 1 }));
      await this.say(t('files.previewFiles'), buttons);
      return;
    }
    let { node } = action;
    const access = this.deps.access!;
    const nodes = await access.nodes();
    signal.throwIfAborted();
    if (node && !nodes.some((entry) => entry.name === node)) throw new FileAccessError('forbidden');
    if (node && !nodes.find((entry) => entry.name === node)!.online) throw new FileAccessError('offline');
    if (!node) {
      if (!nodes.length) throw new FileAccessError('offline');
      if (nodes.length === 1) node = nodes[0]!.name;
      else {
        const page = action.page ?? 0;
        const buttons = nodes.slice(page * 4, page * 4 + 4).map((entry) => this.button(entry.name, { ...action, node: entry.name, page: 0 }));
        if (page) buttons.push(this.button(t('files.previous'), { ...action, node: null, page: page - 1 }));
        if ((page + 1) * 4 < nodes.length) buttons.push(this.button(t('files.next'), { ...action, node: null, page: page + 1 }));
        await this.say(t('files.chooseNode'), buttons);
        return;
      }
    }
    const client = new FileClient((operation, requestSignal) => access.request(node, operation, requestSignal));
    if (action.kind === 'list') {
      const listing = await client.list(action.path, signal);
      const page = action.page ?? 0;
      const buttons = listing.entries.slice(page * 3, page * 3 + 3).map((entry) => this.button(`${entry.kind === 'directory' ? '📁 ' : ''}${entry.name}`, { node, path: entry.path, kind: entry.kind === 'directory' ? 'list' : 'preview' }));
      if (listing.parent) buttons.push(this.button(t('files.up'), { node, path: listing.parent, kind: 'list' }));
      if (page) buttons.push(this.button(t('files.previous'), { node, path: listing.path, kind: 'list', page: page - 1 }));
      if ((page + 1) * 3 < listing.entries.length) buttons.push(this.button(t('files.next'), { node, path: listing.path, kind: 'list', page: page + 1 }));
      await this.say(`${listing.path}${listing.entries.length ? '' : `\n${t('files.empty')}`}${listing.truncated ? `\n${t('files.directoryTruncated')}` : ''}`, buttons);
      return;
    }
    if (!action.path) throw new FileAccessError('invalid');
    const preview = await client.preview(action.path, signal);
    const { file } = preview;
    const buttons: FileButton[] = access.publicUrl && node ? [{ label: t('files.web'), url: access.publicUrl + fileHash(node, file.path, action.line) }] : [];
    let body = t('files.metadata', { name: file.name, size: file.size });
    if (preview.text !== null) {
      const text = preview.text.split('\n').slice(Math.max(0, (action.line ?? 1) - 1), Math.max(0, (action.line ?? 1) - 1) + 60).join('\n').slice(0, 2000);
      const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
      body += `\n${fence}${file.language ?? ''}\n${text}\n${fence}`;
      if (preview.truncated || text.length < preview.text.length) body += `\n${t('files.snippetTruncated')}`;
    }
    await this.say(body, buttons);
    if (file.size > FILE_BYTES_LIMIT) { await this.say(t('files.limit')); return; }
    const content = await client.content(file.path, signal);
    signal.throwIfAborted();
    const delivered = await this.deps.deliver(content.file, content.data, 'reply');
    if (delivered === 'unsupported') await this.say(t('files.error.unsupported') + (buttons.length ? '' : `\n${t('files.noWeb')}`), buttons);
  }
  /** References are offered after a Turn, and never uploaded until the Operator taps. */
  async handle(event: ControlEvent): Promise<void> {
    if (!this.deps.access || this.stopped) return;
    if (event.type === 'turn.started') { this.output.delete(event.session_id); return; }
    if (event.type === 'turn.output') { this.output.set(event.session_id, ((this.output.get(event.session_id) ?? '') + '\n' + event.text).slice(-256 * 1024));
      while (this.output.size > 100) this.output.delete(this.output.keys().next().value!); return; }
    if (event.type !== 'turn.completed' && event.type !== 'session.settled') return;
    const completion = turnCompletion(event, this.deps.sessions.get(event.session_id)?.origin);
    if (!completion) return;
    const text = ((this.output.get(event.session_id) ?? '') + '\n' + (completion.result ?? '')).slice(-512 * 1024);
    this.output.delete(event.session_id);
    const category = this.deps.notifications?.filesCategory(event) ?? 'files';
    if (this.deps.notifications && !this.deps.notifications.allows(category)) return;
    const key = `${event.session_id}:${event.type}:${event.type === 'turn.completed' ? event.turn_id : event.ts}`;
    if (this.offered.has(key)) return;
    this.offered.add(key);
    while (this.offered.size > 100) this.offered.delete(this.offered.values().next().value!);
    const cwd = this.deps.sessions.get(event.session_id)?.cwd;
    const node = event.session_id.includes('~') ? event.session_id.slice(event.session_id.lastIndexOf('~') + 1) : null;
    const found = new Map<string, Action>();
    const inspect = (tokens: MdInline[]) => {
      for (const token of tokens) {
        // Only a link's destination offers a file, never code in its label.
        if ('children' in token && token.kind !== 'link') inspect(token.children);
        const ref = token.kind === 'link' ? fileReference(token.href, true) : token.kind === 'code' ? inlineFileReference(token.text) : null;
        if (!ref || found.size >= 50) continue;
        const path = isAbsolute(ref.path) || ref.path.startsWith('~/') ? ref.path : cwd ? resolve(cwd, ref.path) : null;
        if (path) found.set(path, { kind: 'preview', node, path, line: ref.line });
      }
    };
    for (const block of parseMarkdown(text)) {
      if (block.kind === 'code' || block.kind === 'rule') continue;
      const lines = block.kind === 'paragraph' || block.kind === 'quote' ? block.lines : block.kind === 'list' ? block.items.map((item) => item.text) : block.kind === 'table' ? [...block.header, ...block.rows.flat()] : [block.text];
      for (const line of lines) inspect(parseInline(line));
    }
    if (found.size && !this.stopped) await this.deps.say(this.deps.i18n.t('files.previewFiles'), found.size > 5
      ? [this.button(this.deps.i18n.t('files.previewFiles'), { kind: 'references', node, path: null, references: [...found.values()] })]
      : [...found].map(([path, action]) => this.button(basename(path), action)), category);
  }
}

export async function audioDuration(data: Uint8Array, mime: string): Promise<number | null> {
  try { const result = await parseBuffer(data, { mimeType: mime }, { duration: true, skipCovers: true });
    return Number.isFinite(result.format.duration) ? result.format.duration! * 1000 : null;
  } catch { return null; }
}
