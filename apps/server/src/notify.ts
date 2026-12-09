import { randomTokenHex } from './auth.js';
import { detectWindowRollover } from './calibration.js';
import {
  SQL_ALERT_KV_USER_RANGE,
  SQL_POOL_DUAL_WINDOW_QUOTA_SUM,
  SQL_Q3_USER_POOL_DUAL_WINDOW_SUM,
  SQL_Q9_CONFIG_KV_GET,
} from './db/queries.js';
import {
  formatUtcInTimezone,
  groupNotifierEnvPrefix,
  parseUtcMs,
  resolvePoolLowThresholds,
  SCHEMA_VERSION,
  toUtcIso,
  WINDOW_DURATION_SECONDS,
} from './defaults.js';
import {
  computeWindowEffectiveTiming,
  evalPersonalAlertStatus,
  formatCountdown,
  statusSeverity,
} from './fairness.js';
import type {
  AlertStatus,
  AlertWindowState,
  Env,
  ErrorCode,
  FairnessConfig,
  GroupConfig,
  GroupNotifierBinding,
  MemberDbRow,
  NotificationCategory,
  NotificationEvent,
  NotificationSeverity,
  NotifiersConfig,
  NotifyResult,
  PoolId,
  QuotaWindowRecord,
  WindowType,
} from './types.js';

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const TELEGRAM_BOT_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{4,128}$/;
// Workers' fetch only accepts 'follow' | 'manual' ('error' needs the fetch_redirect_error
// compat flag), so we ask for 'manual': redirects are never followed and the 3xx surfaces
// as a plain !res.ok failure in inspectChannelResponse.
const NO_FOLLOW_REDIRECT = 'manual' as const;

type StoredAlertWindowState = AlertWindowState & {
  repeat_step?: number;
  last_reset_at?: string | null;
};

function isDisallowedIPv4(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved 224.0.0.0/3
  return false;
}

function isDisallowedWebhookHost(hostname: string): boolean {
  const h = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (
    !h ||
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.home.arpa')
  ) {
    return true;
  }

  // IPv4 literal
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4Match) {
    return isDisallowedIPv4(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    );
  }

  // IPv6 literals & IPv6-mapped IPv4 (both dotted ::ffff:127.0.0.1 and V8 hex ::ffff:7f00:1)
  if (h.includes(':')) {
    if (h === '::1' || h === '::' || /^0(:0)*$/.test(h) || /^0(:0)*:1$/.test(h)) {
      return true;
    }
    if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return true; // ULA fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(h)) return true; // Link-local fe80::/10
    if (h.startsWith('ff')) return true; // Multicast ff00::/8

    const v4MappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (v4MappedDotted) {
      return isDisallowedIPv4(
        Number(v4MappedDotted[1]),
        Number(v4MappedDotted[2]),
        Number(v4MappedDotted[3]),
        Number(v4MappedDotted[4]),
      );
    }
    const v4MappedHex = /^(?:(?:0:){0,5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1], 16);
      const lo = parseInt(v4MappedHex[2], 16);
      return isDisallowedIPv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    // Block any other IPv4-embedded / compat IPv6 forms conservatively
    if (h.startsWith('::ffff:') || h.startsWith('64:ff9b:')) return true;
  }

  return false;
}

export function validateDirectWebhookUrl(
  raw: unknown,
  fieldLabel: string,
): { ok: true; value: string } | { ok: false; status: 400; error: ErrorCode; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `${fieldLabel} must be a string`,
    };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: '' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, status: 400, error: 'bad_request', message: `${fieldLabel} is too long` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `${fieldLabel} must be a valid https:// URL`,
    };
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `${fieldLabel} must use https://`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `${fieldLabel} cannot contain embedded credentials`,
    };
  }
  if (isDisallowedWebhookHost(parsed.hostname)) {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `${fieldLabel} cannot target local or private addresses`,
    };
  }
  return { ok: true, value: trimmed };
}

function validateTelegramBotToken(
  raw: unknown,
  fieldLabel: string,
): { ok: true; value: string } | { ok: false; status: 400; error: ErrorCode; message: string } {
  const base = validateDirectSecret(raw, fieldLabel);
  if (!base.ok) return base;
  if (base.value.length > 0 && !TELEGRAM_BOT_TOKEN_RE.test(base.value)) {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `${fieldLabel} must match <bot_id>:<token> format`,
    };
  }
  return base;
}

function escapeTelegramHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function createWebhookTimeoutSignal(ms = 5000): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

/**
 * Strip URLs, bot tokens, and query strings from error text before logging so secrets never leak.
 */
export function sanitizeNotifyError(rawError: string | null | undefined): string {
  if (!rawError) return 'unknown_error';
  return rawError
    .replace(/https?:\/\/[^\s'"]+/gi, '[redacted-url]')
    .replace(/\bbot\d+:[A-Za-z0-9_-]+/g, 'bot[redacted]')
    .slice(0, 200);
}

export function mergeNotifiersConfig(
  current: NotifiersConfig | undefined,
  incoming: NotifiersConfig | undefined,
): NotifiersConfig {
  const cur = current ?? {};
  const inc = incoming ?? {};
  const out: NotifiersConfig = {};

  if (cur.wecom_webhook !== undefined || inc.wecom_webhook !== undefined) {
    const c = cur.wecom_webhook;
    const n = inc.wecom_webhook;
    const rawUrl = n?.clear_webhook_url
      ? ''
      : typeof n?.webhook_url === 'string' && n.webhook_url.trim().length > 0
        ? n.webhook_url.trim()
        : n?.webhook_url === undefined || n.webhook_url === ''
          ? (c?.webhook_url ?? '')
          : n.webhook_url;
    out.wecom_webhook = {
      enabled: n?.enabled ?? c?.enabled ?? false,
      webhook_url: rawUrl,
      webhook_url_env:
        n?.webhook_url_env !== undefined ? n.webhook_url_env : (c?.webhook_url_env ?? ''),
    };
  }

  if (cur.feishu_webhook !== undefined || inc.feishu_webhook !== undefined) {
    const c = cur.feishu_webhook;
    const n = inc.feishu_webhook;
    const rawUrl = n?.clear_webhook_url
      ? ''
      : typeof n?.webhook_url === 'string' && n.webhook_url.trim().length > 0
        ? n.webhook_url.trim()
        : n?.webhook_url === undefined || n.webhook_url === ''
          ? (c?.webhook_url ?? '')
          : n.webhook_url;
    const rawSecret = n?.clear_signing_secret
      ? ''
      : typeof n?.signing_secret === 'string' && n.signing_secret.trim().length > 0
        ? n.signing_secret.trim()
        : n?.signing_secret === undefined || n.signing_secret === '' || n.signing_secret === null
          ? (c?.signing_secret ?? '')
          : n.signing_secret;
    out.feishu_webhook = {
      enabled: n?.enabled ?? c?.enabled ?? false,
      webhook_url: rawUrl,
      signing_secret: rawSecret,
      webhook_url_env:
        n?.webhook_url_env !== undefined ? n.webhook_url_env : (c?.webhook_url_env ?? ''),
      signing_secret_env:
        n?.signing_secret_env !== undefined
          ? n.signing_secret_env
          : (c?.signing_secret_env ?? null),
    };
  }

  if (cur.telegram_bot !== undefined || inc.telegram_bot !== undefined) {
    const c = cur.telegram_bot;
    const n = inc.telegram_bot;
    const rawToken = n?.clear_bot_token
      ? ''
      : typeof n?.bot_token === 'string' && n.bot_token.trim().length > 0
        ? n.bot_token.trim()
        : n?.bot_token === undefined || n.bot_token === ''
          ? (c?.bot_token ?? '')
          : n.bot_token;
    out.telegram_bot = {
      enabled: n?.enabled ?? c?.enabled ?? false,
      bot_token: rawToken,
      bot_token_env: n?.bot_token_env !== undefined ? n.bot_token_env : (c?.bot_token_env ?? ''),
      chat_id: n?.chat_id !== undefined ? n.chat_id : (c?.chat_id ?? ''),
    };
  }

  if (cur.generic_webhook !== undefined || inc.generic_webhook !== undefined) {
    const c = cur.generic_webhook;
    const n = inc.generic_webhook;
    const rawUrl = n?.clear_url
      ? ''
      : typeof n?.url === 'string' && n.url.trim().length > 0
        ? n.url.trim()
        : n?.url === undefined || n.url === ''
          ? (c?.url ?? '')
          : n.url;
    out.generic_webhook = {
      enabled: n?.enabled ?? c?.enabled ?? false,
      url: rawUrl,
      url_env: n?.url_env !== undefined ? n.url_env : (c?.url_env ?? ''),
    };
  }

  return out;
}

export function redactGroupConfigForClient(cfg: GroupConfig): GroupConfig {
  const n = cfg.notifiers ?? {};
  return {
    ...cfg,
    notifiers: {
      wecom_webhook: n.wecom_webhook
        ? {
            enabled: n.wecom_webhook.enabled,
            webhook_url: '',
            webhook_url_env: n.wecom_webhook.webhook_url_env,
            has_webhook_url: Boolean(n.wecom_webhook.webhook_url?.trim()),
          }
        : undefined,
      feishu_webhook: n.feishu_webhook
        ? {
            enabled: n.feishu_webhook.enabled,
            webhook_url: '',
            signing_secret: '',
            webhook_url_env: n.feishu_webhook.webhook_url_env,
            signing_secret_env: n.feishu_webhook.signing_secret_env,
            has_webhook_url: Boolean(n.feishu_webhook.webhook_url?.trim()),
            has_signing_secret: Boolean(n.feishu_webhook.signing_secret?.trim()),
          }
        : undefined,
      telegram_bot: n.telegram_bot
        ? {
            enabled: n.telegram_bot.enabled,
            bot_token: '',
            bot_token_env: n.telegram_bot.bot_token_env,
            chat_id: n.telegram_bot.chat_id,
            has_bot_token: Boolean(n.telegram_bot.bot_token?.trim()),
          }
        : undefined,
      generic_webhook: n.generic_webhook
        ? {
            enabled: n.generic_webhook.enabled,
            url: '',
            url_env: n.generic_webhook.url_env,
            has_url: Boolean(n.generic_webhook.url?.trim()),
          }
        : undefined,
    },
  };
}

function validateDirectSecret(
  raw: unknown,
  fieldLabel: string,
): { ok: true; value: string } | { ok: false; status: 400; error: ErrorCode; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `${fieldLabel} must be a string`,
    };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 512) {
    return { ok: false, status: 400, error: 'bad_request', message: `${fieldLabel} is too long` };
  }
  if (/[\r\n]/.test(trimmed)) {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `${fieldLabel} contains invalid characters`,
    };
  }
  return { ok: true, value: trimmed };
}

