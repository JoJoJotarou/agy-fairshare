import type { Locale } from '@/i18n';

export const TIMEZONE_STORAGE_KEY = 'fs_tz';

export const COMMON_TIMEZONES: readonly string[] = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Seoul',
  'America/Los_Angeles',
  'America/New_York',
  'America/Chicago',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Australia/Sydney',
  'Pacific/Auckland',
  'UTC',
];

export function isValidTimeZone(tz: string | null | undefined): tz is string {
  if (typeof tz !== 'string' || tz.trim().length === 0 || tz.length > 64) {
    return false;
  }
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return Boolean(fmt);
  } catch {
    return false;
  }
}

export function getBrowserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidTimeZone(tz)) return tz;
  } catch {
    // ignore Intl errors in restricted runtimes
  }
  return 'UTC';
}

export function resolveEffectiveTimeZone(pref: string | null | undefined): string {
  if (pref && isValidTimeZone(pref)) {
    return pref;
  }
  return getBrowserTimeZone();
}

function normalizeShortOffset(raw: string): string | null {
  const cleaned = raw.trim().replace(/^GMT/i, 'UTC');
  if (cleaned === 'UTC' || cleaned === 'UTC+0' || cleaned === 'UTC-0') {
    return 'UTC';
  }
  const match = /^UTC([+-])0?(\d{1,2})(?::(\d{2}))?$/.exec(cleaned);
  if (!match) return null;
  const sign = match[1]!;
  const hours = Number.parseInt(match[2]!, 10);
  const mins = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (hours === 0 && mins === 0) return 'UTC';
  return mins > 0 ? `UTC${sign}${hours}:${String(mins).padStart(2, '0')}` : `UTC${sign}${hours}`;
}

export function formatTimeZoneOffsetLabel(tz: string, nowMs = Date.now()): string {
  const validTz = isValidTimeZone(tz) ? tz : 'UTC';
  const date = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: validTz,
      timeZoneName: 'shortOffset',
    }).formatToParts(date);
    const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value;
    if (tzPart) {
      const normalized = normalizeShortOffset(tzPart);
      if (normalized) return normalized;
    }
  } catch {
    // fall through to numeric offset calculation
  }

  try {
    const toParts = (zone: string) => {
      const p = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(date);
      const map: Record<string, number> = {};
      for (const item of p) {
        if (item.type !== 'literal') map[item.type] = Number.parseInt(item.value, 10);
      }
      return Date.UTC(
        map.year ?? 1970,
        (map.month ?? 1) - 1,
        map.day ?? 1,
        map.hour ?? 0,
        map.minute ?? 0,
      );
    };
    const diffMinutes = Math.round((toParts(validTz) - toParts('UTC')) / 60_000);
    if (diffMinutes === 0) return 'UTC';
    const sign = diffMinutes > 0 ? '+' : '-';
    const abs = Math.abs(diffMinutes);
    const h = Math.floor(abs / 60);
    const m = abs % 60;
    return m > 0 ? `UTC${sign}${h}:${String(m).padStart(2, '0')}` : `UTC${sign}${h}`;
  } catch {
    return 'UTC';
  }
}

export function formatTimeZoneCityName(tz: string): string {
  if (tz === 'UTC' || tz === 'GMT') return tz;
  const segments = tz.split('/');
  const last = segments[segments.length - 1] ?? tz;
  return last.replace(/_/g, ' ');
}

export function formatTimeZoneShortLabel(
  pref: string | null | undefined,
  locale: Locale,
  nowMs = Date.now(),
): string {
  const effective = resolveEffectiveTimeZone(pref);
  const offset = formatTimeZoneOffsetLabel(effective, nowMs);
  if (!pref || !isValidTimeZone(pref)) {
    const autoLabel = locale === 'zh-CN' ? '自动' : 'Auto';
    return `${autoLabel} · ${offset}`;
  }
  return `${formatTimeZoneCityName(effective)} · ${offset}`;
}

export function getAllSupportedTimeZones(): string[] {
  const intlWithSupported = Intl as typeof Intl & {
    supportedValuesOf?: (key: string) => string[];
  };
  let zones: string[] = [];
  if (typeof intlWithSupported.supportedValuesOf === 'function') {
    try {
      zones = intlWithSupported.supportedValuesOf('timeZone');
    } catch {
      zones = [];
    }
  }
  if (zones.length === 0) {
    return [...COMMON_TIMEZONES];
  }
  const seen = new Set(zones);
  const merged = [...zones];
  for (const common of COMMON_TIMEZONES) {
    if (!seen.has(common) && isValidTimeZone(common)) {
      seen.add(common);
      merged.push(common);
    }
  }
  return merged;
}

export interface TimeZoneDateParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
}

export function extractTimeZoneDateParts(
  iso: string,
  timeZone?: string | null,
): TimeZoneDateParts | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const tz = resolveEffectiveTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = p.value;
    }
  }
  if (!map.year || !map.month || !map.day || !map.hour || !map.minute) return null;
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour,
    minute: map.minute,
  };
}

export function formatInTimeZone(
  iso: string,
  timeZone: string | null | undefined,
  locale: Locale,
  options?: Intl.DateTimeFormatOptions,
): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const tz = resolveEffectiveTimeZone(timeZone);
  const intlLocale = locale === 'zh-CN' ? 'zh-CN' : 'en-US';
  return new Intl.DateTimeFormat(intlLocale, {
    timeZone: tz,
    ...options,
  }).format(new Date(ms));
}

export function formatMonthDayTimeInTimeZone(iso: string, timeZone?: string | null): string {
  const parts = extractTimeZoneDateParts(iso, timeZone);
  if (!parts) return iso;
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

export function formatDateInTimeZone(
  iso: string,
  timeZone: string | null | undefined,
  locale: Locale,
): string {
  return formatInTimeZone(iso, timeZone, locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}
