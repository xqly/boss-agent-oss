import { setTimeout as wait } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { create as createQr } from 'qrcode';

export interface FeishuRegistrationQr {
  url: string;
  expires_at: number;
  /** Modules only; the page draws the image locally with a four-module quiet zone. */
  qr: string[];
}

export interface FeishuRegistrationOptions {
  signal: AbortSignal;
  onQRCodeReady: (info: FeishuRegistrationQr) => void;
}

export interface FeishuRegistrationResult {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
  operatorOpenId: string;
}

export class FeishuRegistrationError extends Error {
  constructor(readonly code: 'cancelled' | 'expired' | 'denied' | 'failed') {
    super(code);
    this.name = 'FeishuRegistrationError';
  }
}

const ACCOUNTS = {
  feishu: 'https://accounts.feishu.cn',
  lark: 'https://accounts.larksuite.com',
};
const ENDPOINT = '/oauth/v1/app/registration';
const ADDONS = {
  preset: false,
  scopes: {
    tenant: ['im:message.p2p_msg:readonly', 'im:message:send_as_bot', 'im:resource'],
    user: [],
  },
  events: { items: { tenant: ['im.message.receive_v1'], user: [] } },
  callbacks: { items: ['card.action.trigger'] },
};

interface RegistrationDependencies {
  fetch?: typeof fetch;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * The device-registration protocol used by the official SDK's registerApp.
 * Its preset includes the subscriptions as well as the permissions. A local
 * transport bounds and aborts every request, including the initial request;
 * device codes, credentials and upstream error bodies never reach the page.
 */
export async function registerFeishuApp(
  options: FeishuRegistrationOptions,
  deps: RegistrationDependencies = {},
): Promise<FeishuRegistrationResult> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal.addEventListener('abort', abort, { once: true });
  if (options.signal.aborted) abort();
  let expiry: NodeJS.Timeout | undefined;
  try {
    const begun = await request('feishu', {
      action: 'begin', archetype: 'PersonalAgent', auth_method: 'client_secret',
      request_user_info: 'open_id tenant_brand',
    }, controller.signal, deps.fetch);
    if (begun.error || typeof begun.device_code !== 'string' || !begun.device_code) throw new FeishuRegistrationError('failed');
    const expiresIn = seconds(begun.expire_in ?? begun.expires_in, 600, 600);
    const expiresAt = Date.now() + expiresIn * 1000;
    expiry = setTimeout(abort, expiresIn * 1000);
    expiry.unref();
    const url = confirmationUrl(begun.verification_uri_complete);
    const matrix = createQr(url, { errorCorrectionLevel: 'M' }).modules;
    if (controller.signal.aborted) throw new FeishuRegistrationError('cancelled');
    options.onQRCodeReady({
      url, expires_at: expiresAt,
      qr: Array.from({ length: matrix.size }, (_, row) =>
        Array.from({ length: matrix.size }, (_, col) => matrix.get(row, col) ? '1' : '0').join('')),
    });
    let domain: 'feishu' | 'lark' = 'feishu';
    let interval = seconds(begun.interval, 5, 60);
    let delay = false;
    while (!controller.signal.aborted) {
      if (delay) {
        await (deps.wait ?? (async (ms, signal) => { await wait(ms, undefined, { signal }); }))(interval * 1000, controller.signal);
      }
      delay = true;
      const polled = await request(domain, {
        action: 'poll', device_code: begun.device_code,
      }, controller.signal, deps.fetch);
      const info = object(polled.user_info);
      if (info.tenant_brand === 'lark' && domain === 'feishu') {
        domain = 'lark';
        delay = false;
        continue;
      }
      if (polled.error === 'authorization_pending') continue;
      if (polled.error === 'slow_down') {
        interval = Math.min(60, interval + 5);
        continue;
      }
      if (polled.error === 'access_denied') throw new FeishuRegistrationError('denied');
      if (polled.error === 'expired_token' || polled.error === 'invalid_grant') throw new FeishuRegistrationError('expired');
      if (polled.error) throw new FeishuRegistrationError('failed');
      if (!polled.client_id || !polled.client_secret) continue;
      if (typeof polled.client_id !== 'string' || !/^cli_[A-Za-z0-9_-]+$/.test(polled.client_id) ||
        typeof polled.client_secret !== 'string' || !polled.client_secret.trim() ||
        polled.client_secret.length > 4096 || /[\0\r\n]/.test(polled.client_secret) ||
        typeof info.open_id !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(info.open_id) ||
        (info.tenant_brand !== undefined && info.tenant_brand !== domain)) throw new FeishuRegistrationError('failed');
      if (controller.signal.aborted) break;
      return {
        appId: polled.client_id, appSecret: polled.client_secret.trim(),
        domain, operatorOpenId: info.open_id,
      };
    }
    throw new FeishuRegistrationError(options.signal.aborted ? 'cancelled' : 'expired');
  } catch (error) {
    if (controller.signal.aborted) throw new FeishuRegistrationError(options.signal.aborted ? 'cancelled' : 'expired');
    if (error instanceof FeishuRegistrationError) throw error;
    throw new FeishuRegistrationError('failed');
  } finally {
    clearTimeout(expiry);
    options.signal.removeEventListener('abort', abort);
  }
}

function confirmationUrl(value: unknown): string {
  if (typeof value !== 'string') throw new FeishuRegistrationError('failed');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
    !['feishu.cn', 'larksuite.com'].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    throw new FeishuRegistrationError('failed');
  }
  url.searchParams.set('from', 'sdk');
  url.searchParams.set('source', 'node-sdk/boss-agent');
  url.searchParams.set('tp', 'sdk');
  url.searchParams.set('name', 'Boss Agent');
  url.searchParams.set('createOnly', 'true');
  url.searchParams.set('addons', gzipSync(JSON.stringify(ADDONS)).toString('base64url'));
  return url.toString();
}

function seconds(value: unknown, fallback: number, cap: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(cap, Math.max(1, Math.floor(value))) : fallback;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function request(
  domain: 'feishu' | 'lark',
  fields: Record<string, string>,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const timeout = setTimeout(abort, 15_000);
  timeout.unref();
  try {
    const response = await fetcher(`${ACCOUNTS[domain]}${ENDPOINT}`, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
    const data = object(await response.json());
    if ((!response.ok && !data.error) || Object.keys(data).length === 0) throw new FeishuRegistrationError('failed');
    return data;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}