export function alertKvKey(userId: string, poolId: PoolId, windowType: WindowType): string {
  return `alert:${userId}:${poolId}:${windowType}`;
}

export function poolLowAlertKvKey(poolId: PoolId, windowType: WindowType): string {
  return `alert:__pool__:${poolId}:${windowType}`;
}

export function parseGroupNotifierBinding(env: Env, groupId: string): GroupNotifierBinding | null {
  const raw = env.GROUP_NOTIFIER_BINDINGS;
  if (!raw) return null;
  let map: unknown = raw;
  if (typeof raw === 'string') {
    try {
      map = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const record = map as Record<string, unknown>;
  if (!Object.hasOwn(record, groupId)) return null;
  const entry = record[groupId];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  return entry as GroupNotifierBinding;
}

function getOwnEnvString(env: Env, key: string | undefined | null): string | null {
  if (!key || !Object.hasOwn(env, key)) return null;
  const val = env[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

export function getAllowedTelegramChatIds(env: Env, groupId: string): string[] | null {
  const allowed = new Set<string>();
  let configured = false;

  const binding = parseGroupNotifierBinding(env, groupId);
  const boundIds = binding?.telegram_bot?.allowed_chat_ids;
  if (Array.isArray(boundIds)) {
    configured = true;
    for (const id of boundIds) {
      if (typeof id === 'string' && id.trim().length > 0) {
        allowed.add(id.trim());
      }
    }
  }

  const prefix = groupNotifierEnvPrefix(groupId);
  const envChatIds = getOwnEnvString(env, `${prefix}TELEGRAM_CHAT_IDS`);
  if (envChatIds !== null) {
    configured = true;
    for (const part of envChatIds.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length > 0) allowed.add(trimmed);
    }
  }

  return configured ? Array.from(allowed) : null;
}

function hasChannelOperatorBinding(
  binding: GroupNotifierBinding | null,
  channel: 'wecom_webhook' | 'feishu_webhook' | 'telegram_bot' | 'generic_webhook',
  field: 'url' | 'signing_secret' | 'bot_token' = 'url',
): boolean {
  if (!binding) return false;
  if (channel === 'wecom_webhook') {
    return (
      typeof binding.wecom_webhook?.webhook_url === 'string' &&
      binding.wecom_webhook.webhook_url.trim().length > 0
    );
  }
  if (channel === 'feishu_webhook') {
    if (field === 'signing_secret') {
      return (
        typeof binding.feishu_webhook?.signing_secret === 'string' &&
        binding.feishu_webhook.signing_secret.trim().length > 0
      );
    }
    return (
      typeof binding.feishu_webhook?.webhook_url === 'string' &&
      binding.feishu_webhook.webhook_url.trim().length > 0
    );
  }
  if (channel === 'telegram_bot') {
    return (
      typeof binding.telegram_bot?.bot_token === 'string' &&
      binding.telegram_bot.bot_token.trim().length > 0
    );
  }
  if (channel === 'generic_webhook') {
    const u = binding.generic_webhook?.url ?? binding.generic_webhook?.webhook_url;
    return typeof u === 'string' && u.trim().length > 0;
  }
  return false;
}

function validateEnvVarBinding(
  groupId: string,
  envVarName: unknown,
  requiredWhenEnabled: boolean,
  enabled: boolean,
  channel: 'wecom_webhook' | 'feishu_webhook' | 'telegram_bot' | 'generic_webhook',
  field: 'url' | 'signing_secret' | 'bot_token',
  binding: GroupNotifierBinding | null,
  hasDirectValue = false,
): { ok: true } | { ok: false; status: 400 | 403; error: ErrorCode; message: string } {
  if (envVarName === undefined || envVarName === null || envVarName === '') {
    if (
      enabled &&
      requiredWhenEnabled &&
      !hasDirectValue &&
      !hasChannelOperatorBinding(binding, channel, field)
    ) {
      return {
        ok: false,
        status: 400,
        error: 'bad_request',
        message: `${channel} is enabled but missing webhook URL / token configuration`,
      };
    }
    return { ok: true };
  }

  if (typeof envVarName !== 'string') {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `${channel} env var name must be a string`,
    };
  }
  const trimmed = envVarName.trim();
  if (trimmed.length === 0) {
    if (
      enabled &&
      requiredWhenEnabled &&
      !hasDirectValue &&
      !hasChannelOperatorBinding(binding, channel, field)
    ) {
      return {
        ok: false,
        status: 400,
        error: 'bad_request',
        message: `${channel} is enabled but missing webhook URL / token configuration`,
      };
    }
    return { ok: true };
  }

  if (!ENV_VAR_NAME_RE.test(trimmed)) {
    return {
      ok: false,
      status: 400,
      error: 'bad_request',
      message: `Invalid env var name '${trimmed}' on ${channel}`,
    };
  }

  const prefix = groupNotifierEnvPrefix(groupId);
  if (trimmed.startsWith(prefix)) {
    return { ok: true };
  }

  // Foreign group namespace is ALWAYS forbidden even if operator bindings exist
  if (trimmed.startsWith('GROUP_')) {
    return {
      ok: false,
      status: 403,
      error: 'forbidden',
      message: `Env var '${trimmed}' belongs to another group; expected prefix '${prefix}'`,
    };
  }

  // Bare / arbitrary env var names are ONLY permitted if operator explicitly bound this channel in GROUP_NOTIFIER_BINDINGS[groupId]
  if (hasChannelOperatorBinding(binding, channel, field)) {
    return { ok: true };
  }

  return {
    ok: false,
    status: 403,
    error: 'forbidden',
    message: `Env var '${trimmed}' on ${channel} is not scoped to group '${groupId}' (must start with '${prefix}' or be operator-bound in GROUP_NOTIFIER_BINDINGS)`,
  };
}

/**
 * P0-1 & S-P0-3: Strictly validate notifier env bindings, resolved webhook URLs (direct + env + bindings),
 * and Telegram chat_id allowlist for a group on BOTH config write and dispatch.
 */
export function validateNotifierConfigForGroup(
  groupId: string,
  notifiers: NotifiersConfig | undefined,
  env: Env,
): { ok: true } | { ok: false; status: 400 | 403; error: ErrorCode; message: string } {
  if (!notifiers || typeof notifiers !== 'object' || Array.isArray(notifiers)) {
    return { ok: false, status: 400, error: 'bad_request', message: 'notifiers must be an object' };
  }

  const binding = parseGroupNotifierBinding(env, groupId);
  const prefix = groupNotifierEnvPrefix(groupId);

  if (notifiers.wecom_webhook !== undefined) {
    const wc = notifiers.wecom_webhook;
    if (!wc || typeof wc !== 'object' || typeof wc.enabled !== 'boolean') {
      return {
        ok: false,
        status: 400,
        error: 'bad_request',
        message: 'Invalid wecom_webhook config',
      };
    }
    const directUrl = validateDirectWebhookUrl(wc.webhook_url, 'wecom_webhook.webhook_url');
    if (!directUrl.ok) return directUrl;
    const r = validateEnvVarBinding(
      groupId,
      wc.webhook_url_env,
      true,
      wc.enabled,
      'wecom_webhook',
      'url',
      binding,
      directUrl.value.length > 0,
    );
    if (!r.ok) return r;
    if (wc.enabled && !directUrl.value) {
      const resolved = resolveGroupScopedSecret(
        env,
        groupId,
        wc.webhook_url_env,
        binding?.wecom_webhook?.webhook_url,
      );
      if (resolved.ok && resolved.value) {
        const urlCheck = validateDirectWebhookUrl(resolved.value, 'wecom_webhook.webhook_url');
        if (!urlCheck.ok) return urlCheck;
      }
    }
  }

  if (notifiers.feishu_webhook !== undefined) {
    const fs = notifiers.feishu_webhook;
    if (!fs || typeof fs !== 'object' || typeof fs.enabled !== 'boolean') {
      return {
        ok: false,
        status: 400,
        error: 'bad_request',
        message: 'Invalid feishu_webhook config',
      };
    }
    const directUrl = validateDirectWebhookUrl(fs.webhook_url, 'feishu_webhook.webhook_url');
    if (!directUrl.ok) return directUrl;
    const directSecret = validateDirectSecret(fs.signing_secret, 'feishu_webhook.signing_secret');
    if (!directSecret.ok) return directSecret;
    const r1 = validateEnvVarBinding(
      groupId,
      fs.webhook_url_env,
      true,
      fs.enabled,
      'feishu_webhook',
      'url',
      binding,
      directUrl.value.length > 0,
    );
    if (!r1.ok) return r1;
    const r2 = validateEnvVarBinding(
      groupId,
      fs.signing_secret_env,
      false,
      fs.enabled,
      'feishu_webhook',
      'signing_secret',
      binding,
      directSecret.value.length > 0,
    );
    if (!r2.ok) return r2;
    if (fs.enabled && !directUrl.value) {
      const resolved = resolveGroupScopedSecret(
        env,
        groupId,
        fs.webhook_url_env,
        binding?.feishu_webhook?.webhook_url,
      );
      if (resolved.ok && resolved.value) {
        const urlCheck = validateDirectWebhookUrl(resolved.value, 'feishu_webhook.webhook_url');
        if (!urlCheck.ok) return urlCheck;
      }
    }
  }

  if (notifiers.telegram_bot !== undefined) {
    const tg = notifiers.telegram_bot;
    if (
      !tg ||
      typeof tg !== 'object' ||
      typeof tg.enabled !== 'boolean' ||
      typeof tg.chat_id !== 'string'
    ) {
      return {
        ok: false,
        status: 400,
        error: 'bad_request',
        message: 'Invalid telegram_bot config',
      };
    }
    const directToken = validateTelegramBotToken(tg.bot_token, 'telegram_bot.bot_token');
    if (!directToken.ok) return directToken;
    const hasDirectToken = directToken.value.length > 0;
    const r = validateEnvVarBinding(
      groupId,
      tg.bot_token_env,
      true,
      tg.enabled,
      'telegram_bot',
      'bot_token',
      binding,
      hasDirectToken,
    );
    if (!r.ok) return r;

    const chatId = tg.chat_id.trim();
    if (tg.enabled && chatId.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'bad_request',
        message: 'telegram_bot.chat_id is required when enabled',
      };
    }
    const allowedChatIds = getAllowedTelegramChatIds(env, groupId);
    if (allowedChatIds !== null && (tg.enabled || chatId.length > 0)) {
      if (!allowedChatIds.includes(chatId)) {
        return {
          ok: false,
          status: 403,
          error: 'forbidden',
          message: `Telegram chat_id '${chatId}' is not in group '${groupId}' operator-bound allowed_chat_ids`,
        };
      }
    } else if (tg.enabled && !hasDirectToken && allowedChatIds === null) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden',
        message: `Telegram env/operator token requires ${prefix}TELEGRAM_CHAT_IDS or allowed_chat_ids`,
      };
    }
  }

  if (notifiers.generic_webhook !== undefined) {
    const gw = notifiers.generic_webhook;
    if (!gw || typeof gw !== 'object' || typeof gw.enabled !== 'boolean') {
      return {
        ok: false,
        status: 400,
        error: 'bad_request',
        message: 'Invalid generic_webhook config',
      };
    }
    const directUrl = validateDirectWebhookUrl(gw.url, 'generic_webhook.url');
    if (!directUrl.ok) return directUrl;
    const r = validateEnvVarBinding(
      groupId,
      gw.url_env,
      true,
      gw.enabled,
      'generic_webhook',
      'url',
      binding,
      directUrl.value.length > 0,
    );
    if (!r.ok) return r;
    if (gw.enabled && !directUrl.value) {
      const resolved = resolveGroupScopedSecret(
        env,
        groupId,
        gw.url_env,
        binding?.generic_webhook?.url ?? binding?.generic_webhook?.webhook_url,
      );
      if (resolved.ok && resolved.value) {
        const urlCheck = validateDirectWebhookUrl(resolved.value, 'generic_webhook.url');
        if (!urlCheck.ok) return urlCheck;
      }
    }
  }

  return { ok: true };
}

