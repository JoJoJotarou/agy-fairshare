import {
  BACKFILL_ID_RE,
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
  isValidIanaTimezone,
  isValidUtcIso,
  MAX_TOKENS_PER_EVENT,
  normalizeGoogleEmail,
  normalizePlanTier,
  POOL_LOW_THRESHOLD_MAX,
  POOL_LOW_THRESHOLD_MAX_COUNT,
  POOL_LOW_THRESHOLD_MIN,
  POOLS,
  resolvePoolLowThresholds,
  sanitizeGroupIdForEnv,
  SCHEMA_VER_RE,
  SCHEMA_VERSION,
  TIER_PRESETS,
  USER_ID_RE,
  UTC_ISO_RE,
  WINDOW_DURATION_SECONDS,
  WINDOWS,
} from '@agy-fairshare/shared';
import type { BreakdownRange, GroupConfig } from './types.js';

export {
  BACKFILL_ID_RE,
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
  isValidIanaTimezone,
  isValidUtcIso,
  MAX_TOKENS_PER_EVENT,
  normalizeGoogleEmail,
  normalizePlanTier,
  POOL_LOW_THRESHOLD_MAX,
  POOL_LOW_THRESHOLD_MAX_COUNT,
  POOL_LOW_THRESHOLD_MIN,
  POOLS,
  resolvePoolLowThresholds,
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

export function createTimezoneDateFormatter(timeZone: string): (utcIso: string) => string {
  let formatter: Intl.DateTimeFormat | null = null;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    formatter = null;
  }

  return (utcIso: string): string => {
    if (!formatter) return utcIso.slice(0, 10);
    const ms = Date.parse(utcIso);
    if (!Number.isFinite(ms)) return utcIso.slice(0, 10);
    try {
      const parts = formatter.formatToParts(new Date(ms));
      const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
      return `${get('year')}-${get('month')}-${get('day')}`;
    } catch {
      return utcIso.slice(0, 10);
    }
  };
}

export function formatUtcDateInTimezone(utcIso: string, timeZone: string): string {
  return createTimezoneDateFormatter(timeZone)(utcIso);
}

function getZonedWallClockParts(
  utcMs: number,
  formatter: Intl.DateTimeFormat,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = formatter.formatToParts(new Date(utcMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0';
  const rawHour = Number(get('hour'));
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(get('minute')),
    second: Number(get('second')),
  };
}

/**
 * Compute UTC epoch ms for local midnight (00:00:00) `daysAgo` calendar days before `nowMs`
 * in the given IANA timezone, resolving the first valid instant of that local date so
 * DST spring-forward midnight skips (e.g. America/Santiago 00:00 -> 01:00) resolve cleanly.
 */
export function getLocalMidnightMs(nowMs: number, timeZone: string, daysAgo = 0): number {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const nowParts = getZonedWallClockParts(nowMs, formatter);
    const targetAsUtc = Date.UTC(
      nowParts.year,
      nowParts.month - 1,
      nowParts.day - daysAgo,
      0,
      0,
      0,
    );
    const targetUtcDate = new Date(targetAsUtc);
    const targetDateStr = `${String(targetUtcDate.getUTCFullYear()).padStart(4, '0')}-${String(
      targetUtcDate.getUTCMonth() + 1,
    ).padStart(2, '0')}-${String(targetUtcDate.getUTCDate()).padStart(2, '0')}`;

    const formatLocalDate = (ms: number) => {
      const p = getZonedWallClockParts(ms, formatter);
      return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(
        p.day,
      ).padStart(2, '0')}`;
    };

    const offsetAt = (ms: number) => {
      const p = getZonedWallClockParts(ms, formatter);
      const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
      return localAsUtc - Math.floor(ms / 1000) * 1000;
    };
    const guess1 = targetAsUtc - offsetAt(targetAsUtc);
    const estMs = targetAsUtc - offsetAt(guess1);
    const estSec = Math.floor(estMs / 1000);

    // Scan forward from well before estSec (handling backward DST midnight rollbacks like
    // Antarctica/Casey where a date starts twice) in 15-minute steps to bracket the FIRST
    // instant whose local date reaches targetDateStr, then binary-search to 1s precision.
    const STEP_SEC = 900;
    let loSec = estSec - 6 * 3600;
    for (let i = 0; i < 16 && formatLocalDate(loSec * 1000) >= targetDateStr; i++) {
      loSec -= 6 * 3600;
    }
    if (formatLocalDate(loSec * 1000) >= targetDateStr) {
      return estMs;
    }
    let hiSec = loSec;
    for (let i = 0; i < 200 && formatLocalDate(hiSec * 1000) < targetDateStr; i++) {
      loSec = hiSec;
      hiSec += STEP_SEC;
    }
    if (formatLocalDate(hiSec * 1000) < targetDateStr) {
      return estMs;
    }

    while (loSec + 1 < hiSec) {
      const midSec = loSec + Math.floor((hiSec - loSec) / 2);
      if (formatLocalDate(midSec * 1000) < targetDateStr) {
        loSec = midSec;
      } else {
        hiSec = midSec;
      }
    }
    return hiSec * 1000;
  } catch {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daysAgo, 0, 0, 0);
  }
}

export function getNextLocalMidnightMs(nowMs: number, timeZone: string): number {
  return getLocalMidnightMs(nowMs, timeZone, -1);
}

export function resolveBreakdownWindow(
  range: BreakdownRange,
  nowMs: number,
  timeZone: string,
): {
  windowStartMs: number;
  windowStartIso: string;
  windowEndMs: number;
  windowEndIso: string;
} {
  let windowStartMs: number;
  switch (range) {
    case '5h':
      windowStartMs = nowMs - 5 * 3600_000;
      break;
    case 'today':
      windowStartMs = getLocalMidnightMs(nowMs, timeZone, 0);
      break;
    case '7d':
      windowStartMs = nowMs - 7 * 86400_000;
      break;
    case '30d':
      windowStartMs = getLocalMidnightMs(nowMs, timeZone, 29);
      break;
  }
  return {
    windowStartMs,
    windowStartIso: toUtcIso(windowStartMs),
    windowEndMs: nowMs,
    windowEndIso: toUtcIso(nowMs),
  };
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
