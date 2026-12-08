import type { GroupConfig, ModelRates, PlanTier, PoolId, WindowType } from './types.js';

export const SCHEMA_VERSION = '2.1.0';
export const CONFIG_SCHEMA_VERSION = '2.0.0';

export const WINDOW_DURATION_SECONDS: Record<WindowType, number> = {
  '5h': 5 * 3600,
  '7d': 7 * 86400,
};

export const POOLS: readonly PoolId[] = ['gemini', '3p'] as const;
export const WINDOWS: readonly WindowType[] = ['5h', '7d'] as const;

export const TIER_PRESETS: Record<PlanTier, Record<PoolId, Record<WindowType, number>>> = {
  pro_1x: {
    gemini: { '5h': 30, '7d': 120 },
    '3p': { '5h': 6, '7d': 12 },
  },
  ultra_5x: {
    gemini: { '5h': 150, '7d': 600 },
    '3p': { '5h': 12.5, '7d': 25 },
  },
  ultra_20x: {
    gemini: { '5h': 600, '7d': 2400 },
    '3p': { '5h': 50, '7d': 100 },
  },
  custom: {
    gemini: { '5h': 150, '7d': 600 },
    '3p': { '5h': 12.5, '7d': 25 },
  },
};

export const DEFAULT_MODEL_RATES: ModelRates = {
  schema_version: '2.0.0',
  updated_at: '2026-12-07T00:00:00Z',
  effort_suffix_regex: '-(extra-low|low|medium|high|xhigh|max|tiered|control|thinking|trial|n|r)$',
  ignored_patterns: ['*byom*'],
  fallback_rate: {
    pool_id: 'gemini',
    input_per_1m_usd: 2.0,
    cache_read_per_1m_usd: 0.1,
    cache_creation_per_1m_usd: 2.0,
    output_per_1m_usd: 10.0,
    quota_multiplier: 1.0,
  },
  aliases: {
    'antigravity-default': 'gemini-4-neon',
    'gemini-pro-orchestrator-neon': 'gemini-4-neon',
    'gemini-pro-orchestrator-argon': 'gemini-4-argon',
    'gemini-pro-orchestrator': 'gemini-4-carbon',
  },
  models: {
    'gemini-4-neon': {
      pool_id: 'gemini',
      input_per_1m_usd: 3.0,
      cache_read_per_1m_usd: 0.15,
      cache_creation_per_1m_usd: 3.0,
      output_per_1m_usd: 15.0,
      quota_multiplier: 1.0,
    },
    'gemini-4-carbon': {
      pool_id: 'gemini',
      input_per_1m_usd: 4.0,
      cache_read_per_1m_usd: 0.2,
      cache_creation_per_1m_usd: 4.0,
      output_per_1m_usd: 20.0,
      quota_multiplier: 3.0,
    },
    'gemini-4-hydrogen': {
      pool_id: 'gemini',
      input_per_1m_usd: 1.5,
      cache_read_per_1m_usd: 0.075,
      cache_creation_per_1m_usd: 1.5,
      output_per_1m_usd: 7.5,
      quota_multiplier: 1.0,
    },
    'gemini-4-argon': {
      pool_id: 'gemini',
      input_per_1m_usd: 4.0,
      cache_read_per_1m_usd: 0.2,
      cache_creation_per_1m_usd: 4.0,
      output_per_1m_usd: 20.0,
      quota_multiplier: 1.0,
    },
    'claude-opus-5-5': {
      pool_id: '3p',
      input_per_1m_usd: 4.0,
      cache_read_per_1m_usd: 0.2,
      cache_creation_per_1m_usd: 5.0,
      output_per_1m_usd: 20.0,
      quota_multiplier: 1.0,
    },
    'claude-sonnet-5-5': {
      pool_id: '3p',
      input_per_1m_usd: 2.0,
      cache_read_per_1m_usd: 0.1,
      cache_creation_per_1m_usd: 2.5,
      output_per_1m_usd: 10.0,
      quota_multiplier: 1.0,
    },
  },
};

