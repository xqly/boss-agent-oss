import type { FileInfo } from '@boss/protocol';
import { audioDuration } from '@boss/connector-common';
import type { Logger } from '@boss/protocol';
import type { ActionButton } from './render.js';

/**
 * The outbound half of the DingTalk transport, as the Connector uses it.
 *
 * Deliberately small, and deliberately an interface: the Connector never speaks
 * HTTP directly, so the tests inject a recording fake and the access-token cache,
 * the batch-send envelope and the error handling stay in one place. What each
 * method *says* — the message copy — is decided above this seam and shared with the
 * other Connectors (`@boss/connector-common`); this file only knows how to put a
 * message on the wire.
 *
 * An outcome is a follow-up message. Explicit file previews use media uploads,
 * independently of the existing long-output rendering.
 */
export interface DingTalkApi {
  sendMedia?(staffId: string, file: FileInfo, data: Uint8Array): Promise<'native' | 'file' | 'unsupported'>;
  /** Send a markdown message to a staff id. */
  sendMarkdown(staffId: string, title: string, text: string): Promise<void>;
  /** Send an ActionCard: markdown plus buttons whose URLs are `dtmd://` commands. */
  sendActionCard(staffId: string, card: { title: string; text: string; buttons: ActionButton[] }): Promise<void>;
  /**
   * Prove the credential works and return an identity for `boss doctor`. There is
   * no cheap "who am I" call for a custom robot, so this fetches an access token —
   * the same thing every send needs — and reports the robotCode. null is never
   * returned; a broken credential throws.
   */
  reach(): Promise<string>;
}

/** A DingTalk OpenAPI error with the business code/message surfaced, never the secret. */
export class DingTalkError extends Error {
  constructor(
    readonly method: string,
    readonly code: string | number | null,
    readonly detail: string,
  ) {
    super(`${method} failed${code === null ? '' : ` (${code})`}: ${detail}`);
    this.name = 'DingTalkError';
  }
}

export interface RobotApiOptions {
  clientId: string;
  clientSecret: string;
  robotCode: string;
  /** Overrides the default `https://api.dingtalk.com` — a proxy or a test server. */
  apiBaseUrl?: string | null;
  logger: Logger;
}

const DEFAULT_BASE = 'https://api.dingtalk.com';

/**
 * The real robot, over DingTalk's v1.0 OpenAPI.
 *
 * The access token is cached until shortly before it expires: it is fetched with
 * the client secret, and re-fetching it on every send would both waste the call and
 * put the credential on the wire more often than it needs to be. The secret appears
 * in exactly one request body and never in a log line or an error (ARCHITECTURE §5).
 */
export class DingTalkRobotApi implements DingTalkApi {
  private readonly base: string;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly options: RobotApiOptions) {
    this.base = (options.apiBaseUrl ?? DEFAULT_BASE).replace(/\/$/, '');
  }

  async sendMarkdown(staffId: string, title: string, text: string): Promise<void> {
    await this.batchSend(staffId, 'sampleMarkdown', { title, text });
  }

  async sendActionCard(staffId: string, card: { title: string; text: string; buttons: ActionButton[] }): Promise<void> {
    // `sampleActionCard6` is the multi-button template; its buttons are a `button_list`
    // of title + action_url. The URLs are `dtmd://` links, which is what makes a tap
    // come back as a message rather than a callback this Node could never receive.
    await this.batchSend(staffId, 'sampleActionCard6', {
      title: card.title,
      text: card.text,
      button_list: card.buttons.slice(0, 6).map((button) => ({ title: button.title, action_url: button.url })),
    });
  }

  async sendMedia(staffId: string, file: FileInfo, data: Uint8Array): Promise<'native' | 'file' | 'unsupported'> {
    if (file.size === 0 || file.size > 20_000_000) return 'unsupported';
    const duration = file.kind === 'audio' && ['audio/mpeg', 'audio/amr'].includes(file.mime) ? await audioDuration(data, file.mime) : null;
    const voice = duration !== null && duration > 0 && duration <= 60_000 && file.size <= 2_000_000;
    const token = await this.accessToken(false);
    const form = new FormData();
    form.set('media', new Blob([new Uint8Array(data)], { type: file.mime }), file.name);
    // OAPI media ids remain private to this application; no public file URL is created.
    const legacyBase = this.options.apiBaseUrl ?? 'https://oapi.dingtalk.com';
    const response = await fetch(`${legacyBase}/media/upload?access_token=${encodeURIComponent(token)}&type=${voice ? 'voice' : 'file'}`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(60_000),
    }).catch(() => { throw new DingTalkError('media/upload', null, 'upload failed'); });
    const body = await response.json().catch(() => null) as { errcode?: number; media_id?: string } | null;
    if (!response.ok || body?.errcode || !body?.media_id) throw new DingTalkError('media/upload', body?.errcode ?? response.status, 'upload failed');
    if (voice) await this.batchSend(staffId, 'sampleAudio', { mediaId: body.media_id, duration: String(Math.round(duration!)) });
    else await this.batchSend(staffId, 'sampleFile', { mediaId: body.media_id, fileName: file.name, fileType: file.name.split('.').pop() ?? '' });
    return voice ? 'native' : 'file';
  }

  async reach(): Promise<string> {
    await this.accessToken(true);
    return this.options.robotCode;
  }

  private async batchSend(staffId: string, msgKey: string, param: Record<string, unknown>): Promise<void> {
    const token = await this.accessToken(false);
    await this.call('robot/oToMessages/batchSend', '/v1.0/robot/oToMessages/batchSend', token, {
      robotCode: this.options.robotCode,
      userIds: [staffId],
      msgKey,
      msgParam: JSON.stringify(param),
    });
  }

  /** Fetches, caches and refreshes the access token. `force` ignores the cache. */
  private async accessToken(force: boolean): Promise<string> {
    const now = Date.now();
    if (!force && this.token && this.token.expiresAt > now) return this.token.value;
    let response: Response;
    try {
      response = await fetch(`${this.base}/v1.0/oauth2/accessToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appKey: this.options.clientId, appSecret: this.options.clientSecret }),
      });
    } catch (error) {
      throw new DingTalkError('oauth2/accessToken', null, error instanceof Error ? error.message : String(error));
    }
    const body = (await response.json().catch(() => null)) as { accessToken?: string; expireIn?: number; code?: string; message?: string } | null;
    if (!response.ok || !body?.accessToken) {
      // Never echo what we sent: the body carried the secret.
      throw new DingTalkError('oauth2/accessToken', body?.code ?? response.status, body?.message ?? 'no accessToken in the response');
    }
    // A minute of slack, so a token never expires mid-send.
    this.token = { value: body.accessToken, expiresAt: now + Math.max((body.expireIn ?? 7200) - 60, 60) * 1_000 };
    return body.accessToken;
  }

  private async call(method: string, path: string, token: string, payload: Record<string, unknown>): Promise<void> {
    let response: Response;
    try {
      response = await fetch(`${this.base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-acs-dingtalk-access-token': token },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      throw new DingTalkError(method, null, error instanceof Error ? error.message : String(error));
    }
    if (response.ok) return;
    const body = (await response.json().catch(() => null)) as { code?: string; message?: string } | null;
    throw new DingTalkError(method, body?.code ?? response.status, body?.message ?? 'request failed');
  }
}
