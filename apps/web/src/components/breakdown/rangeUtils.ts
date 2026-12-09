import type { Locale, MessageKey } from '@/i18n';
import type { BreakdownRange } from '@/types';

export const BREAKDOWN_RANGE_OPTIONS: ReadonlyArray<{
  value: BreakdownRange;
  labelKey: MessageKey;
}> = [
  { value: '5h', labelKey: 'breakdown.rangeLabel.5h' },
  { value: 'today', labelKey: 'breakdown.rangeLabel.today' },
  { value: '7d', labelKey: 'breakdown.rangeLabel.7d' },
  { value: '30d', labelKey: 'breakdown.rangeLabel.30d' },
];

export const BREAKDOWN_RANGE_TITLE_KEYS: Record<BreakdownRange, MessageKey> = {
  '5h': 'breakdown.rangeTitle.5h',
  today: 'breakdown.rangeTitle.today',
  '7d': 'breakdown.rangeTitle.7d',
  '30d': 'breakdown.rangeTitle.30d',
};

export const BREAKDOWN_RANGE_KPI_KEYS: Record<BreakdownRange, MessageKey> = {
  '5h': 'breakdown.rangeKpi.5h',
  today: 'breakdown.rangeKpi.today',
  '7d': 'breakdown.rangeKpi.7d',
  '30d': 'breakdown.rangeKpi.30d',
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