function resolveGroupScopedSecret(
  env: Env,
  groupId: string,
  envVarName: string | null | undefined,
  boundValue: string | null | undefined,
): { ok: true; value: string | null } | { ok: false; error: string } {
  const prefix = groupNotifierEnvPrefix(groupId);
  const trimmedName = typeof envVarName === 'string' ? envVarName.trim() : '';

  // Reject any foreign group namespace unconditionally
  if (trimmedName.startsWith('GROUP_') && !trimmedName.startsWith(prefix)) {
    return {
      ok: false,
      error: `Forbidden cross-group env var '${trimmedName}' for group '${groupId}'`,
    };
  }

  // Prefer explicit operator GROUP_NOTIFIER_BINDINGS[groupId] when present
  if (typeof boundValue === 'string' && boundValue.trim().length > 0) {
    return { ok: true, value: boundValue.trim() };
  }

  if (!trimmedName) {
    return { ok: true, value: null };
  }

  // Otherwise ONLY allow strictly group-prefixed env vars
  if (!ENV_VAR_NAME_RE.test(trimmedName) || !trimmedName.startsWith(prefix)) {
    return {
      ok: false,
      error: `Forbidden unscoped env var '${trimmedName}' for group '${groupId}' (must start with '${prefix}')`,
    };
  }

  return { ok: true, value: getOwnEnvString(env, trimmedName) };
}

function resolveAndValidateWebhookUrl(
  env: Env,
  groupId: string,
  directRaw: unknown,
  envVarName: string | null | undefined,
  boundValue: string | null | undefined,
  fieldLabel: string,
): { ok: true; value: string | null } | { ok: false; error: string } {
  const directCheck = validateDirectWebhookUrl(directRaw, fieldLabel);
  if (!directCheck.ok) {
    return { ok: false, error: directCheck.message };
  }
  if (directCheck.value) {
    return { ok: true, value: directCheck.value };
  }
  const resolved = resolveGroupScopedSecret(env, groupId, envVarName, boundValue);
  if (!resolved.ok) {
    return resolved;
  }
  if (!resolved.value) {
    return { ok: true, value: null };
  }
  // S-P0-3: Enforce identical SSRF / https / credential checks on env & GROUP_NOTIFIER_BINDINGS URLs!
  const resolvedCheck = validateDirectWebhookUrl(resolved.value, fieldLabel);
  if (!resolvedCheck.ok) {
    return { ok: false, error: resolvedCheck.message };
  }
  return { ok: true, value: resolvedCheck.value };
}

export function hasEnabledNotifierChannel(
  groupConfig: GroupConfig,
  env: Env,
  groupId?: string,
): boolean {
  const notifiers = groupConfig.notifiers ?? {};
  const binding = groupId ? parseGroupNotifierBinding(env, groupId) : null;

  const hasSecret = (
    directVal: string | undefined | null,
    envVarName: string | undefined | null,
    boundVal: string | undefined | null,
  ): boolean => {
    if (typeof directVal === 'string' && directVal.trim().length > 0) return true;
    if (groupId) {
      const resolved = resolveGroupScopedSecret(env, groupId, envVarName, boundVal);
      return resolved.ok && Boolean(resolved.value);
    }
    return Boolean(getOwnEnvString(env, envVarName?.trim()));
  };

  if (
    notifiers.wecom_webhook?.enabled &&
    hasSecret(
      notifiers.wecom_webhook.webhook_url,
      notifiers.wecom_webhook.webhook_url_env,
      binding?.wecom_webhook?.webhook_url,
    )
  ) {
    return true;
  }
  if (
    notifiers.feishu_webhook?.enabled &&
    hasSecret(
      notifiers.feishu_webhook.webhook_url,
      notifiers.feishu_webhook.webhook_url_env,
      binding?.feishu_webhook?.webhook_url,
    )
  ) {
    return true;
  }
  if (
    notifiers.telegram_bot?.enabled &&
    typeof notifiers.telegram_bot.chat_id === 'string' &&
    notifiers.telegram_bot.chat_id.trim().length > 0 &&
    hasSecret(
      notifiers.telegram_bot.bot_token,
      notifiers.telegram_bot.bot_token_env,
      binding?.telegram_bot?.bot_token,
    )
  ) {
    return true;
  }
  if (
    notifiers.generic_webhook?.enabled &&
    hasSecret(
      notifiers.generic_webhook.url,
      notifiers.generic_webhook.url_env,
      binding?.generic_webhook?.url ?? binding?.generic_webhook?.webhook_url,
    )
  ) {
    return true;
  }
  return false;
}

export interface AlertEvaluationInput {
  progressPct: number | null;
  status: AlertStatus;
  tailBorrowOpen: boolean;
  windowKey: string;
  prevState: StoredAlertWindowState | undefined;
  fairness: FairnessConfig;
  nowMs: number;
  isBackfill: boolean;
  acceptedDeltaQuotaUsd?: number;
}

export interface AlertEvaluationOutput {
  shouldNotify: boolean;
  triggeredLevel: AlertStatus | null;
  nextState: StoredAlertWindowState;
}

/**
 * Pure strict alert evaluator:
 * - 80% -> WARN_80, 95% -> WARN_95, 100% -> OVER_100
 * - After 100%, repeat OVER_REPEAT every +overspend_step_pct (default 3%) OR +overspend_repeat_minutes (default 10m),
 *   strictly requiring newly accepted non-backfill spend (delta_quota_usd > 0) in that window.
 * - Suppressed completely when tail_borrow_open === true
 * - Backfill advances stored baseline (both last_pct AND last_notified_at = nowIso) without firing webhook spam.
 */
