import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { bossHome, defaultConfigPath } from '@boss/daemon';
import { hubEndpoints } from '@boss/hub';
import { english } from '@boss/i18n';

export type ConnectorKind = 'telegram' | 'feishu' | 'dingtalk';

export interface InitOptions {
  configPath?: string;
  projectName?: string;
  projectCwd?: string;
  connector?: ConnectorKind;
  /**
   * The Hub this Node should join. Bound Nodes always use the Hub's Connectors.
   */
  hubUrl?: string;
  force?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface InitResult {
  configPath: string;
  /** The credential files the Operator has to fill in. */
  secretPaths: string[];
  connector: ConnectorKind | null;
  created: boolean;
  /** Steps only the Operator can take, in order, worded for this platform. */
  nextSteps: string[];
  /**
   * The `hub` section, for a config that already exists: joining a Hub is an edit to
   * it rather than a reason to overwrite it.
   */
  hubSnippet: string | null;
}

export function runInit(options: InitOptions = {}): InitResult {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? defaultConfigPath(env);
  const home = bossHome(env);
  // A Node told only about a Hub answers only to the Hub; one told nothing gets the
  // IM bot it always did.
  const connector = options.hubUrl ? null : (options.connector ?? 'telegram');
  const cwd = options.projectCwd ?? process.cwd();
  const name = options.projectName ?? (basename(cwd) || 'default');

  const im = connector ? connectorTemplate(connector, home) : null;
  const hub = options.hubUrl ? hubTemplate(options.hubUrl, home) : null;
  const secretPaths = [im?.secretPath, hub?.tokenPath].filter((path): path is string => path !== undefined);
  const nextSteps = (im?.nextSteps ?? hub?.nextSteps ?? []).flatMap((step) => step === 'boss start' ? [english.t('recovery.startExecutionStep'), step] : [step]);
  const hubSnippet = hub ? JSON.stringify({ hub: hub.hubConfig }, null, 2) : null;

  if (existsSync(configPath) && !options.force) {
    return { configPath, secretPaths, connector, created: false, nextSteps, hubSnippet };
  }

  const config = {
    maxWarmSessions: 3,
    idleTimeoutMs: 30 * 60_000,
    // Re-notification heartbeats. An Approval never expires (ADR-0004); these stop
    // it rotting unseen.
    reminderScheduleMs: [3_600_000, 21_600_000, 86_400_000],
    approvalHardCapMs: null,
    logLevel: 'info',
    // What the bots speak, as a tag such as "zh-CN"; null is English.
    language: null,
    // The first agent the Leader can run, Claude Code before Codex (ADR-0050).
    agent: {
      kind: 'auto',
      model: null,
    },
    projects: [{ name, cwd, description: null, model: null }],
    ...(im ? { connector: im.connectorConfig } : {}),
    ...(hub ? { hub: hub.hubConfig } : {}),
  };

  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return { configPath, secretPaths, connector, created: true, nextSteps, hubSnippet };
}

function hubTemplate(url: string, home: string): { tokenPath: string; hubConfig: Record<string, unknown>; nextSteps: string[] } {
  // Refuse plain text to another machine now, not at the first start.
  hubEndpoints(url, false);
  const tokenPath = join(home, 'hub-node.token');
  return {
    tokenPath,
    hubConfig: { url, tokenPath },
    nextSteps: [
      english.t('hubConfig.enrolStep', { path: tokenPath }),
      english.t('hubConfig.connectorIgnored'),
      'boss start',
      'boss doctor',
    ],
  };
}

function connectorTemplate(
  connector: ConnectorKind,
  home: string,
): { secretPath: string; connectorConfig: Record<string, unknown>; nextSteps: string[] } {
  switch (connector) {
    case 'telegram': {
      const secretPath = join(home, 'telegram.token');
      return {
        secretPath,
        connectorConfig: {
          kind: 'telegram',
          tokenPath: secretPath,
          // Pin this once you know it: /start will tell you. Leaving it null lets the
          // first person to message the bot claim it.
          operatorId: null,
        },
        nextSteps: [
          `Create a bot with @BotFather and save the token:\ninstall -m 600 /dev/stdin ${secretPath} <<< '<your token>'`,
          'boss start',
          'Send /start to your bot, then put the id it prints into\nconnector.operatorId so nobody else can claim it.',
          'boss doctor',
        ],
      };
    }
    case 'feishu': {
      const secretPath = join(home, 'feishu.secret');
      return {
        secretPath,
        connectorConfig: {
          kind: 'feishu',
          appId: '',
          appSecretPath: secretPath,
          // "feishu" → open.feishu.cn; "lark" → open.larksuite.com.
          domain: 'feishu',
          // Pin this once you know it: /whoami will tell you. Leaving it null lets
          // the first person to message the bot claim it.
          operatorOpenId: null,
        },
        nextSteps: [
          'Create a self-built app at open.feishu.cn and enable the Bot capability.',
          `Put the App ID into connector.appId and save the secret:\ninstall -m 600 /dev/stdin ${secretPath} <<< '<your app secret>'`,
          'boss start',
          // The console saves a long-connection mode only while one is connected, so
          // this has to come after the start. The callback is the step people miss:
          // without it Feishu shows every card with its buttons hidden.
          'With Boss Agent running, open Events & Callbacks (事件与回调) in the app.\nUnder Event configuration (事件配置), choose the long connection and add\nim.message.receive_v1. Under Callback configuration (回调配置), choose the\nlong connection too and add card.action.trigger (卡片回传交互): without\nit the cards arrive with no buttons. Then create and publish a version.',
          'Message the bot, then put the open_id it prints into\nconnector.operatorOpenId so nobody else can claim it.',
          'boss doctor',
        ],
      };
    }
    case 'dingtalk': {
      const secretPath = join(home, 'dingtalk.secret');
      return {
        secretPath,
        connectorConfig: {
          kind: 'dingtalk',
          clientId: '',
          clientSecretPath: secretPath,
          // Pin this once you know it: /whoami will tell you. Leaving it null lets
          // the first person to message the bot claim it.
          operatorStaffId: null,
        },
        nextSteps: [
          'Create an enterprise-internal app at open.dingtalk.com, add the Robot\ncapability, and set its message receive mode to Stream.',
          `Put the Client ID (AppKey) into connector.clientId and save the secret:\ninstall -m 600 /dev/stdin ${secretPath} <<< '<your client secret>'`,
          'boss start',
          'Message the robot, then put the staff id it prints into\nconnector.operatorStaffId so nobody else can claim it.',
          'boss doctor',
        ],
      };
    }
  }
}
