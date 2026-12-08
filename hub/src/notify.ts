import { randomTokenHex } from './auth.js';
import {
  formatUtcInTimezone,
  groupNotifierEnvPrefix,
  parseUtcMs,
  SCHEMA_VERSION,
  toUtcIso,
  WINDOW_DURATION_SECONDS,
} from './defaults.js';
import { computeWindowEffectiveTiming, evalPersonalAlertStatus, statusSeverity } from './fairness.js';
import type {
  AlertWindowState,
  AlertStatus,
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

function isDisallowedWebhookHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

function validateDirectWebhookUrl(
  raw: unknown,
  fieldLabel: string,
): { ok: true; value: string } | { ok: false; status: 400; error: ErrorCode; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, status: 400, error: 'bad_request', message: `${fieldLabel} must be a string` };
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
    return { ok: false, status: 400, error: 'bad_request', message: `${fieldLabel} must be a valid https:// URL` };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, status: 400, error: 'bad_request', message: `${fieldLabel} must use https://` };
  }
  if (isDisallowedWebhookHost(parsed.hostname)) {
    return { ok: false, status: 400, error: 'bad_request', message: `${fieldLabel} cannot target local or private addresses` };
  }
  return { ok: true, value: trimmed };
}

function validateDirectSecret(
  raw: unknown,
  fieldLabel: string,
): { ok: true; value: string } | { ok: false; status: 400; error: ErrorCode; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, status: 400, error: 'bad_request', message: `${fieldLabel} must be a string` };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 512) {
    return { ok: false, status: 400, error: 'bad_request', message: `${fieldLabel} is too long` };
  }
  if (/[\r\n]/.test(trimmed)) {
    return { ok: false, status: 400, error: 'bad_request', message: `${fieldLabel} contains invalid characters` };
  }
  return { ok: true, value: trimmed };
}

export function alertKvKey(userId: string, poolId: PoolId, windowType: WindowType): string {
  return `alert:${userId}:${poolId}:${windowType}`;
}

