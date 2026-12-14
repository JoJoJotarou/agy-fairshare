import { MAX_BREAKDOWN_HISTORY_CYCLES } from '@agy-fairshare/shared';
import type { I18nContextValue } from '@/i18n';
import { extractTimeZoneDateParts } from '@/lib/timezone';
import type {
  BreakdownComparison,
  BreakdownMode,
  BreakdownPoolCycleMeta,
  BreakdownResponse,
  CycleDayTrendItem,
  PoolId,
  PoolSnapshot,
} from '@/types';

type TranslateFn = I18nContextValue['t'];

const DAY_SECONDS = 86_400;
const DAY_MS = 86_400_000;
const DUAL_POOL_DIVERGE_MS = 3_600_000;

export function formatCycleSpan(
  windowStartIso: string,
  windowEndIso: string,
  timeZone?: string | null,
): string {
  const start = extractTimeZoneDateParts(windowStartIso, timeZone);
  const end = extractTimeZoneDateParts(windowEndIso, timeZone);
  if (!start || !end) return '';

  const startDate = `${start.month}/${start.day}`;
  const endDate = `${end.month}/${end.day}`;
  const startTime = `${start.hour}:${start.minute}`;
  const endTime = `${end.hour}:${end.minute}`;

  if (startDate === endDate) {
    return `${startDate} ${startTime} – ${endTime}`;
  }
  return `${startDate} ${startTime} – ${endDate} ${endTime}`;
}

export function formatCycleDateRange(
  windowStartIso: string,
  windowEndIso: string,
  timeZone?: string | null,
): string {
  const start = extractTimeZoneDateParts(windowStartIso, timeZone);
  const end = extractTimeZoneDateParts(windowEndIso, timeZone);
  if (!start || !end) return '';
  const startDate = `${start.month}/${start.day}`;
  const endDate = `${end.month}/${end.day}`;
  return startDate === endDate ? startDate : `${startDate} – ${endDate}`;
}

export function formatPoolCycleShort(
  startIso: string,
  endIso: string,
  timeZone?: string | null,
): string {
  const start = extractTimeZoneDateParts(startIso, timeZone);
  const end = extractTimeZoneDateParts(endIso, timeZone);
  if (!start || !end) return '';
  return `${start.month}/${start.day} ${start.hour}:${start.minute}–${end.month}/${end.day}`;
}

export function formatCycleDurationCompact(t: TranslateFn, durationSeconds: number): string {
  const safe = Math.max(0, Math.floor(durationSeconds));
  if (safe < 3600) {
    return t('breakdown.cycle.durationMins', { mins: Math.max(1, Math.floor(safe / 60)) });
  }
  const days = Math.floor(safe / DAY_SECONDS);
  const hours = Math.floor((safe % DAY_SECONDS) / 3600);
  if (days === 0) {
    return t('breakdown.cycle.durationHours', { hours: Math.max(1, hours) });
  }
  if (hours === 0) {
    return t('breakdown.cycle.durationDays', { days });
  }
  return t('breakdown.cycle.durationDaysHours', { days, hours });
}

export function resolveEffectiveMinCycle(
  breakdown: Pick<BreakdownResponse, 'min_cycle' | 'pools' | 'mode' | 'pool_id'> | null | undefined,
  poolFilter: 'all' | PoolId,
): number {
  if (!breakdown) return -MAX_BREAKDOWN_HISTORY_CYCLES;
  if (
    (breakdown.mode ?? 'cycle') === 'calendar' ||
    poolFilter === 'all' ||
    breakdown.pool_id === poolFilter
  ) {
    return breakdown.min_cycle;
  }
  return breakdown.pools[poolFilter]?.min_cycle ?? breakdown.min_cycle;
}