export function evaluateStrictAlertTransition(input: AlertEvaluationInput): AlertEvaluationOutput {
  const {
    progressPct,
    status,
    tailBorrowOpen,
    windowKey,
    prevState,
    fairness,
    nowMs,
    isBackfill,
    acceptedDeltaQuotaUsd,
  } = input;

  const nowIso = toUtcIso(nowMs);
  const currentPct = progressPct ?? 0;
  const hasNewSpend = (acceptedDeltaQuotaUsd ?? (isBackfill ? 0 : 1)) > 0;

  const base: StoredAlertWindowState =
    prevState && prevState.window_key === windowKey
      ? { ...prevState }
      : {
          window_key: windowKey,
          last_level: 'OK',
          last_pct: 0,
          last_notified_at: null,
          rev: prevState?.rev ?? 0,
          repeat_step: 0,
        };

  if (tailBorrowOpen || status === 'N_A' || status === 'OK') {
    return { shouldNotify: false, triggeredLevel: null, nextState: base };
  }

  const prevSev = statusSeverity(base.last_level);
  const currSev = statusSeverity(status);

  // Escalation: OK -> WARN_80 -> WARN_95 -> OVER_100
  if (currSev > prevSev) {
    const nextState: StoredAlertWindowState = {
      ...base,
      window_key: windowKey,
      last_level: status,
      last_pct: currentPct,
      last_notified_at: nowIso,
      repeat_step: 0,
    };
    return {
      shouldNotify: !isBackfill,
      triggeredLevel: isBackfill ? null : status,
      nextState,
    };
  }

  // Repeat alert while >= 100%
  if (status === 'OVER_100' && prevSev >= statusSeverity('OVER_100')) {
    if (isBackfill) {
      // Advance backfill baseline without firing webhook
      if (currentPct > base.last_pct || !base.last_notified_at) {
        return {
          shouldNotify: false,
          triggeredLevel: null,
          nextState: {
            ...base,
            window_key: windowKey,
            last_pct: Math.max(base.last_pct, currentPct),
            last_notified_at: nowIso,
          },
        };
      }
      return { shouldNotify: false, triggeredLevel: null, nextState: base };
    }

    // P1-7: Require newly accepted non-backfill spend in this window before emitting OVER_REPEAT
    if (!hasNewSpend) {
      return { shouldNotify: false, triggeredLevel: null, nextState: base };
    }

    const pctDelta = currentPct - base.last_pct;
    const elapsedMs = base.last_notified_at ? nowMs - parseUtcMs(base.last_notified_at) : Infinity;
    const repeatIntervalMs = fairness.overspend_repeat_minutes * 60_000;

    if (pctDelta >= fairness.overspend_step_pct || elapsedMs >= repeatIntervalMs) {
      const nextStep = (base.repeat_step ?? 0) + 1;
      const nextState: StoredAlertWindowState = {
        ...base,
        window_key: windowKey,
        last_level: 'OVER_REPEAT',
        last_pct: currentPct,
        last_notified_at: nowIso,
        repeat_step: nextStep,
      };
      return {
        shouldNotify: true,
        triggeredLevel: 'OVER_REPEAT',
        nextState,
      };
    }
  }

  return { shouldNotify: false, triggeredLevel: null, nextState: base };
}

/**
 * Stable idempotent dedupe_key without CAS rev:
 * - Escalations: `<group>:<user>:<pool>:<win>:<cycle>:<level>`
 * - Repeats:     `<group>:<user>:<pool>:<win>:<cycle>:OVER_REPEAT:step<N>`
 */
export function buildAlertDedupeKey(
  groupId: string,
  userId: string,
  poolId: PoolId,
  windowType: WindowType,
  windowKey: string,
  level: AlertStatus,
  repeatStep = 0,
): string {
  const base = `${groupId}:${userId}:${poolId}:${windowType}:${windowKey}:${level}`;
  if (level === 'OVER_REPEAT') {
    const step = Math.max(1, Math.trunc(repeatStep));
    return `${base}:step${step}`;
  }
  return base;
}

export interface NotificationMessage {
  event: 'quota_alert' | 'test';
  group_id: string;
  group_name: string;
  timestamp: string;
  title: string;
  text: string;
  details: Record<string, unknown>;
  notif_id?: string;
  dedupe_key?: string;
  severity?: NotificationSeverity;
  category?: NotificationCategory;
  target_user_id?: string | null;
  pool_id?: PoolId | null;
  window_type?: WindowType | null;
}

function alertLevelToCategoryAndSeverity(level: AlertStatus): {
  category: NotificationCategory;
  severity: NotificationSeverity;
} {
  switch (level) {
    case 'WARN_80':
      return { category: 'member_warn_80', severity: 'warning' };
    case 'WARN_95':
      return { category: 'member_warn_95', severity: 'warning' };
    case 'OVER_100':
      return { category: 'member_over_100', severity: 'urgent' };
    case 'OVER_REPEAT':
      return { category: 'member_over_repeat', severity: 'urgent' };
    default:
      return { category: 'member_warn_80', severity: 'info' };
  }
}

/**
 * P2-6: Build canonical NotificationEvent conforming strictly to NotificationEventSchema.
 */
export function buildCanonicalNotificationEvent(
  message: NotificationMessage,
  groupConfig: GroupConfig,
): NotificationEvent {
  const localTs = formatUtcInTimezone(message.timestamp, groupConfig.group_timezone);
  const notifId = (message.notif_id ?? `ntf_${randomTokenHex(12)}`).slice(0, 64);
  const dedupeKey = (
    message.dedupe_key ?? `${message.group_id}:${message.event}:${message.timestamp}`
  ).slice(0, 128);
  const title = message.title.slice(0, 120);
  const summary =
    `${message.text}\n- Group: ${message.group_name} (${message.group_id})\n- Local Time: ${localTs}`.slice(
      0,
      2000,
    );

  return {
    schema_version: SCHEMA_VERSION,
    notif_id: notifId,
    dedupe_key: dedupeKey,
    severity: message.severity ?? (message.event === 'test' ? 'info' : 'warning'),
    category: message.category ?? 'member_warn_80',
    title,
    summary_markdown: summary,
    target_user_id: message.target_user_id ?? null,
    pool_id: message.pool_id ?? null,
    window_type: message.window_type ?? null,
    created_at: message.timestamp,
  };
}