export function parseGroupNotifierBinding(
  env: Env,
  groupId: string,
): GroupNotifierBinding | null {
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
    return typeof binding.wecom_webhook?.webhook_url === 'string' && binding.wecom_webhook.webhook_url.trim().length > 0;
  }
  if (channel === 'feishu_webhook') {
    if (field === 'signing_secret') {
      return (
        typeof binding.feishu_webhook?.signing_secret === 'string' &&
        binding.feishu_webhook.signing_secret.trim().length > 0
      );
    }
    return typeof binding.feishu_webhook?.webhook_url === 'string' && binding.feishu_webhook.webhook_url.trim().length > 0;
  }
  if (channel === 'telegram_bot') {
    return typeof binding.telegram_bot?.bot_token === 'string' && binding.telegram_bot.bot_token.trim().length > 0;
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
    if (enabled && requiredWhenEnabled && !hasDirectValue && !hasChannelOperatorBinding(binding, channel, field)) {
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
    return { ok: false, status: 400, error: 'bad_request', message: `${channel} env var name must be a string` };
  }
  const trimmed = envVarName.trim();
  if (trimmed.length === 0) {
    if (enabled && requiredWhenEnabled && !hasDirectValue && !hasChannelOperatorBinding(binding, channel, field)) {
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
 * P0-1: Strictly validate notifier env bindings & Telegram chat_id allowlist for a group
 * on BOTH config write (PUT /v1/admin/config) and dispatch.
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

  if (notifiers.wecom_webhook !== undefined) {
    const wc = notifiers.wecom_webhook;
    if (!wc || typeof wc !== 'object' || typeof wc.enabled !== 'boolean') {
      return { ok: false, status: 400, error: 'bad_request', message: 'Invalid wecom_webhook config' };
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
  }

  if (notifiers.feishu_webhook !== undefined) {
    const fs = notifiers.feishu_webhook;
    if (!fs || typeof fs !== 'object' || typeof fs.enabled !== 'boolean') {
      return { ok: false, status: 400, error: 'bad_request', message: 'Invalid feishu_webhook config' };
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
  }

  if (notifiers.telegram_bot !== undefined) {
    const tg = notifiers.telegram_bot;
    if (!tg || typeof tg !== 'object' || typeof tg.enabled !== 'boolean' || typeof tg.chat_id !== 'string') {
      return { ok: false, status: 400, error: 'bad_request', message: 'Invalid telegram_bot config' };
    }
    const directToken = validateDirectSecret(tg.bot_token, 'telegram_bot.bot_token');
    if (!directToken.ok) return directToken;
    const r = validateEnvVarBinding(
      groupId,
      tg.bot_token_env,
      true,
      tg.enabled,
      'telegram_bot',
      'bot_token',
      binding,
      directToken.value.length > 0,
    );
    if (!r.ok) return r;

    const chatId = tg.chat_id.trim();
    if (tg.enabled && chatId.length === 0) {
      return { ok: false, status: 400, error: 'bad_request', message: 'telegram_bot.chat_id is required when enabled' };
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
    }
  }

  if (notifiers.generic_webhook !== undefined) {
    const gw = notifiers.generic_webhook;
    if (!gw || typeof gw !== 'object' || typeof gw.enabled !== 'boolean') {
      return { ok: false, status: 400, error: 'bad_request', message: 'Invalid generic_webhook config' };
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

export interface AlertEvaluationInput {
  progressPct: number | null;
  status: AlertStatus;
  tailBorrowOpen: boolean;
  windowKey: string;
  prevState: AlertWindowState | undefined;
  fairness: FairnessConfig;
  nowMs: number;
  isBackfill: boolean;
  acceptedDeltaQuotaUsd?: number;
}

export interface AlertEvaluationOutput {
  shouldNotify: boolean;
  triggeredLevel: AlertStatus | null;
  nextState: AlertWindowState;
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

  const base: AlertWindowState =
    prevState && prevState.window_key === windowKey
      ? { ...prevState }
      : {
          window_key: windowKey,
          last_level: 'OK',
          last_pct: 0,
          last_notified_at: null,
          rev: prevState?.rev ?? 0,
        };

  if (tailBorrowOpen || status === 'N_A' || status === 'OK') {
    return { shouldNotify: false, triggeredLevel: null, nextState: base };
  }

  const prevSev = statusSeverity(base.last_level);
  const currSev = statusSeverity(status);

  // Escalation: OK -> WARN_80 -> WARN_95 -> OVER_100
  if (currSev > prevSev) {
    const nextState: AlertWindowState = {
      ...base,
      window_key: windowKey,
      last_level: status,
      last_pct: currentPct,
      // P1-7: Always record last_notified_at = nowIso even on backfill so subsequent live events don't spam OVER_REPEAT
      last_notified_at: nowIso,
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
      const nextState: AlertWindowState = {
        ...base,
        window_key: windowKey,
        last_level: 'OVER_REPEAT',
        last_pct: currentPct,
        last_notified_at: nowIso,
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
      return { category: 'weekly_summary', severity: 'info' };
  }
}

/**
 * P2-6: Build canonical NotificationEvent conforming strictly to schema/json/notification-event.schema.json.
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
  const summary = `${message.text}\n- Group: ${message.group_name} (${message.group_id})\n- Local Time: ${localTs}`.slice(
    0,
    2000,
  );

  return {
    schema_version: SCHEMA_VERSION,
    notif_id: notifId,
    dedupe_key: dedupeKey,
    severity: message.severity ?? (message.event === 'test' ? 'info' : 'warning'),
    category: message.category ?? 'weekly_summary',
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

export async function dispatchNotifications(
  groupConfig: GroupConfig,
  env: Env,
  message: NotificationMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<NotifyResult[]> {
  const results: NotifyResult[] = [];
  const notifiers = groupConfig.notifiers ?? {};
  const groupId = message.group_id;
  const binding = parseGroupNotifierBinding(env, groupId);
  const localTs = formatUtcInTimezone(message.timestamp, groupConfig.group_timezone);
  const humanBody = `${message.text}\n时间：${localTs}`;

  // 1. WeCom Webhook
  if (notifiers.wecom_webhook?.enabled) {
    const directCheck = validateDirectWebhookUrl(notifiers.wecom_webhook.webhook_url, 'wecom_webhook.webhook_url');
    const resolved = !directCheck.ok
      ? { ok: false as const, error: directCheck.message }
      : directCheck.value
        ? { ok: true as const, value: directCheck.value }
        : resolveGroupScopedSecret(
            env,
            groupId,
            notifiers.wecom_webhook.webhook_url_env,
            binding?.wecom_webhook?.webhook_url,
          );
    if (!resolved.ok) {
      results.push({ channel: 'wecom_webhook', ok: false, error: resolved.error });
    } else if (!resolved.value) {
      results.push({
        channel: 'wecom_webhook',
        ok: false,
        error: 'Missing WeCom webhook URL',
      });
    } else {
      try {
        const res = await fetchImpl(resolved.value, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            msgtype: 'markdown',
            markdown: { content: `**${message.title}**\n${humanBody}` },
          }),
        });
        results.push({
          channel: 'wecom_webhook',
          ok: res.ok,
          error: res.ok ? null : `HTTP ${res.status}`,
        });
      } catch (err) {
        results.push({
          channel: 'wecom_webhook',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 2. Feishu Webhook (with optional HMAC-SHA256 signing)
  if (notifiers.feishu_webhook?.enabled) {
    const directUrlCheck = validateDirectWebhookUrl(notifiers.feishu_webhook.webhook_url, 'feishu_webhook.webhook_url');
    const resolvedUrl = !directUrlCheck.ok
      ? { ok: false as const, error: directUrlCheck.message }
      : directUrlCheck.value
        ? { ok: true as const, value: directUrlCheck.value }
        : resolveGroupScopedSecret(
            env,
            groupId,
            notifiers.feishu_webhook.webhook_url_env,
            binding?.feishu_webhook?.webhook_url,
          );
    const directSecretCheck = validateDirectSecret(
      notifiers.feishu_webhook.signing_secret,
      'feishu_webhook.signing_secret',
    );
    const resolvedSecret = !directSecretCheck.ok
      ? { ok: false as const, error: directSecretCheck.message }
      : directSecretCheck.value
        ? { ok: true as const, value: directSecretCheck.value }
        : resolveGroupScopedSecret(
            env,
            groupId,
            notifiers.feishu_webhook.signing_secret_env,
            binding?.feishu_webhook?.signing_secret,
          );
    if (!resolvedUrl.ok) {
      results.push({ channel: 'feishu_webhook', ok: false, error: resolvedUrl.error });
    } else if (!resolvedSecret.ok) {
      results.push({ channel: 'feishu_webhook', ok: false, error: resolvedSecret.error });
    } else if (!resolvedUrl.value) {
      results.push({
        channel: 'feishu_webhook',
        ok: false,
        error: 'Missing Feishu webhook URL',
      });
    } else {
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
          body: JSON.stringify(payload),
        });
        results.push({
          channel: 'feishu_webhook',
          ok: res.ok,
          error: res.ok ? null : `HTTP ${res.status}`,
        });
      } catch (err) {
        results.push({
          channel: 'feishu_webhook',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 3. Telegram Bot (supports direct bot_token + chat_id, or env/operator-bound with allowed_chat_ids)
  if (notifiers.telegram_bot?.enabled) {
    const directTokenCheck = validateDirectSecret(notifiers.telegram_bot.bot_token, 'telegram_bot.bot_token');
    const hasDirectToken = directTokenCheck.ok && directTokenCheck.value.length > 0;
    const resolvedToken = !directTokenCheck.ok
      ? { ok: false as const, error: directTokenCheck.message }
      : hasDirectToken
        ? { ok: true as const, value: directTokenCheck.value }
        : resolveGroupScopedSecret(
            env,
            groupId,
            notifiers.telegram_bot.bot_token_env,
            binding?.telegram_bot?.bot_token,
          );
    const chatId = notifiers.telegram_bot.chat_id?.trim() ?? '';
    const allowedChatIds = getAllowedTelegramChatIds(env, groupId);

    if (!resolvedToken.ok) {
      results.push({ channel: 'telegram_bot', ok: false, error: resolvedToken.error });
    } else if (!resolvedToken.value || !chatId) {
      results.push({
        channel: 'telegram_bot',
        ok: false,
        error: !resolvedToken.value
          ? 'Missing Telegram Bot Token'
          : 'Missing telegram_bot.chat_id',
      });
    } else if (
      (allowedChatIds !== null && !allowedChatIds.includes(chatId)) ||
      (!hasDirectToken && allowedChatIds === null)
    ) {
      results.push({
        channel: 'telegram_bot',
        ok: false,
        error: `Telegram chat_id '${chatId}' is not authorized for group '${groupId}'`,
      });
    } else {
      try {
        const res = await fetchImpl(
          `https://api.telegram.org/bot${resolvedToken.value}/sendMessage`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: chatId,
              text: `*${message.title}*\n${humanBody}`,
              parse_mode: 'Markdown',
            }),
          },
        );
        results.push({
          channel: 'telegram_bot',
          ok: res.ok,
          error: res.ok ? null : `HTTP ${res.status}`,
        });
      } catch (err) {
        results.push({
          channel: 'telegram_bot',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 4. Generic Webhook (canonical notification-event.schema.json payload!)
  if (notifiers.generic_webhook?.enabled) {
    const directUrlCheck = validateDirectWebhookUrl(notifiers.generic_webhook.url, 'generic_webhook.url');
    const resolvedUrl = !directUrlCheck.ok
      ? { ok: false as const, error: directUrlCheck.message }
      : directUrlCheck.value
        ? { ok: true as const, value: directUrlCheck.value }
        : resolveGroupScopedSecret(
            env,
            groupId,
            notifiers.generic_webhook.url_env,
            binding?.generic_webhook?.url ?? binding?.generic_webhook?.webhook_url,
          );
    if (!resolvedUrl.ok) {
      results.push({ channel: 'generic_webhook', ok: false, error: resolvedUrl.error });
    } else if (!resolvedUrl.value) {
      results.push({
        channel: 'generic_webhook',
        ok: false,
        error: 'Missing Generic webhook URL',
      });
    } else {
      try {
        const canonicalPayload = buildCanonicalNotificationEvent(message, groupConfig);
        const res = await fetchImpl(resolvedUrl.value, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(canonicalPayload),
        });
        results.push({
          channel: 'generic_webhook',
          ok: res.ok,
          error: res.ok ? null : `HTTP ${res.status}`,
        });
      } catch (err) {
        results.push({
          channel: 'generic_webhook',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return results;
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
      category: 'weekly_summary',
      target_user_id: null,
      pool_id: null,
      window_type: null,
    },
    fetchImpl,
  );
}

function resolveAlertCycleKey(
  win: QuotaWindowRecord,
  timingResetAtIso: string | null,
  windowType: WindowType,
  prevState: AlertWindowState | undefined,
  nowMs: number,
  nowIso: string,
): string {
  if (timingResetAtIso) {
    return timingResetAtIso;
  }
  if (win.accounting_started_at) {
    return `acct:${win.accounting_started_at}`;
  }
  if (win.reset_at) {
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
  if (touchedPools.length === 0) return [];
  const nowIso = toUtcIso(nowMs);

  const [membersRes, windowsRes] = await Promise.all([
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
  ]);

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
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END), 0.0) AS quota_usd_7d,
                COALESCE(SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END), 0.0) AS quota_usd_5h
         FROM usage_events
         WHERE group_id = ? AND user_id = ? AND pool_id = ? AND event_ts >= ?`,
      )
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
        const kvRow = await db
          .prepare(`SELECT value_json FROM config_kv WHERE group_id = ? AND key = ?`)
          .bind(groupId, kvKey)
          .first<{ value_json: string }>();

        let prevState: AlertWindowState | undefined;
        const hadRow = kvRow !== null;
        if (kvRow) {
          try {
            prevState = JSON.parse(kvRow.value_json) as AlertWindowState;
          } catch {
            prevState = undefined;
          }
        }
        const prevRev = prevState?.rev ?? 0;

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

        const stateChanged =
          !prevState ||
          prevState.window_key !== trans.nextState.window_key ||
          prevState.last_level !== trans.nextState.last_level ||
          prevState.last_pct !== trans.nextState.last_pct ||
          prevState.last_notified_at !== trans.nextState.last_notified_at;

        if (!stateChanged) {
          break;
        }

        const nextWithRev: AlertWindowState = {
          ...trans.nextState,
          rev: prevRev + 1,
        };

        const casRes = hadRow
          ? await db
              .prepare(
                `UPDATE config_kv
                 SET value_json = ?, updated_at = ?
                 WHERE group_id = ? AND key = ?
                   AND CAST(json_extract(value_json, '$.rev') AS INTEGER) = ?`,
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
          triggered.push({
            pool_id: poolId,
            window_type: chk.windowType,
            level: trans.triggeredLevel,
          });
          const pct = (evalRes.progressPct ?? 0).toFixed(1);
          const { category, severity } = alertLevelToCategoryAndSeverity(trans.triggeredLevel);
          const dedupeKey = `${groupId}:${userId}:${poolId}:${chk.windowType}:${windowKey}:${trans.triggeredLevel}:r${nextWithRev.rev}`;
          await dispatchNotifications(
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
        }

        break;
      }
    }
  }

  return triggered;
}