export function sanitizeGroupIdForEnv(groupId: string): string {
  return groupId.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

export function groupNotifierEnvPrefix(groupId: string): string {
  return `GROUP_${sanitizeGroupIdForEnv(groupId)}_`;
}

export function createDefaultGroupConfig(
  groupName = 'Family Group',
  planTier: PlanTier = 'ultra_5x',
  groupId?: string,
): GroupConfig {
  const prefix = groupId ? groupNotifierEnvPrefix(groupId) : '';
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    group_name: groupName,
    group_timezone: 'Asia/Shanghai',
    plan_tier: planTier,
    share_mode: 'equal',
    fairness: {
      tail_7d_enabled: false,
      tail_7d_hours: 24,
      pool_low_pct: 20,
      warn_pct: 80,
      near_limit_pct: 95,
      overspend_step_pct: 3,
      overspend_repeat_minutes: 10,
      state_cache_seconds: 300,
    },
    calibration: {
      auto_median_samples: 3,
      min_drop_pct: 2.0,
      quiet_margin_seconds: 120,
      redrift_threshold_pct: 25.0,
    },
    retention_days: 30,
    notifiers: {
      wecom_webhook: {
        enabled: false,
        webhook_url: '',
        webhook_url_env: prefix ? `${prefix}WECOM_WEBHOOK_URL` : '',
      },
      feishu_webhook: {
        enabled: false,
        webhook_url: '',
        signing_secret: '',
        webhook_url_env: prefix ? `${prefix}FEISHU_WEBHOOK_URL` : '',
        signing_secret_env: prefix ? `${prefix}FEISHU_SIGNING_SECRET` : null,
      },
      telegram_bot: {
        enabled: false,
        bot_token: '',
        bot_token_env: prefix ? `${prefix}TELEGRAM_BOT_TOKEN` : '',
        chat_id: '',
      },
      generic_webhook: {
        enabled: false,
        url: '',
        url_env: prefix ? `${prefix}GENERIC_WEBHOOK_URL` : '',
      },
    },
  };
}

export const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const SCHEMA_VER_RE = /^2\.[0-9]+\.[0-9]+$/;
export const USER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const GROUP_OR_DEVICE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const EVENT_ID_RE = /^[0-9a-f]{64}$/;
export const BACKFILL_ID_RE = /^bf_[A-Za-z0-9_-]{8,48}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeGoogleEmail(raw: unknown): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, message: 'google_email must be a string' };
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return { ok: true, value: null };
  if (trimmed.length > 254 || !EMAIL_RE.test(trimmed)) {
    return { ok: false, message: 'Invalid google_email format' };
  }
  return { ok: true, value: trimmed };
}

export function toUtcIso(dateOrMs: Date | number): string {
  const d = typeof dateOrMs === 'number' ? new Date(dateOrMs) : dateOrMs;
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function isValidUtcIso(val: unknown): val is string {
  if (typeof val !== 'string' || !UTC_ISO_RE.test(val)) return false;
  const ms = Date.parse(val);
  if (!Number.isFinite(ms)) return false;
  return toUtcIso(ms) === val;
}

export function parseUtcMs(iso: string): number {
  return Date.parse(iso);
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function round4(n: number): number {
  return Math.round((n + Number.EPSILON) * 10_000) / 10_000;
}

export function roundPositiveCapUsd(cap: number): number {
  if (!Number.isFinite(cap) || cap <= 0) return 0;
  const r = round4(cap);
  return r > 0 ? r : cap;
}

export function isValidIanaTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length < 1 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function formatUtcInTimezone(utcIso: string, timeZone: string): string {
  const ms = Date.parse(utcIso);
  if (!Number.isFinite(ms)) return utcIso;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(ms));
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
    const hh = get('hour') === '24' ? '00' : get('hour');
    return `${get('year')}-${get('month')}-${get('day')} ${hh}:${get('minute')}:${get('second')} (${timeZone})`;
  } catch {
    return `${utcIso} (UTC)`;
  }
}

export function formatUtcDateInTimezone(utcIso: string, timeZone: string): string {
  const ms = Date.parse(utcIso);
  if (!Number.isFinite(ms)) return utcIso.slice(0, 10);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms));
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return utcIso.slice(0, 10);
  }
}

