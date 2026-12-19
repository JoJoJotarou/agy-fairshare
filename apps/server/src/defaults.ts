import {
  BACKFILL_ID_RE,
  BUILTIN_SAFETY_ALIASES,
  CONFIG_SCHEMA_VERSION,
  createDefaultGroupConfig,
  DEFAULT_EFFORT_SUFFIX_REGEX,
  DEFAULT_MODEL_RATES,
  DEFAULT_POOL_LOW_THRESHOLDS,
  EMAIL_RE,
  EVENT_ID_RE,
  GROUP_OR_DEVICE_ID_RE,
  GroupConfigSchema,
  groupNotifierEnvPrefix,
  isSafeEffortSuffixRegex,
  isValidUtcIso,
  LEGACY_DEFAULT_EFFORT_SUFFIX_REGEX,
  MAX_BREAKDOWN_HISTORY_CYCLES,
  MAX_TOKENS_PER_EVENT,
  normalizeGoogleEmail,
  normalizePlanTier,
  POOL_LOW_THRESHOLD_MAX,
  POOL_LOW_THRESHOLD_MAX_COUNT,
  POOL_LOW_THRESHOLD_MIN,
  POOLS,
  resolvePoolLowThresholds,
  SAFE_EFFORT_SUFFIXES,
  sanitizeGroupIdForEnv,
  SCHEMA_VER_RE,
  SCHEMA_VERSION,
  TIER_PRESETS,
  USER_ID_RE,
  UTC_ISO_RE,
  WINDOW_DURATION_SECONDS,
  WINDOWS,
} from '@agy-fairshare/shared';
import type { GroupConfig } from './types.js';

export {
  BACKFILL_ID_RE,
  BUILTIN_SAFETY_ALIASES,
  CONFIG_SCHEMA_VERSION,
  createDefaultGroupConfig,
  DEFAULT_EFFORT_SUFFIX_REGEX,
  DEFAULT_MODEL_RATES,
  DEFAULT_POOL_LOW_THRESHOLDS,
  EMAIL_RE,
  EVENT_ID_RE,
  GROUP_OR_DEVICE_ID_RE,
  groupNotifierEnvPrefix,
  isSafeEffortSuffixRegex,
  isValidUtcIso,
  LEGACY_DEFAULT_EFFORT_SUFFIX_REGEX,
  MAX_BREAKDOWN_HISTORY_CYCLES,
  MAX_TOKENS_PER_EVENT,
  normalizeGoogleEmail,
  normalizePlanTier,
  POOL_LOW_THRESHOLD_MAX,
  POOL_LOW_THRESHOLD_MAX_COUNT,
  POOL_LOW_THRESHOLD_MIN,
  POOLS,
  resolvePoolLowThresholds,
  SAFE_EFFORT_SUFFIXES,
  sanitizeGroupIdForEnv,
  SCHEMA_VER_RE,
  SCHEMA_VERSION,
  TIER_PRESETS,
  USER_ID_RE,
  UTC_ISO_RE,
  WINDOW_DURATION_SECONDS,
  WINDOWS,
};

export function toUtcIso(dateOrMs: Date | number): string {
  const d = typeof dateOrMs === 'number' ? new Date(dateOrMs) : dateOrMs;
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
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

export function formatUtcCompact(utcIso: string): string {
  const ms = Date.parse(utcIso);
  if (!Number.isFinite(ms)) return utcIso;
  const d = new Date(ms);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

export function stripHollowFairnessFields<T extends Record<string, unknown>>(fairness: T): T {
  return fairness;
}

/**
 * Validate GroupConfig via @agy-fairshare/shared Zod schema.
 * Strictly allows only pro_1x | ultra_5x | ultra_20x on write, and validates pool_low_pct (0 or 1..80) and pool_low_thresholds_pct.
 */
export function validateGroupConfig(
  raw: unknown,
): { ok: true; value: GroupConfig } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'group_config must be an object' };
  }

  const parsed = GroupConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path?.length ? `${first.path.join('.')}: ` : '';
    return { ok: false, message: first ? `${path}${first.message}` : 'Invalid group_config' };
  }
  return { ok: true, value: parsed.data };
}
