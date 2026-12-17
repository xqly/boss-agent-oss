import type { MessageKey } from '@boss/i18n';

/**
 * Account settings for an upstream, supplied by the composer. The Hub and its page
 * render this description without learning a transport or accepting file paths.
 * Credentials are write-only; a view contains only the fact that one is saved.
 */
export interface ChannelField {
  name: string;
  labelKey: MessageKey;
  hintKey?: MessageKey;
  required?: boolean;
  secret?: boolean;
  advanced?: boolean;
  options?: Array<{ value: string; labelKey: MessageKey }>;
}

export interface ChannelDefinition {
  kind: string;
  nameKey: MessageKey;
  consoleUrl: string;
  fields: ChannelField[];
  bindingField: string;
  before: MessageKey[];
  after: MessageKey[];
  /** What daily use is like on this upstream in particular, for the page's Help. */
  usage?: MessageKey[];
  /** A provider can obtain and save credentials after a scan on its own official page. */
  scan?: boolean;
}

export interface ChannelScan {
  id: string;
  status: 'starting' | 'waiting' | 'saving' | 'saved' | 'cancelled' | 'expired' | 'denied' | 'failed';
  expires_at: number | null;
  verification_url: string | null;
  /** Square rows of binary QR modules; the page supplies its own quiet zone. */
  qr: string[] | null;
  error: MessageKey | null;
}

export interface ChannelView {
  definition: ChannelDefinition;
  configured: boolean;
  enabled: boolean;
  /** The receiver was started; this alone does not establish phone delivery. */
  running: boolean;
  starting?: boolean;
  secretSet: boolean;
  values: Record<string, string>;
  identity: string | null;
  operator: string | null;
  pinned: boolean;
  checked_at: number | null;
  error: MessageKey | null;
}

export interface ChannelTestResult {
  identity: string;
  checked_at: number;
}

/** Authenticated callers supply values, never a username, credential path or URL. */
export interface ChannelSetup {
  list(userId: string): ChannelView[];
  save(userId: string, kind: string, input: Record<string, unknown>): Promise<ChannelView>;
  test(userId: string, kind: string, input: Record<string, unknown>): Promise<ChannelTestResult>;
  reconnect(userId: string, kind: string): Promise<ChannelView>;
  remove(userId: string, kind: string): Promise<void>;
  beginScan?(userId: string, kind: string): Promise<ChannelScan>;
  scan?(userId: string, kind: string): ChannelScan | null;
  cancelScan?(userId: string, kind: string): Promise<ChannelScan | null>;
}

/** Only catalog-backed, credential-free failures cross the account API. */
export class ChannelSetupError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly key: MessageKey,
  ) {
    super(key);
    this.name = 'ChannelSetupError';
  }
}