export function resolveActivePoolCycleMeta(
  breakdown: Pick<BreakdownResponse, 'cycle_end' | 'pools'> | null | undefined,
  poolFilter: 'all' | PoolId,
): BreakdownPoolCycleMeta | null {
  if (!breakdown) return null;
  if (poolFilter !== 'all') {
    return breakdown.pools[poolFilter] ?? null;
  }
  const g = breakdown.pools.gemini;
  const p = breakdown.pools['3p'];
  if (g && p) {
    if (g.cycle_end === breakdown.cycle_end && g.end_reason !== 'synthetic') return g;
    if (p.cycle_end === breakdown.cycle_end && p.end_reason !== 'synthetic') return p;
    if (g.has_anchor && !p.has_anchor) return g;
    if (p.has_anchor && !g.has_anchor) return p;
    return g.duration_seconds >= p.duration_seconds ? g : p;
  }
  return g ?? p ?? null;
}

export function getDualPoolCycleDivergence(
  breakdown: Pick<BreakdownResponse, 'pools'> | null | undefined,
  poolFilter: 'all' | PoolId,
  timeZone?: string | null,
): { geminiSpan: string; threePSpan: string } | null {
  if (!breakdown || poolFilter !== 'all') return null;
  const g = breakdown.pools.gemini;
  const p = breakdown.pools['3p'];
  if (!g || !p || g.duration_seconds <= 0 || p.duration_seconds <= 0) return null;
  if (g.end_reason === 'synthetic' || p.end_reason === 'synthetic') return null;
  const gStartMs = Date.parse(g.cycle_start);
  const pStartMs = Date.parse(p.cycle_start);
  if (!Number.isFinite(gStartMs) || !Number.isFinite(pStartMs)) return null;
  if (Math.abs(gStartMs - pStartMs) <= DUAL_POOL_DIVERGE_MS) return null;
  const geminiSpan = formatPoolCycleShort(g.cycle_start, g.cycle_end, timeZone);
  const threePSpan = formatPoolCycleShort(p.cycle_start, p.cycle_end, timeZone);
  if (!geminiSpan || !threePSpan) return null;
  return { geminiSpan, threePSpan };
}

export function getDualPoolOfficialDivergence(
  dashboardPools: Record<PoolId, PoolSnapshot> | null | undefined,
  timeZone?: string | null,
): { geminiSpan: string; threePSpan: string } | null {
  if (!dashboardPools) return null;
  const g = dashboardPools.gemini?.w7d;
  const p = dashboardPools['3p']?.w7d;
  if (!g || !p || g.idle || p.idle || !g.reset_at || !p.reset_at) return null;
  const gEndMs = Date.parse(g.reset_at);
  const pEndMs = Date.parse(p.reset_at);
  if (!Number.isFinite(gEndMs) || !Number.isFinite(pEndMs)) return null;
  const gStartMs = gEndMs - 7 * DAY_MS;
  const pStartMs = pEndMs - 7 * DAY_MS;
  if (Math.abs(gStartMs - pStartMs) <= DUAL_POOL_DIVERGE_MS) return null;
  const geminiSpan = formatPoolCycleShort(new Date(gStartMs).toISOString(), g.reset_at, timeZone);
  const threePSpan = formatPoolCycleShort(new Date(pStartMs).toISOString(), p.reset_at, timeZone);
  if (!geminiSpan || !threePSpan) return null;
  return { geminiSpan, threePSpan };
}

export interface CycleComparisonDeltaResult {
  delta: PctDelta;
  usedDailyRate: boolean;
  prevDailyRate: number | null;
}

