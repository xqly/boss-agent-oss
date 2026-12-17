import { ChannelSetupError, type ChannelDefinition, type ChannelField } from '@boss/hub';
import { FeishuRegistrationError, registerFeishuApp } from '@boss/connector-feishu';

export interface ChannelRegistrationOptions {
  signal: AbortSignal;
  onQRCodeReady: (info: { url: string; expires_at: number; qr: string[] }) => void;
}

/** Transport details stay in the composer; the page receives only form descriptions. */
export interface ChannelSpec {
  definition: ChannelDefinition;
  secret: string;
  secretPath: string;
  secretEnv: string;
  operatorKey: string;
  register?: (options: ChannelRegistrationOptions) => Promise<Record<string, string>>;
}

const project: ChannelField = {
  name: 'defaultProject', labelKey: 'web.channels.defaultProject', hintKey: 'web.channels.defaultProjectFormat', advanced: true,
};

export const CHANNEL_SPECS: ChannelSpec[] = [
  {
    secret: 'appSecret',
    secretPath: 'appSecretPath',
    secretEnv: 'BOSS_FEISHU_APP_SECRET',
    operatorKey: 'operator_open_id',
    async register(options) {
      try {
        const result = await registerFeishuApp(options);
        return {
          appId: result.appId, appSecret: result.appSecret,
          domain: result.domain, operatorOpenId: result.operatorOpenId,
        };
      } catch (error) {
        const code = error instanceof FeishuRegistrationError ? error.code : 'failed';
        const keys = {
          cancelled: 'web.channels.scan.cancelled', expired: 'web.channels.scan.expired',
          denied: 'web.channels.scan.denied', failed: 'web.channels.scan.failed',
        } as const;
        throw new ChannelSetupError(422, code, keys[code]);
      }
    },
    definition: {
      kind: 'feishu',
      scan: true,
      nameKey: 'web.channels.feishu.name',
      consoleUrl: 'https://open.feishu.cn/app',
      bindingField: 'operatorOpenId',
      before: ['web.channels.feishu.create', 'web.channels.feishu.permissions'],
      after: ['web.channels.feishu.events', 'web.channels.feishu.callbacks', 'web.channels.feishu.publish', 'web.channels.bindSteps'],
      usage: [
        'web.help.feishu.chat', 'web.help.feishu.buttons', 'web.help.feishu.edited', 'web.help.feishu.stop',
        'web.help.feishu.long', 'feishu.helpWhoami',
      ],
      fields: [
        { name: 'appId', labelKey: 'web.channels.feishu.appId', required: true },
        { name: 'appSecret', labelKey: 'web.channels.feishu.secret', required: true, secret: true },
        {
          name: 'domain', labelKey: 'web.channels.feishu.domain', advanced: true,
          options: [
            { value: 'feishu', labelKey: 'web.channels.feishu.name' },
            { value: 'lark', labelKey: 'web.channels.feishu.lark' },
          ],
        },
        { name: 'operatorOpenId', labelKey: 'web.channels.operator', hintKey: 'web.channels.feishu.operatorHint', advanced: true },
        project,
      ],
    },
  },
  {
    secret: 'token',
    secretPath: 'tokenPath',
    secretEnv: 'BOSS_TELEGRAM_TOKEN',
    operatorKey: 'operator_id',
    definition: {
      kind: 'telegram',
      nameKey: 'web.channels.telegram.name',
      consoleUrl: 'https://t.me/BotFather',
      bindingField: 'operatorId',
      before: ['web.channels.telegram.create'],
      after: ['web.channels.telegram.exclusive', 'web.channels.bindSteps'],
      usage: [
        'web.help.telegram.draft', 'web.help.telegram.presses', 'web.help.telegram.onePoller',
        'web.help.telegram.long', 'telegram.helpWhoami',
      ],
      fields: [
        { name: 'token', labelKey: 'web.channels.telegram.token', required: true, secret: true },
        { name: 'operatorId', labelKey: 'web.channels.operator', hintKey: 'web.channels.telegram.operatorHint', advanced: true },
        project,
      ],
    },
  },
  {
    secret: 'clientSecret',
    secretPath: 'clientSecretPath',
    secretEnv: 'BOSS_DINGTALK_CLIENT_SECRET',
    operatorKey: 'operator_staff_id',
    definition: {
      kind: 'dingtalk',
      nameKey: 'web.channels.dingtalk.name',
      consoleUrl: 'https://open-dev.dingtalk.com/',
      bindingField: 'operatorStaffId',
      before: ['web.channels.dingtalk.create', 'web.channels.dingtalk.permissions'],
      after: ['web.channels.dingtalk.publish', 'web.channels.bindSteps'],
      usage: [
        'web.help.dingtalk.buttons', 'web.help.dingtalk.notEdited', 'web.help.dingtalk.six', 'web.help.dingtalk.picker',
        'web.help.dingtalk.long', 'dingtalk.helpAllow', 'dingtalk.helpWhoami',
      ],
      fields: [
        { name: 'clientId', labelKey: 'web.channels.dingtalk.clientId', required: true },
        { name: 'clientSecret', labelKey: 'web.channels.dingtalk.secret', required: true, secret: true },
        { name: 'robotCode', labelKey: 'web.channels.dingtalk.robotCode', hintKey: 'web.channels.dingtalk.robotHint', advanced: true },
        { name: 'operatorStaffId', labelKey: 'web.channels.operator', hintKey: 'web.channels.dingtalk.operatorHint', advanced: true },
        project,
      ],
    },
  },
];