async function computeFeishuSignature(timestampSec: string, secret: string): Promise<string> {
  const stringToSign = `${timestampSec}\n${secret}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(stringToSign),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new Uint8Array(0));
  const bytes = new Uint8Array(sig);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

async function inspectChannelResponse(
  channel: 'wecom_webhook' | 'feishu_webhook' | 'telegram_bot' | 'generic_webhook',
  res: Response,
): Promise<{ ok: boolean; error: string | null }> {
  if (!res.ok) {
    return { ok: false, error: `HTTP ${res.status}` };
  }
  if (channel === 'generic_webhook') {
    return { ok: true, error: null };
  }
  const text = await res.text().catch(() => '');
  if (!text) return { ok: true, error: null };
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(text);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    // Non-JSON 200 OK body (e.g. simple proxy or test stub)
    return { ok: true, error: null };
  }
  if (!parsed) return { ok: true, error: null };

  if (channel === 'wecom_webhook' && typeof parsed.errcode === 'number' && parsed.errcode !== 0) {
    return {
      ok: false,
      error: `WeCom errcode ${parsed.errcode}${typeof parsed.errmsg === 'string' ? `: ${parsed.errmsg}` : ''}`,
    };
  }
  if (channel === 'feishu_webhook') {
    const code =
      typeof parsed.code === 'number'
        ? parsed.code
        : typeof parsed.StatusCode === 'number'
          ? parsed.StatusCode
          : 0;
    if (code !== 0) {
      const msg =
        typeof parsed.msg === 'string'
          ? parsed.msg
          : typeof parsed.StatusMessage === 'string'
            ? parsed.StatusMessage
            : '';
      return { ok: false, error: `Feishu code ${code}${msg ? `: ${msg}` : ''}` };
    }
  }
  if (channel === 'telegram_bot' && parsed.ok === false) {
    return {
      ok: false,
      error: `Telegram API error${typeof parsed.description === 'string' ? `: ${parsed.description}` : ''}`,
    };
  }
  return { ok: true, error: null };
}

export async function dispatchNotifications(
  groupConfig: GroupConfig,
  env: Env,
  message: NotificationMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<NotifyResult[]> {
  const notifiers = groupConfig.notifiers ?? {};
  const groupId = message.group_id;
  const binding = parseGroupNotifierBinding(env, groupId);
  const localTs = formatUtcInTimezone(message.timestamp, groupConfig.group_timezone);
  const humanBody = `${message.text}\n时间：${localTs}`;
  const tasks: Array<Promise<NotifyResult>> = [];

  // 1. WeCom Webhook
  if (notifiers.wecom_webhook?.enabled) {
    const wc = notifiers.wecom_webhook;
    tasks.push(
      (async (): Promise<NotifyResult> => {
        const resolved = resolveAndValidateWebhookUrl(
          env,
          groupId,
          wc.webhook_url,
          wc.webhook_url_env,
          binding?.wecom_webhook?.webhook_url,
          'wecom_webhook.webhook_url',
        );
        if (!resolved.ok) return { channel: 'wecom_webhook', ok: false, error: resolved.error };
        if (!resolved.value)
          return { channel: 'wecom_webhook', ok: false, error: 'Missing WeCom webhook URL' };
        try {
          const res = await fetchImpl(resolved.value, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            redirect: NO_FOLLOW_REDIRECT,
            signal: createWebhookTimeoutSignal(),
            body: JSON.stringify({
              msgtype: 'markdown',
              markdown: { content: `**${message.title}**\n${humanBody}` },
            }),
          });
          const check = await inspectChannelResponse('wecom_webhook', res);
          return { channel: 'wecom_webhook', ...check };
        } catch (err) {
          return {
            channel: 'wecom_webhook',
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
    );
  }

  // 2. Feishu Webhook (with optional HMAC-SHA256 signing — S-P0-3: signing inside try/catch + full URL validation)
  if (notifiers.feishu_webhook?.enabled) {
    const fs = notifiers.feishu_webhook;
    tasks.push(
      (async (): Promise<NotifyResult> => {
        const resolvedUrl = resolveAndValidateWebhookUrl(
          env,
          groupId,
          fs.webhook_url,
          fs.webhook_url_env,
          binding?.feishu_webhook?.webhook_url,
          'feishu_webhook.webhook_url',
        );
        if (!resolvedUrl.ok) {
          return { channel: 'feishu_webhook', ok: false, error: resolvedUrl.error };
        }
        if (!resolvedUrl.value) {
          return { channel: 'feishu_webhook', ok: false, error: 'Missing Feishu webhook URL' };
        }

        const directSecretCheck = validateDirectSecret(
          fs.signing_secret,
          'feishu_webhook.signing_secret',
        );
        const resolvedSecret = !directSecretCheck.ok
          ? { ok: false as const, error: directSecretCheck.message }
          : directSecretCheck.value
            ? { ok: true as const, value: directSecretCheck.value }
            : resolveGroupScopedSecret(
                env,
                groupId,
                fs.signing_secret_env,
                binding?.feishu_webhook?.signing_secret,
              );
        if (!resolvedSecret.ok) {
          return { channel: 'feishu_webhook', ok: false, error: resolvedSecret.error };
        }

        try {
          const payload: Record<string, unknown> = {
            msg_type: 'text',
            content: { text: `${message.title}\n${humanBody}` },
          };
          if (resolvedSecret.value) {
            const ts = String(Math.floor(Date.now() / 1000));
            payload.timestamp = ts;
            payload.sign = await computeFeishuSignature(ts, resolvedSecret.value);
          }
          const res = await fetchImpl(resolvedUrl.value, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            redirect: NO_FOLLOW_REDIRECT,
            signal: createWebhookTimeoutSignal(),
            body: JSON.stringify(payload),
          });
          const check = await inspectChannelResponse('feishu_webhook', res);
          return { channel: 'feishu_webhook', ...check };
        } catch (err) {
          return {
            channel: 'feishu_webhook',
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
    );
  }

  // 3. Telegram Bot (HTML parse_mode prevents underscore/bracket parse crashes on WARN_80/OVER_100!)
  if (notifiers.telegram_bot?.enabled) {
    const tg = notifiers.telegram_bot;
    tasks.push(
      (async (): Promise<NotifyResult> => {
        const directTokenCheck = validateTelegramBotToken(tg.bot_token, 'telegram_bot.bot_token');
        const hasDirectToken = directTokenCheck.ok && directTokenCheck.value.length > 0;
        const resolvedToken = !directTokenCheck.ok
          ? { ok: false as const, error: directTokenCheck.message }
          : hasDirectToken
            ? { ok: true as const, value: directTokenCheck.value }
            : resolveGroupScopedSecret(
                env,
                groupId,
                tg.bot_token_env,
                binding?.telegram_bot?.bot_token,
              );
        const chatId = tg.chat_id?.trim() ?? '';
        const allowedChatIds = getAllowedTelegramChatIds(env, groupId);

        if (!resolvedToken.ok)
          return { channel: 'telegram_bot', ok: false, error: resolvedToken.error };
        if (!resolvedToken.value || !chatId) {
          return {
            channel: 'telegram_bot',
            ok: false,
            error: !resolvedToken.value
              ? 'Missing Telegram Bot Token'
              : 'Missing telegram_bot.chat_id',
          };
        }
        if (!TELEGRAM_BOT_TOKEN_RE.test(resolvedToken.value)) {
          return { channel: 'telegram_bot', ok: false, error: 'Invalid Telegram Bot Token format' };
        }
        if (
          (allowedChatIds !== null && !allowedChatIds.includes(chatId)) ||
          (!hasDirectToken && allowedChatIds === null)
        ) {
          return {
            channel: 'telegram_bot',
            ok: false,
            error: `Telegram chat_id '${chatId}' is not authorized for group '${groupId}'`,
          };
        }
        try {
          const res = await fetchImpl(
            `https://api.telegram.org/bot${resolvedToken.value}/sendMessage`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              redirect: NO_FOLLOW_REDIRECT,
              signal: createWebhookTimeoutSignal(),
              body: JSON.stringify({
                chat_id: chatId,
                text: `<b>${escapeTelegramHtml(message.title)}</b>\n${escapeTelegramHtml(humanBody)}`,
                parse_mode: 'HTML',
              }),
            },
          );
          const check = await inspectChannelResponse('telegram_bot', res);
          return { channel: 'telegram_bot', ...check };
        } catch (err) {
          return {
            channel: 'telegram_bot',
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
    );
  }

  // 4. Generic Webhook (canonical notification-event.schema.json payload!)
  if (notifiers.generic_webhook?.enabled) {
    const gw = notifiers.generic_webhook;
    tasks.push(
      (async (): Promise<NotifyResult> => {
        const resolvedUrl = resolveAndValidateWebhookUrl(
          env,
          groupId,
          gw.url,
          gw.url_env,
          binding?.generic_webhook?.url ?? binding?.generic_webhook?.webhook_url,
          'generic_webhook.url',
        );
        if (!resolvedUrl.ok)
          return { channel: 'generic_webhook', ok: false, error: resolvedUrl.error };
        if (!resolvedUrl.value)
          return { channel: 'generic_webhook', ok: false, error: 'Missing Generic webhook URL' };
        try {
          const canonicalPayload = buildCanonicalNotificationEvent(message, groupConfig);
          const res = await fetchImpl(resolvedUrl.value, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            redirect: NO_FOLLOW_REDIRECT,
            signal: createWebhookTimeoutSignal(),
            body: JSON.stringify(canonicalPayload),
          });
          const check = await inspectChannelResponse('generic_webhook', res);
          return { channel: 'generic_webhook', ...check };
        } catch (err) {
          return {
            channel: 'generic_webhook',
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })(),
    );
  }

  return Promise.all(tasks);
}

export async function sendTestNotifications(
  groupId: string,
  groupConfig: GroupConfig,
  env: Env,
  nowIso: string,
  fetchImpl: typeof fetch = fetch,
): Promise<NotifyResult[]> {
  return dispatchNotifications(
    groupConfig,
    env,
    {
      event: 'test',
      group_id: groupId,
      group_name: groupConfig.group_name,
      timestamp: nowIso,
      title: `[agy-fairshare] ${groupConfig.group_name} 测试通知`,
      text: `配置校验成功（UTC ${nowIso}）。`,
      details: { test: true },
      dedupe_key: `${groupId}:test:${nowIso}`,
      severity: 'info',
      category: 'member_warn_80',
      target_user_id: null,
      pool_id: null,
      window_type: null,
    },
    fetchImpl,
  );
}

function isSameResetCycle(prevResetIso: string | null, currResetIso: string | null): boolean {
  if (!prevResetIso || !currResetIso) return false;
  if (!Number.isFinite(parseUtcMs(prevResetIso)) || !Number.isFinite(parseUtcMs(currResetIso))) {
    return false;
  }
  return !detectWindowRollover(prevResetIso, currResetIso);
}

function isWithinCanonicalAccountingCycle(
  prevAcctIso: string | null,
  currAcctIso: string | null,
  trackedResetIso: string | null,
  currResetIso: string | null,
  windowType: WindowType,
): boolean {
  if (!prevAcctIso || prevAcctIso !== currAcctIso || !trackedResetIso || !currResetIso) {
    return false;
  }
  const prevMs = parseUtcMs(trackedResetIso);
  const currMs = parseUtcMs(currResetIso);
  if (!Number.isFinite(prevMs) || !Number.isFinite(currMs)) {
    return false;
  }
  return Math.abs(currMs - prevMs) < (WINDOW_DURATION_SECONDS[windowType] * 1000) / 2;
}

function resolveAlertCycleKey(
  win: QuotaWindowRecord,
  timingResetAtIso: string | null,
  windowType: WindowType,
  prevState: StoredAlertWindowState | undefined,
  nowMs: number,
  nowIso: string,
): string {
  if (timingResetAtIso) {
    if (prevState?.window_key) {
      const key = prevState.window_key;
      if (
        !key.startsWith('acct:') &&
        !key.startsWith('expired:') &&
        !key.startsWith('anchorless:')
      ) {
        const sepIdx = key.indexOf('|');
        const prevReset = sepIdx === -1 ? key : key.slice(0, sepIdx);
        const prevAcct = sepIdx === -1 ? null : key.slice(sepIdx + 1) || null;
        const trackedReset =
          prevState.last_reset_at !== undefined ? prevState.last_reset_at : prevReset;
        if (
          prevAcct === (win.accounting_started_at ?? null) &&
          (isSameResetCycle(trackedReset, timingResetAtIso) ||
            isWithinCanonicalAccountingCycle(
              prevAcct,
              win.accounting_started_at,
              trackedReset,
              timingResetAtIso,
              windowType,
            ))
        ) {
          return key;
        }
      }
    }
    return win.accounting_started_at
      ? `${timingResetAtIso}|${win.accounting_started_at}`
      : timingResetAtIso;
  }
  if (win.accounting_started_at) {
    return `acct:${win.accounting_started_at}`;
  }
  if (win.reset_at) {
    if (prevState?.window_key.startsWith('expired:')) {
      const prevExpiredReset = prevState.window_key.slice('expired:'.length);
      const trackedReset = prevState.last_reset_at ?? prevExpiredReset;
      if (isSameResetCycle(trackedReset, win.reset_at)) {
        return prevState.window_key;
      }
    }
    return `expired:${win.reset_at}`;
  }
  // Anchorless window with no accounting_started_at: maintain a stable cycle_id (NOT rolling now-5h!)
  if (prevState?.window_key.startsWith('anchorless:')) {
    const startIso = prevState.window_key.slice('anchorless:'.length);
    const startMs = parseUtcMs(startIso);
    if (
      Number.isFinite(startMs) &&
      nowMs >= startMs &&
      nowMs - startMs < WINDOW_DURATION_SECONDS[windowType] * 1000
    ) {
      return prevState.window_key;
    }
  }
  return `anchorless:${nowIso}`;
}

