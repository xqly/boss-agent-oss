import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { describe, it } from 'node:test';
import { FeishuRegistrationError, registerFeishuApp, type FeishuRegistrationQr } from './registration.js';

const begin = {
  device_code: 'private-device-code',
  verification_uri_complete: 'https://open.feishu.cn/page/cli?user_code=confirmation',
  expires_in: 600,
  interval: 2,
};
const credentials = {
  client_id: 'cli_registered', client_secret: 'private-app-secret',
  user_info: { open_id: 'ou_scanner', tenant_brand: 'feishu' },
};

function responses(items: Array<Record<string, unknown>>) {
  const calls: Array<{ url: string; fields: URLSearchParams; signal: AbortSignal }> = [];
  const fetcher: typeof fetch = async (url, options) => {
    calls.push({ url: String(url), fields: new URLSearchParams(String(options?.body)), signal: options!.signal! });
    const data = items.shift();
    assert.ok(data, 'unexpected registration request');
    return new Response(JSON.stringify(data), { status: data.error ? 400 : 200 });
  };
  return { fetcher, calls };
}

const failure = (code: FeishuRegistrationError['code']) => (error: unknown) => {
  assert.ok(error instanceof FeishuRegistrationError);
  assert.equal(error.code, code);
  assert.equal(error.message.includes('private-'), false);
  return true;
};

describe('Feishu QR application registration', () => {
  it('requests a dedicated bot with the three IM permissions and both subscriptions, then binds the scanner', async () => {
    const f = responses([begin, { error: 'authorization_pending' }, { error: 'slow_down' }, credentials]);
    const delays: number[] = [];
    let qr: FeishuRegistrationQr | undefined;
    const result = await registerFeishuApp({
      signal: new AbortController().signal, onQRCodeReady: (info) => { qr = info; },
    }, {
      fetch: f.fetcher,
      wait: async (ms) => { delays.push(ms); },
    });
    assert.deepEqual(result, {
      appId: 'cli_registered', appSecret: 'private-app-secret', domain: 'feishu', operatorOpenId: 'ou_scanner',
    });
    assert.equal(f.calls[0]!.fields.get('request_user_info'), 'open_id tenant_brand');
    assert.equal(f.calls[0]!.fields.get('archetype'), 'PersonalAgent');
    assert.equal(f.calls[1]!.fields.get('device_code'), 'private-device-code');
    assert.deepEqual(delays, [2000, 7000]);
    assert.ok(qr);
    const url = new URL(qr.url);
    assert.equal(url.searchParams.get('createOnly'), 'true');
    assert.equal(url.searchParams.get('name'), 'Boss Agent');
    const addons = JSON.parse(gunzipSync(Buffer.from(url.searchParams.get('addons')!, 'base64url')).toString());
    assert.deepEqual(addons, {
      preset: false,
      scopes: { tenant: ['im:message.p2p_msg:readonly', 'im:message:send_as_bot', 'im:resource'], user: [] },
      events: { items: { tenant: ['im.message.receive_v1'], user: [] } },
      callbacks: { items: ['card.action.trigger'] },
    });
    assert.ok(qr.qr.length >= 21);
    assert.ok(qr.qr.every((row) => row.length === qr!.qr.length && /^[01]+$/.test(row)));
    assert.equal(JSON.stringify(qr).includes('private-'), false);
  });

  it('switches to Lark on its tenant report, before accepting credentials', async () => {
    const f = responses([
      { ...begin, expire_in: 300, expires_in: undefined },
      { error: 'authorization_pending', user_info: { tenant_brand: 'lark' } },
      { ...credentials, user_info: { open_id: 'ou_lark', tenant_brand: 'lark' } },
    ]);
    const result = await registerFeishuApp({
      signal: new AbortController().signal, onQRCodeReady() {},
    }, { fetch: f.fetcher, wait: async () => { assert.fail('domain switch should poll immediately'); } });
    assert.equal(result.domain, 'lark');
    assert.deepEqual(f.calls.map((call) => new URL(call.url).hostname), [
      'accounts.feishu.cn', 'accounts.feishu.cn', 'accounts.larksuite.com',
    ]);
  });

  it('classifies refusal and expiry without exposing upstream diagnostics', async () => {
    for (const [error, code] of [['access_denied', 'denied'], ['expired_token', 'expired'], ['invalid_grant', 'expired'], ['unknown', 'failed']] as const) {
      const f = responses([begin, { error, error_description: 'private-app-secret in a diagnostic' }]);
      await assert.rejects(registerFeishuApp({
        signal: new AbortController().signal, onQRCodeReady() {},
      }, { fetch: f.fetcher }), failure(code));
    }
  });

  it('refuses unsafe confirmation URLs and unpinned or contradictory registration results', async () => {
    for (const verification_uri_complete of [
      'http://open.feishu.cn/page/cli', 'https://open.feishu.cn.evil.test/page/cli',
      'https://user:password@open.feishu.cn/page/cli', 'javascript:alert(1)',
    ]) {
      const f = responses([{ ...begin, verification_uri_complete }]);
      await assert.rejects(registerFeishuApp({
        signal: new AbortController().signal, onQRCodeReady() { assert.fail('unsafe QR was shown'); },
      }, { fetch: f.fetcher }), failure('failed'));
      assert.equal(f.calls.length, 1);
    }
    for (const user_info of [{}, { open_id: 'untrusted' }, { open_id: 'ou_scanner', tenant_brand: 'unknown' }]) {
      const f = responses([begin, { ...credentials, user_info }]);
      await assert.rejects(registerFeishuApp({
        signal: new AbortController().signal, onQRCodeReady() {},
      }, { fetch: f.fetcher }), failure('failed'));
    }
  });

  it('aborts the initial request and ignores credentials arriving after cancellation', async () => {
    const controller = new AbortController();
    let release!: (response: Response) => void;
    let requestSignal: AbortSignal | undefined;
    const fetcher: typeof fetch = async (_url, options) => {
      requestSignal = options!.signal!;
      return new Promise<Response>((done) => { release = done; });
    };
    const result = registerFeishuApp({
      signal: controller.signal, onQRCodeReady() { assert.fail('cancelled request showed a QR'); },
    }, { fetch: fetcher });
    controller.abort();
    assert.equal(requestSignal?.aborted, true);
    release(new Response(JSON.stringify(begin)));
    await assert.rejects(result, failure('cancelled'));

    const later = new AbortController();
    const f = responses([begin]);
    const late = registerFeishuApp({ signal: later.signal, onQRCodeReady() {} }, {
      fetch: async (url, options) => {
        if (new URLSearchParams(String(options?.body)).get('action') === 'begin') return f.fetcher(url, options);
        later.abort();
        return new Response(JSON.stringify(credentials));
      },
    });
    await assert.rejects(late, failure('cancelled'));
  });
});