export function computeCycleDeltaWithPace(opts: {
  currentVal: number;
  prevVal: number | null | undefined;
  comparison: Pick<
    BreakdownComparison,
    'mode' | 'compared_seconds' | 'prev_duration_seconds' | 'prev_truncated'
  > | null;
  cycle: number;
  currentElapsedSeconds: number;
  currentDurationSeconds: number;
  isCurrentTruncated: boolean;
}): CycleComparisonDeltaResult {
  const { comparison, prevVal } = opts;
  if (!comparison || prevVal === null || prevVal === undefined || !Number.isFinite(prevVal)) {
    return {
      delta: { kind: 'none', pct: null, direction: 'flat' },
      usedDailyRate: false,
      prevDailyRate: null,
    };
  }
  const isRateAdjusted =
    comparison.mode === 'truncated_overlap' || comparison.prev_truncated || opts.isCurrentTruncated;
  if (!isRateAdjusted) {
    return {
      delta: computePctDelta(opts.currentVal, prevVal),
      usedDailyRate: false,
      prevDailyRate: null,
    };
  }
  const currSec =
    opts.cycle === 0
      ? Math.max(60, opts.currentElapsedSeconds)
      : Math.max(60, opts.currentDurationSeconds);
  const prevSec = Math.max(60, comparison.compared_seconds || comparison.prev_duration_seconds);
  const currDailyRate = opts.currentVal / (currSec / DAY_SECONDS);
  const prevDailyRate = prevVal / (prevSec / DAY_SECONDS);
  return {
    delta: computePctDelta(currDailyRate, prevDailyRate),
    usedDailyRate: true,
    prevDailyRate,
  };
}

export function formatSlotWindow(
  slotStartIso: string,
  slotEndIso: string,
  timeZone?: string | null,
): string {
  return formatCycleSpan(slotStartIso, slotEndIso, timeZone);
}

export function formatEventTimestamp(iso: string, timeZone?: string | null): string {
  const p = extractTimeZoneDateParts(iso, timeZone);
  if (!p) return iso;
  return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
}

export function formatCycleLabel(
  t: TranslateFn,
  cycle: number,
  mode: BreakdownMode = 'cycle',
): string {
  if (mode === 'calendar') {
    if (cycle === 0) return t('breakdown.cycle.calendarCurrent');
    if (cycle === -1) return t('breakdown.cycle.calendarPrevious');
    return t('breakdown.cycle.calendarAgo', { count: Math.abs(cycle) });
  }
  if (cycle === 0) return t('breakdown.cycle.current');
  if (cycle === -1) return t('breakdown.cycle.previous');
  return t('breakdown.cycle.ago', { count: Math.abs(cycle) });
}

export interface PctDelta {
  kind: 'pct' | 'new' | 'flat' | 'none';
  pct: number | null;
  direction: 'up' | 'down' | 'flat';
}

export function computePctDelta(current: number, previous: number | null | undefined): PctDelta {
  if (previous === null || previous === undefined || !Number.isFinite(previous)) {
    return { kind: 'none', pct: null, direction: 'flat' };
  }
  if (previous <= 0) {
    if (current <= 0) return { kind: 'flat', pct: 0, direction: 'flat' };
    return { kind: 'new', pct: null, direction: 'up' };
  }
  const raw = ((current - previous) / previous) * 100;
  if (!Number.isFinite(raw) || Math.abs(raw) < 0.05) {
    return { kind: 'flat', pct: 0, direction: 'flat' };
  }
  const rounded = Math.round(raw * 10) / 10;
  return {
    kind: 'pct',
    pct: rounded,
    direction: rounded > 0 ? 'up' : rounded < 0 ? 'down' : 'flat',
  };
}

export interface PpDelta {
  kind: 'pp' | 'flat' | 'none';
  pp: number | null;
  direction: 'up' | 'down' | 'flat';
}

export function computePpDelta(
  current: number | null,
  previous: number | null | undefined,
): PpDelta {
  if (
    current === null ||
    previous === null ||
    previous === undefined ||
    !Number.isFinite(current) ||
    !Number.isFinite(previous)
  ) {
    return { kind: 'none', pp: null, direction: 'flat' };
  }
  const diff = Math.round((current - previous) * 10) / 10;
  if (Math.abs(diff) < 0.05) {
    return { kind: 'flat', pp: 0, direction: 'flat' };
  }
  return {
    kind: 'pp',
    pp: diff,
    direction: diff > 0 ? 'up' : 'down',
  };
}

export interface CycleDaySlot {
  dayIndex: number;
  slotStart: string | null;
  slotEnd: string | null;
  geminiUsd: number;
  threePUsd: number;
  totalUsd: number;
  totalTokens: number;
  prevGeminiUsd: number;
  prevThreePUsd: number;
  prevTotalUsd: number;
  prevTotalTokens: number;
  isCurrentDay: boolean;
  isFuture: boolean;
  isEndedEarly: boolean;
}