export function validateGroupConfig(raw: unknown): { ok: true; value: GroupConfig } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'group_config must be an object' };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.schema_version !== 'string' || !SCHEMA_VER_RE.test(obj.schema_version)) {
    return { ok: false, message: 'group_config.schema_version must match 2.x.y' };
  }
  if (typeof obj.group_name !== 'string' || obj.group_name.trim().length < 1 || obj.group_name.length > 64) {
    return { ok: false, message: 'group_config.group_name must be 1..64 non-blank characters' };
  }
  if (!isValidIanaTimezone(obj.group_timezone)) {
    return { ok: false, message: 'group_config.group_timezone must be a valid IANA timezone (1..64 chars)' };
  }
  if (!['pro_1x', 'ultra_5x', 'ultra_20x', 'custom'].includes(String(obj.plan_tier))) {
    return { ok: false, message: 'Invalid plan_tier' };
  }
  if (obj.share_mode !== undefined && obj.share_mode !== 'equal' && obj.share_mode !== 'custom') {
    return { ok: false, message: 'share_mode must be equal or custom' };
  }
  if (
    typeof obj.retention_days !== 'number' ||
    !Number.isInteger(obj.retention_days) ||
    obj.retention_days < 7 ||
    obj.retention_days > 90
  ) {
    return { ok: false, message: 'retention_days must be an integer between 7 and 90' };
  }

  const f = obj.fairness as Record<string, unknown> | undefined;
  if (!f || typeof f !== 'object' || Array.isArray(f)) {
    return { ok: false, message: 'group_config.fairness is required' };
  }
  if (typeof f.tail_7d_enabled !== 'boolean') {
    return { ok: false, message: 'fairness.tail_7d_enabled must be a boolean' };
  }
  if (!Number.isInteger(f.tail_7d_hours) || (f.tail_7d_hours as number) < 1 || (f.tail_7d_hours as number) > 72) {
    return { ok: false, message: 'fairness.tail_7d_hours must be 1..72' };
  }
  if (typeof f.pool_low_pct !== 'number' || !Number.isFinite(f.pool_low_pct) || f.pool_low_pct < 10 || f.pool_low_pct > 30) {
    return { ok: false, message: 'fairness.pool_low_pct must be 10..30' };
  }
  if (typeof f.warn_pct !== 'number' || !Number.isFinite(f.warn_pct) || f.warn_pct < 70 || f.warn_pct > 89) {
    return { ok: false, message: 'fairness.warn_pct must be 70..89' };
  }
  if (typeof f.near_limit_pct !== 'number' || !Number.isFinite(f.near_limit_pct) || f.near_limit_pct < 90 || f.near_limit_pct > 99) {
    return { ok: false, message: 'fairness.near_limit_pct must be 90..99' };
  }
  if (f.warn_pct >= f.near_limit_pct || f.near_limit_pct >= 100) {
    return { ok: false, message: 'Must satisfy warn_pct < near_limit_pct < 100' };
  }
  if (typeof f.overspend_step_pct !== 'number' || !Number.isFinite(f.overspend_step_pct) || f.overspend_step_pct < 1 || f.overspend_step_pct > 5) {
    return { ok: false, message: 'fairness.overspend_step_pct must be 1..5' };
  }
  if (
    !Number.isInteger(f.overspend_repeat_minutes) ||
    (f.overspend_repeat_minutes as number) < 5 ||
    (f.overspend_repeat_minutes as number) > 15
  ) {
    return { ok: false, message: 'fairness.overspend_repeat_minutes must be 5..15' };
  }
  if (
    !Number.isInteger(f.state_cache_seconds) ||
    (f.state_cache_seconds as number) < 300 ||
    (f.state_cache_seconds as number) > 900
  ) {
    return { ok: false, message: 'fairness.state_cache_seconds must be 300..900' };
  }

  const cal = obj.calibration as Record<string, unknown> | undefined;
  if (!cal || typeof cal !== 'object' || Array.isArray(cal)) {
    return { ok: false, message: 'group_config.calibration is required' };
  }
  if (cal.auto_median_samples !== 3) {
    return { ok: false, message: 'calibration.auto_median_samples must be 3' };
  }
  if (typeof cal.min_drop_pct !== 'number' || !Number.isFinite(cal.min_drop_pct) || cal.min_drop_pct < 2 || cal.min_drop_pct > 10) {
    return { ok: false, message: 'calibration.min_drop_pct must be 2..10' };
  }
  if (
    !Number.isInteger(cal.quiet_margin_seconds) ||
    (cal.quiet_margin_seconds as number) < 120 ||
    (cal.quiet_margin_seconds as number) > 300
  ) {
    return { ok: false, message: 'calibration.quiet_margin_seconds must be 120..300' };
  }
  if (cal.redrift_threshold_pct !== 25.0) {
    return { ok: false, message: 'calibration.redrift_threshold_pct must be 25.0' };
  }

  const notifiers = obj.notifiers;
  if (!notifiers || typeof notifiers !== 'object' || Array.isArray(notifiers)) {
    return { ok: false, message: 'group_config.notifiers must be an object' };
  }

  return { ok: true, value: raw as GroupConfig };
}