export interface AcceptedEventDelta {
  pool_id: PoolId;
  event_ts: string;
  quota_usd: number;
}

/**
 * Instant per-user strict alert check on POST /v1/ingest via covering-index query Q3.
 * Uses per-(group_id, user_id, pool_id, window_type) config_kv keys with rev CAS BEFORE dispatch
 * so concurrent requests never overwrite baselines or double-send transitions.
 * S-P0-3: Logs sanitized failures and rolls back alert baseline if ALL enabled channels fail.
 */
export async function runInstantUserAlerts(
  db: D1Database,
  env: Env,
  groupId: string,
  userId: string,
  touchedPools: PoolId[],
  groupConfig: GroupConfig,
  nowMs: number,
  isBackfill: boolean,
  fetchImpl: typeof fetch = fetch,
  acceptedEvents?: AcceptedEventDelta[],
): Promise<Array<{ pool_id: PoolId; window_type: WindowType; level: AlertStatus }>> {
  if (touchedPools.length === 0 || !hasEnabledNotifierChannel(groupConfig, env, groupId)) {
    return [];
  }
  const nowIso = toUtcIso(nowMs);

  const alertPrefix = `alert:${userId}:`;
  const alertPrefixUpper = `alert:${userId};`;
  const [membersRes, windowsRes, existingAlertsRes] = await Promise.all([
    db
      .prepare(`SELECT user_id, display_name, status, share_weight FROM members WHERE group_id = ?`)
      .bind(groupId)
      .all<Pick<MemberDbRow, 'user_id' | 'display_name' | 'status' | 'share_weight'>>(),
    db
      .prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ?`,
      )
      .bind(groupId)
      .all<QuotaWindowRecord>(),
    db
      .prepare(SQL_ALERT_KV_USER_RANGE)
      .bind(groupId, alertPrefix, alertPrefixUpper)
      .all<{ key: string; value_json: string }>(),
  ]);
  const cachedAlertRows = new Map<string, string>();
  for (const r of existingAlertsRes.results ?? []) {
    cachedAlertRows.set(r.key, r.value_json);
  }

  const members = membersRes.results ?? [];
  const targetMember = members.find((m) => m.user_id === userId);
  if (!targetMember || targetMember.status !== 'active' || targetMember.share_weight <= 0) {
    return [];
  }

  let activeWeightSum = 0;
  for (const m of members) {
    if (m.status === 'active' && m.share_weight > 0) {
      activeWeightSum += m.share_weight;
    }
  }
  if (activeWeightSum <= 0) return [];
  const wHat = targetMember.share_weight / activeWeightSum;

  const winMap = new Map<string, QuotaWindowRecord>();
  for (const w of windowsRes.results ?? []) {
    winMap.set(`${w.pool_id}:${w.window_type}`, w);
  }

  const triggered: Array<{ pool_id: PoolId; window_type: WindowType; level: AlertStatus }> = [];

  for (const poolId of touchedPools) {
    const w7 = winMap.get(`${poolId}:7d`);
    const w5 = winMap.get(`${poolId}:5h`);
    if (!w7 || !w5) continue;

    const tail7dSeconds = groupConfig.fairness.tail_7d_enabled
      ? groupConfig.fairness.tail_7d_hours * 3600
      : 0;
    const t7 = computeWindowEffectiveTiming(w7, '7d', nowMs, tail7dSeconds);
    const t5 = computeWindowEffectiveTiming(w5, '5h', nowMs, 0);

    const minStartIso =
      t7.effectiveStartIso <= t5.effectiveStartIso ? t7.effectiveStartIso : t5.effectiveStartIso;

    // Q3: covering index user_pool_dual_window_sum
    const sumRow = await db
      .prepare(SQL_Q3_USER_POOL_DUAL_WINDOW_SUM)
      .bind(t7.effectiveStartIso, t5.effectiveStartIso, groupId, userId, poolId, minStartIso)
      .first<{ quota_usd_7d: number; quota_usd_5h: number }>();

    const computeWindowDelta = (startIso: string): number => {
      if (!acceptedEvents) return isBackfill ? 0 : 1;
      let total = 0;
      for (const ev of acceptedEvents) {
        if (ev.pool_id === poolId && ev.event_ts >= startIso) {
          total += ev.quota_usd;
        }
      }
      return total;
    };

    const checks: Array<{
      windowType: WindowType;
      win: QuotaWindowRecord;
      timingResetAtIso: string | null;
      spent: number;
      capUsd: number;
      tailOpen: boolean;
      deltaQuotaUsd: number;
    }> = [
      {
        windowType: '5h',
        win: w5,
        timingResetAtIso: t5.resetAtIso,
        spent: Number(sumRow?.quota_usd_5h ?? 0),
        capUsd: w5.cap_usd,
        tailOpen: t5.tailBorrowOpen,
        deltaQuotaUsd: computeWindowDelta(t5.effectiveStartIso),
      },
      {
        windowType: '7d',
        win: w7,
        timingResetAtIso: t7.resetAtIso,
        spent: Number(sumRow?.quota_usd_7d ?? 0),
        capUsd: w7.cap_usd,
        tailOpen: t7.tailBorrowOpen,
        deltaQuotaUsd: computeWindowDelta(t7.effectiveStartIso),
      },
    ];

    for (const chk of checks) {
      const fairCap = wHat * chk.capUsd;
      const evalRes = evalPersonalAlertStatus(
        true,
        chk.spent,
        fairCap,
        chk.tailOpen,
        groupConfig.fairness.warn_pct,
        groupConfig.fairness.near_limit_pct,
      );
      const kvKey = alertKvKey(userId, poolId, chk.windowType);

      // Per-window CAS loop (claim transition BEFORE dispatching webhooks!)
      for (let attempt = 0; attempt < 2; attempt++) {
        let rawJson: string | null;
        if (attempt === 0) {
          rawJson = cachedAlertRows.get(kvKey) ?? null;
        } else {
          const kvRow = await db
            .prepare(SQL_Q9_CONFIG_KV_GET)
            .bind(groupId, kvKey)
            .first<{ value_json: string }>();
          rawJson = kvRow?.value_json ?? null;
        }

        let prevState: StoredAlertWindowState | undefined;
        const hadRow = rawJson !== null;
        if (rawJson !== null) {
          try {
            prevState = JSON.parse(rawJson) as StoredAlertWindowState;
          } catch {
            prevState = undefined;
          }
        }
        const parsedRev = Number(prevState?.rev ?? 0);
        const prevRev = Number.isFinite(parsedRev) ? Math.trunc(parsedRev) : 0;

        // Avoid unnecessary D1 writes on healthy first-time windows
        if (!hadRow && (chk.tailOpen || evalRes.status === 'OK' || evalRes.status === 'N_A')) {
          break;
        }

        const windowKey = resolveAlertCycleKey(
          chk.win,
          chk.timingResetAtIso,
          chk.windowType,
          prevState,
          nowMs,
          nowIso,
        );

        const trans = evaluateStrictAlertTransition({
          progressPct: evalRes.progressPct,
          status: evalRes.status,
          tailBorrowOpen: chk.tailOpen,
          windowKey,
          prevState,
          fairness: groupConfig.fairness,
          nowMs,
          isBackfill,
          acceptedDeltaQuotaUsd: chk.deltaQuotaUsd,
        });

        const trackedResetAt = chk.timingResetAtIso ?? chk.win.reset_at ?? null;
        const resetChanged =
          Boolean(prevState) && (prevState?.last_reset_at ?? null) !== trackedResetAt;

        const stateChanged =
          !prevState ||
          prevState.window_key !== trans.nextState.window_key ||
          prevState.last_level !== trans.nextState.last_level ||
          prevState.last_pct !== trans.nextState.last_pct ||
          prevState.last_notified_at !== trans.nextState.last_notified_at ||
          resetChanged;

        if (!stateChanged) {
          break;
        }

        const committedRev = prevRev + 1;
        const nextWithRev: StoredAlertWindowState = {
          ...trans.nextState,
          last_reset_at: trackedResetAt,
          rev: committedRev,
        };

        const casRes = hadRow
          ? await db
              .prepare(
                `UPDATE config_kv
                 SET value_json = ?, updated_at = ?
                 WHERE group_id = ? AND key = ?
                   AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?`,
              )
              .bind(JSON.stringify(nextWithRev), nowIso, groupId, kvKey, prevRev)
              .run()
          : await db
              .prepare(
                `INSERT INTO config_kv (group_id, key, value_json, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(group_id, key) DO NOTHING`,
              )
              .bind(groupId, kvKey, JSON.stringify(nextWithRev), nowIso)
              .run();

        if ((casRes.meta?.changes ?? 0) === 0) {
          // Concurrent request claimed this transition first; re-read and re-evaluate once
          continue;
        }

        if (trans.shouldNotify && trans.triggeredLevel) {
          const pct = (evalRes.progressPct ?? 0).toFixed(1);
          const { category, severity } = alertLevelToCategoryAndSeverity(trans.triggeredLevel);
          const dedupeKey = buildAlertDedupeKey(
            groupId,
            userId,
            poolId,
            chk.windowType,
            windowKey,
            trans.triggeredLevel,
            nextWithRev.repeat_step ?? 0,
          );
          const results = await dispatchNotifications(
            groupConfig,
            env,
            {
              event: 'quota_alert',
              group_id: groupId,
              group_name: groupConfig.group_name,
              timestamp: nowIso,
              title: `[${groupConfig.group_name}] ${targetMember.display_name} ${poolId.toUpperCase()} ${chk.windowType} 达到 ${pct}% (${trans.triggeredLevel})`,
              text: `成员 ${targetMember.display_name} (${userId}) 在 ${poolId} ${chk.windowType} 窗口计额已用 $${chk.spent.toFixed(2)} / 个人公平份额 $${fairCap.toFixed(2)} (${pct}%)。`,
              details: {
                user_id: userId,
                display_name: targetMember.display_name,
                pool_id: poolId,
                window_type: chk.windowType,
                level: trans.triggeredLevel,
                spent_quota_usd: chk.spent,
                fair_cap_usd: fairCap,
                progress_pct: evalRes.progressPct,
              },
              dedupe_key: dedupeKey,
              severity,
              category,
              target_user_id: userId,
              pool_id: poolId,
              window_type: chk.windowType,
            },
            fetchImpl,
          );

          const failed = results.filter((r) => !r.ok);
          if (failed.length > 0) {
            console.error(
              'Alert notification delivery failure:',
              JSON.stringify({
                group_id: groupId,
                user_id: userId,
                pool_id: poolId,
                window_type: chk.windowType,
                level: trans.triggeredLevel,
                failed: failed.map((f) => ({
                  channel: f.channel,
                  error: sanitizeNotifyError(f.error),
                })),
              }),
            );
          }

          // S-P0-3: If ALL enabled channels failed, rollback alert state (CAS on committedRev) so alert isn't silently lost!
          if (results.length > 0 && failed.length === results.length) {
            if (hadRow && prevState) {
              const restored: StoredAlertWindowState = {
                ...prevState,
                rev: committedRev + 1,
              };
              await db
                .prepare(
                  `UPDATE config_kv
                   SET value_json = ?, updated_at = ?
                   WHERE group_id = ? AND key = ?
                     AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?`,
                )
                .bind(JSON.stringify(restored), nowIso, groupId, kvKey, committedRev)
                .run();
            } else {
              await db
                .prepare(
                  `DELETE FROM config_kv
                   WHERE group_id = ? AND key = ?
                     AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?`,
                )
                .bind(groupId, kvKey, committedRev)
                .run();
            }
          } else {
            triggered.push({
              pool_id: poolId,
              window_type: chk.windowType,
              level: trans.triggeredLevel,
            });
          }
        }

        break;
      }
    }
  }

  return triggered;
}

export interface PoolLowAlertState {
  window_key: string;
  fired: boolean;
  fired_thresholds?: number[];
  lowest_fired_threshold_pct?: number | null;
  fired_at: string | null;
  last_remaining_pct: number | null;
  last_reset_at?: string | null;
  last_effective_start?: string | null;
  rev: number;
}

export interface PoolLowAlertTransition {
  shouldFire: boolean;
  triggeredThresholdPct: number | null;
  nextState: PoolLowAlertState;
}

/**
 * Pure multi-threshold pool-low transition evaluator:
 * - Accepts a single threshold or array of thresholds, normalizing to descending unique positive values.
 * - Resets whenever prev?.window_key !== windowKey.
 * - Crosses one or more thresholds when remainingPct <= threshold; fires ONCE per transition for the
 *   lowest (most severe) newly crossed threshold and suppresses already-fired/higher thresholds.
 */
export function evaluatePoolLowTransition(
  prev: PoolLowAlertState | null,
  windowKey: string,
  remainingPct: number,
  thresholdsPct: number | number[],
  nowIso: string,
): PoolLowAlertTransition {
  const baseRev = prev && Number.isFinite(Number(prev.rev)) ? Math.trunc(Number(prev.rev)) : 0;
  const rawList = Array.isArray(thresholdsPct) ? thresholdsPct : [thresholdsPct];
  const thresholds = Array.from(
    new Set(rawList.filter((t) => typeof t === 'number' && Number.isFinite(t) && t > 0)),
  ).sort((a, b) => b - a);
  const sameWinPrev = prev !== null && prev.window_key === windowKey ? prev : null;

  const cleanReset: PoolLowAlertState = {
    window_key: windowKey,
    fired: false,
    fired_thresholds: [],
    lowest_fired_threshold_pct: null,
    fired_at: null,
    last_remaining_pct: null,
    rev: baseRev,
  };

  if (thresholds.length === 0 || !Number.isFinite(remainingPct)) {
    return {
      shouldFire: false,
      triggeredThresholdPct: null,
      nextState: sameWinPrev ?? cleanReset,
    };
  }

  let prevLowest: number | null;
  let prevFiredList: number[];
  if (!sameWinPrev) {
    prevLowest = null;
    prevFiredList = [];
  } else if (typeof sameWinPrev.lowest_fired_threshold_pct === 'number') {
    prevLowest = sameWinPrev.lowest_fired_threshold_pct;
    prevFiredList = Array.isArray(sameWinPrev.fired_thresholds)
      ? sameWinPrev.fired_thresholds
      : [sameWinPrev.lowest_fired_threshold_pct];
  } else if (sameWinPrev.fired) {
    prevLowest =
      sameWinPrev.last_remaining_pct !== null ? Math.ceil(sameWinPrev.last_remaining_pct) : 0;
    prevFiredList = [];
  } else {
    prevLowest = null;
    prevFiredList = [];
  }

  const crossed = thresholds.filter((t) => remainingPct <= t);
  if (crossed.length === 0) {
    return {
      shouldFire: false,
      triggeredThresholdPct: null,
      nextState: sameWinPrev ?? cleanReset,
    };
  }

  const targetThreshold = crossed[crossed.length - 1]!;
  if (prevLowest !== null && targetThreshold >= prevLowest) {
    return {
      shouldFire: false,
      triggeredThresholdPct: null,
      nextState: sameWinPrev ?? cleanReset,
    };
  }

  const nextFiredList = Array.from(new Set([...prevFiredList, ...crossed])).sort((a, b) => b - a);
  return {
    shouldFire: true,
    triggeredThresholdPct: targetThreshold,
    nextState: {
      window_key: windowKey,
      fired: true,
      fired_thresholds: nextFiredList,
      lowest_fired_threshold_pct: targetThreshold,
      fired_at: nowIso,
      last_remaining_pct: remainingPct,
      rev: baseRev,
    },
  };
}

function clampPct(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  return Math.min(100, Math.max(0, pct));
}

function resolvePoolLowWindowKey(
  win: QuotaWindowRecord,
  effectiveStartIso: string,
  resetAtIso: string | null,
  activeWindow: boolean,
  windowType: WindowType,
  prevState: PoolLowAlertState | null,
  nowMs: number,
  nowIso: string,
): string {
  if (activeWindow || win.accounting_started_at !== null || win.reset_at !== null) {
    if (prevState && !prevState.window_key.startsWith('anchorless:')) {
      const sepIdx = prevState.window_key.indexOf('|');
      if (sepIdx !== -1) {
        const prevStart = prevState.window_key.slice(0, sepIdx);
        const prevReset = prevState.window_key.slice(sepIdx + 1) || null;
        const trackedReset =
          prevState.last_reset_at !== undefined ? prevState.last_reset_at : prevReset;
        const trackedStart = prevState.last_effective_start ?? prevStart;
        const acctIso = win.accounting_started_at;
        const sameReset =
          isSameResetCycle(trackedReset, resetAtIso) ||
          isWithinCanonicalAccountingCycle(
            prevStart,
            acctIso,
            trackedReset,
            resetAtIso,
            windowType,
          );
        if (sameReset) {
          const sameStart =
            acctIso !== null && effectiveStartIso === acctIso
              ? prevStart === acctIso
              : trackedStart === effectiveStartIso ||
                isSameResetCycle(trackedStart, effectiveStartIso);
          if (sameStart) {
            return prevState.window_key;
          }
        }
      }
    }
    return `${effectiveStartIso}|${resetAtIso ?? ''}`;
  }
  // Anchorless window with no accounting_started_at: stabilize cycle key across ingests
  if (prevState?.window_key.startsWith('anchorless:')) {
    const startMs = parseUtcMs(prevState.window_key.slice('anchorless:'.length));
    if (
      Number.isFinite(startMs) &&
      nowMs >= startMs &&
      nowMs - startMs < WINDOW_DURATION_SECONDS[windowType] * 1000
    ) {
      return prevState.window_key;
    }
  }
  return `anchorless:${nowIso}`;
}

export interface PoolLowTriggeredItem {
  pool_id: PoolId;
  window_type: WindowType;
  remaining_pct: number;
  threshold_pct: number;
  basis: 'official' | 'estimated';
}

/**
 * Evaluate and broadcast group-wide multi-threshold pool-low alerts
 * (at most once per newly crossed threshold tier per (group, pool, window, window_key)).
 * Uses optimistic rev CAS on config_kv key `alert:__pool__:<pool>:<win>` before webhook dispatch,
 * and rolls back baseline if ALL enabled channels fail (S-P0-3).
 */
export async function runPoolLowAlerts(
  db: D1Database,
  env: Env,
  groupId: string,
  touchedPools: PoolId[],
  groupConfig: GroupConfig,
  nowMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<PoolLowTriggeredItem[]> {
  const thresholds = resolvePoolLowThresholds(groupConfig.fairness);
  if (
    touchedPools.length === 0 ||
    thresholds.length === 0 ||
    !hasEnabledNotifierChannel(groupConfig, env, groupId)
  ) {
    return [];
  }

  const uniquePools = Array.from(new Set(touchedPools));
  const nowIso = toUtcIso(nowMs);
  const tail7dSeconds = groupConfig.fairness.tail_7d_enabled
    ? groupConfig.fairness.tail_7d_hours * 3600
    : 0;

  const [windowsRes, existingAlertsRes] = await Promise.all([
    db
      .prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ?`,
      )
      .bind(groupId)
      .all<QuotaWindowRecord>(),
    db
      .prepare(SQL_ALERT_KV_USER_RANGE)
      .bind(groupId, 'alert:__pool__:', 'alert:__pool__;')
      .all<{ key: string; value_json: string }>(),
  ]);

  const winMap = new Map<string, QuotaWindowRecord>();
  for (const w of windowsRes.results ?? []) {
    winMap.set(`${w.pool_id}:${w.window_type}`, w);
  }
  const cachedAlertRows = new Map<string, string>();
  for (const r of existingAlertsRes.results ?? []) {
    cachedAlertRows.set(r.key, r.value_json);
  }

  const triggered: PoolLowTriggeredItem[] = [];

  for (const poolId of uniquePools) {
    const w5 = winMap.get(`${poolId}:5h`);
    const w7 = winMap.get(`${poolId}:7d`);
    const timings: Partial<Record<WindowType, ReturnType<typeof computeWindowEffectiveTiming>>> =
      {};
    const hasOfficialMap: Partial<Record<WindowType, boolean>> = {};

    if (w5) {
      const t5 = computeWindowEffectiveTiming(w5, '5h', nowMs, 0);
      timings['5h'] = t5;
      hasOfficialMap['5h'] =
        t5.activeWindow &&
        w5.remaining_pct !== null &&
        (w5.observed_at === null || t5.hasValidOfficialSnapshot);
    }
    if (w7) {
      const t7 = computeWindowEffectiveTiming(w7, '7d', nowMs, tail7dSeconds);
      timings['7d'] = t7;
      hasOfficialMap['7d'] =
        t7.activeWindow &&
        w7.remaining_pct !== null &&
        (w7.observed_at === null || t7.hasValidOfficialSnapshot);
    }

    const needsEst5h = Boolean(w5 && !hasOfficialMap['5h'] && w5.cap_usd > 0);
    const needsEst7d = Boolean(w7 && !hasOfficialMap['7d'] && w7.cap_usd > 0);
    let estRow: { quota_usd_7d: number; quota_usd_5h: number } | null = null;
    if (needsEst5h || needsEst7d) {
      const start5h = timings['5h']?.effectiveStartIso ?? nowIso;
      const start7d = timings['7d']?.effectiveStartIso ?? nowIso;
      const minStartIso =
        needsEst5h && needsEst7d
          ? start7d <= start5h
            ? start7d
            : start5h
          : needsEst7d
            ? start7d
            : start5h;
      estRow = await db
        .prepare(SQL_POOL_DUAL_WINDOW_QUOTA_SUM)
        .bind(start7d, start5h, groupId, poolId, minStartIso, nowIso)
        .first<{ quota_usd_7d: number; quota_usd_5h: number }>();
    }

    for (const windowType of ['5h', '7d'] as const) {
      const w = windowType === '5h' ? w5 : w7;
      const t = timings[windowType];
      if (!w || !t) continue;

      let remainingPct: number;
      let basis: 'official' | 'estimated';
      if (hasOfficialMap[windowType] && w.remaining_pct !== null) {
        remainingPct = clampPct(w.remaining_pct);
        basis = 'official';
      } else {
        if (!Number.isFinite(w.cap_usd) || w.cap_usd <= 0) continue;
        const groupQuotaUsd = Number(
          windowType === '5h' ? (estRow?.quota_usd_5h ?? 0) : (estRow?.quota_usd_7d ?? 0),
        );
        remainingPct = clampPct(100 - (groupQuotaUsd / w.cap_usd) * 100);
        basis = 'estimated';
      }

      const kvKey = poolLowAlertKvKey(poolId, windowType);
      if (remainingPct > thresholds[0]! && !cachedAlertRows.has(kvKey)) continue;

      for (let attempt = 0; attempt < 2; attempt++) {
        let rawJson: string | null;
        if (attempt === 0) {
          rawJson = cachedAlertRows.get(kvKey) ?? null;
        } else {
          const kvRow = await db
            .prepare(SQL_Q9_CONFIG_KV_GET)
            .bind(groupId, kvKey)
            .first<{ value_json: string }>();
          rawJson = kvRow?.value_json ?? null;
        }

        let prevState: PoolLowAlertState | null = null;
        const hadRow = rawJson !== null;
        if (rawJson !== null) {
          try {
            prevState = JSON.parse(rawJson) as PoolLowAlertState;
          } catch {
            prevState = null;
          }
        }
        const parsedRev = Number(prevState?.rev ?? 0);
        const prevRev = Number.isFinite(parsedRev) ? Math.trunc(parsedRev) : 0;

        const windowKey = resolvePoolLowWindowKey(
          w,
          t.effectiveStartIso,
          t.resetAtIso,
          t.activeWindow,
          windowType,
          prevState,
          nowMs,
          nowIso,
        );

        const trans = evaluatePoolLowTransition(
          prevState,
          windowKey,
          remainingPct,
          thresholds,
          nowIso,
        );
        const trackedResetAt = t.resetAtIso ?? w.reset_at ?? null;
        const needsMetadataSync =
          !trans.shouldFire &&
          hadRow &&
          prevState !== null &&
          prevState.window_key === windowKey &&
          ((prevState.last_reset_at ?? null) !== trackedResetAt ||
            (prevState.last_effective_start ?? null) !== t.effectiveStartIso);

        if (!trans.shouldFire && !needsMetadataSync) {
          break;
        }
        const triggeredThresholdPct = trans.triggeredThresholdPct;

        const committedRev = prevRev + 1;
        const nextWithRev: PoolLowAlertState = needsMetadataSync
          ? {
              ...prevState!,
              last_reset_at: trackedResetAt,
              last_effective_start: t.effectiveStartIso,
              rev: committedRev,
            }
          : {
              ...trans.nextState,
              last_reset_at: trackedResetAt,
              last_effective_start: t.effectiveStartIso,
              rev: committedRev,
            };

        const casRes = hadRow
          ? await db
              .prepare(
                `UPDATE config_kv
                 SET value_json = ?, updated_at = ?
                 WHERE group_id = ? AND key = ?
                   AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?`,
              )
              .bind(JSON.stringify(nextWithRev), nowIso, groupId, kvKey, prevRev)
              .run()
          : await db
              .prepare(
                `INSERT INTO config_kv (group_id, key, value_json, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(group_id, key) DO NOTHING`,
              )
              .bind(groupId, kvKey, JSON.stringify(nextWithRev), nowIso)
              .run();

        if ((casRes.meta?.changes ?? 0) === 0) {
          continue;
        }

        if (needsMetadataSync || triggeredThresholdPct === null) {
          break;
        }

        const poolLabel = poolId === 'gemini' ? 'Gemini' : '3P (Claude/GPT)';
        const winLabel = windowType === '5h' ? '5h' : '7d';
        const basisLabel = basis === 'official' ? '官方快照' : '估算消耗';
        const resetText = t.resetAtIso
          ? `${formatCountdown(t.resetAtIso, nowMs)}（${formatUtcInTimezone(t.resetAtIso, groupConfig.group_timezone)}）`
          : '暂无官方重置时间';
        const severity: NotificationSeverity =
          triggeredThresholdPct <= 10 || remainingPct <= 10 ? 'urgent' : 'warning';
        const dedupeKey = `${groupId}:pool_low:${poolId}:${windowType}:${windowKey}:t${triggeredThresholdPct}`;

        const results = await dispatchNotifications(
          groupConfig,
          env,
          {
            event: 'quota_alert',
            group_id: groupId,
            group_name: groupConfig.group_name,
            timestamp: nowIso,
            title: `【全池低余量】${poolLabel} ${winLabel} 剩余 ${remainingPct.toFixed(1)}%`,
            text: `${groupConfig.group_name} 的 ${poolLabel} ${winLabel} 全池剩余配额降至 ${remainingPct.toFixed(1)}%（触发 ${triggeredThresholdPct}% 提醒档位，依据：${basisLabel}；${resetText}）。`,
            details: {
              pool_id: poolId,
              window_type: windowType,
              remaining_pct: remainingPct,
              threshold_pct: triggeredThresholdPct,
              configured_thresholds_pct: thresholds,
              basis,
              reset_at: t.resetAtIso,
              cap_usd: w.cap_usd,
            },
            dedupe_key: dedupeKey,
            severity,
            category: 'pool_low',
            target_user_id: null,
            pool_id: poolId,
            window_type: windowType,
          },
          fetchImpl,
        );

        const failed = results.filter((r) => !r.ok);
        if (failed.length > 0) {
          console.error(
            'Pool-low alert notification delivery failure:',
            JSON.stringify({
              group_id: groupId,
              pool_id: poolId,
              window_type: windowType,
              remaining_pct: remainingPct,
              failed: failed.map((f) => ({
                channel: f.channel,
                error: sanitizeNotifyError(f.error),
              })),
            }),
          );
        }

        if (results.length > 0 && failed.length === results.length) {
          if (hadRow && prevState) {
            const restored: PoolLowAlertState = {
              ...prevState,
              rev: committedRev + 1,
            };
            await db
              .prepare(
                `UPDATE config_kv
                 SET value_json = ?, updated_at = ?
                 WHERE group_id = ? AND key = ?
                   AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?`,
              )
              .bind(JSON.stringify(restored), nowIso, groupId, kvKey, committedRev)
              .run();
          } else {
            await db
              .prepare(
                `DELETE FROM config_kv
                 WHERE group_id = ? AND key = ?
                   AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?`,
              )
              .bind(groupId, kvKey, committedRev)
              .run();
          }
        } else {
          triggered.push({
            pool_id: poolId,
            window_type: windowType,
            remaining_pct: remainingPct,
            threshold_pct: triggeredThresholdPct,
            basis,
          });
        }

        break;
      }
    }
  }

  return triggered;
}