export function buildCycleDaySlots(opts: {
  daily: readonly CycleDayTrendItem[];
  prevDaily: readonly CycleDayTrendItem[];
  poolFilter: 'all' | PoolId;
  selectedMembers: readonly string[];
  cycleStartIso?: string | null;
  cycle: number;
  elapsedSeconds: number;
  isTruncated?: boolean;
  cycleDurationSeconds?: number;
}): {
  days: CycleDaySlot[];
  maxUsd: number;
} {
  const anchorMs = opts.cycleStartIso ? Date.parse(opts.cycleStartIso) : Number.NaN;
  const currentDayIndex =
    opts.cycle === 0 ? Math.min(7, Math.floor(Math.max(0, opts.elapsedSeconds) / 86_400) + 1) : 7;

  const days: CycleDaySlot[] = Array.from({ length: 7 }, (_, i) => {
    const dayIndex = i + 1;
    const slotStart = Number.isFinite(anchorMs)
      ? new Date(anchorMs + i * DAY_MS).toISOString()
      : null;
    const slotEnd = Number.isFinite(anchorMs)
      ? new Date(anchorMs + (i + 1) * DAY_MS).toISOString()
      : null;
    const isEndedEarly =
      opts.cycle < 0 &&
      Boolean(opts.isTruncated) &&
      typeof opts.cycleDurationSeconds === 'number' &&
      i * DAY_SECONDS >= opts.cycleDurationSeconds;
    return {
      dayIndex,
      slotStart,
      slotEnd,
      geminiUsd: 0,
      threePUsd: 0,
      totalUsd: 0,
      totalTokens: 0,
      prevGeminiUsd: 0,
      prevThreePUsd: 0,
      prevTotalUsd: 0,
      prevTotalTokens: 0,
      isCurrentDay: opts.cycle === 0 && dayIndex === currentDayIndex,
      isFuture: opts.cycle === 0 && dayIndex > currentDayIndex,
      isEndedEarly,
    };
  });

  const memberSet = opts.selectedMembers.length > 0 ? new Set(opts.selectedMembers) : null;

  for (const row of opts.daily) {
    if (row.day_index < 1 || row.day_index > 7) continue;
    if (opts.poolFilter !== 'all' && row.pool_id !== opts.poolFilter) continue;
    if (memberSet && !memberSet.has(row.user_id)) continue;
    const slot = days[row.day_index - 1]!;
    if (row.pool_id === 'gemini') {
      slot.geminiUsd += row.quota_usd;
    } else {
      slot.threePUsd += row.quota_usd;
    }
    slot.totalUsd += row.quota_usd;
    slot.totalTokens += row.total_tokens;
    if (opts.poolFilter !== 'all' || !slot.slotStart) {
      slot.slotStart = row.slot_start;
      slot.slotEnd = row.slot_end;
    }
  }

  for (const row of opts.prevDaily) {
    if (row.day_index < 1 || row.day_index > 7) continue;
    if (opts.poolFilter !== 'all' && row.pool_id !== opts.poolFilter) continue;
    if (memberSet && !memberSet.has(row.user_id)) continue;
    const slot = days[row.day_index - 1]!;
    if (row.pool_id === 'gemini') {
      slot.prevGeminiUsd += row.quota_usd;
    } else {
      slot.prevThreePUsd += row.quota_usd;
    }
    slot.prevTotalUsd += row.quota_usd;
    slot.prevTotalTokens += row.total_tokens;
  }

  for (const slot of days) {
    if ((slot.isFuture || slot.isEndedEarly) && (slot.totalUsd > 0 || slot.totalTokens > 0)) {
      slot.isFuture = false;
      slot.isEndedEarly = false;
    }
  }

  const maxUsd = days.reduce((m, d) => Math.max(m, d.totalUsd, d.prevTotalUsd), 0);
  return { days, maxUsd };
}
