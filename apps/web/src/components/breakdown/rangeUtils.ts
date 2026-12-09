import type { Locale } from '@/i18n';
import type { BreakdownRange } from '@/types';

export const BREAKDOWN_RANGE_OPTIONS: ReadonlyArray<{
  value: BreakdownRange;
  label: string;
}> = [
  { value: '5h', label: '5h' },
  { value: 'today', label: '今天' },
  { value: '7d', label: '7天' },
  { value: '30d', label: '30天' },
];

export const BREAKDOWN_RANGE_TITLES: Record<BreakdownRange, string> = {
  '5h': '近 5 小时',
  today: '今日',
  '7d': '近 7 天',
  '30d': '近 30 天',
};

export const BREAKDOWN_RANGE_KPI_PREFIX: Record<BreakdownRange, string> = {
  '5h': '5 小时',
  today: '今日',
  '7d': '7 天',
  '30d': '30 天',
};

interface DateParts {
  month: string;
  day: string;
  hour: string;
  minute: string;
}

function buildDateFormatter(tz: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

function extractDateParts(iso: string, timeZone?: string | null): DateParts | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const trimmedTz = timeZone?.trim();

  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = buildDateFormatter(trimmedTz || 'UTC').formatToParts(d);
  } catch {
    parts = buildDateFormatter('UTC').formatToParts(d);
  }

  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = p.value;
    }
  }
  if (!map.month || !map.day || !map.hour || !map.minute) return null;
  return {
    month: map.month,
    day: map.day,
    hour: map.hour,
    minute: map.minute,
  };
}

export function formatWindowSpan(
  windowStartIso: string,
  windowEndIso: string,
  range: BreakdownRange,
  timeZone?: string | null,
  _locale: Locale = 'zh-CN',
): string {
  const start = extractDateParts(windowStartIso, timeZone);
  const end = extractDateParts(windowEndIso, timeZone);
  if (!start || !end) return '';

  const startDate = `${start.month}/${start.day}`;
  const endDate = `${end.month}/${end.day}`;

  if (range === '5h' || range === 'today') {
    const startTime = `${start.hour}:${start.minute}`;
    const endTime = `${end.hour}:${end.minute}`;
    if (startDate === endDate) {
      return `${startDate} ${startTime} – ${endTime}`;
    }
    return `${startDate} ${startTime} – ${endDate} ${endTime}`;
  }

  return `${startDate} – ${endDate}`;
}

export function formatEventTimestamp(
  iso: string,
  timeZone?: string | null,
  _locale: Locale = 'zh-CN',
): string {
  const p = extractDateParts(iso, timeZone);
  if (!p) return iso;
  return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
}

export function formatDailyLabel(day: string): string {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(day);
  if (match) return `${match[1]}/${match[2]}`;
  return day;
}
