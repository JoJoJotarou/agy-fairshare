import { MAX_BREAKDOWN_HISTORY_CYCLES, parseUtcMs, POOLS, toUtcIso } from './defaults.js';
import type {
  BreakdownPoolCycleMeta,
  CycleEndReason,
  PoolId,
  QuotaWindowRecord,
  WindowType,
} from './types.js';

export const CYCLE_HISTORY_7D_KEY = 'cycle_history_7d';
export const CYCLE_HISTORY_5H_KEY = 'cycle_history_5h';
export const CYCLE_DURATION_SECONDS = 7 * 86400;
export const CYCLE_DURATION_MS = CYCLE_DURATION_SECONDS * 1000;
export const CYCLE_5H_DURATION_SECONDS = 5 * 3600;
export const CYCLE_5H_DURATION_MS = CYCLE_5H_DURATION_SECONDS * 1000;
export const BREAKDOWN_CLOCK_SKEW_MS = 120_000;
export const CYCLE_TRUNCATION_TOLERANCE_SECONDS = 60;

const LEDGER_MAX_ENTRIES_PER_POOL = MAX_BREAKDOWN_HISTORY_CYCLES + 2;
const LEDGER_5H_MAX_ENTRIES_PER_POOL = 16;
const LEDGER_PRUNE_AGE_MS = 95 * 86400_000;
const LEDGER_5H_PRUNE_AGE_MS = 14 * 86400_000;
const JITTER_WINDOW_MS = 3600_000;
const JITTER_5H_WINDOW_MS = 60_000;
const PRE_EXPIRY_GUARD_MS = 300_000;
const PRE_EXPIRY_5H_GUARD_MS = 60_000;
const EARLY_RESET_TOLERANCE_MS = 60_000;

export type Recorded7dCycleEndReason = 'active' | 'expired' | 'early_reset' | 'manual_reset';

export interface Recorded7dCycle {
  start_at: string;
  scheduled_end_at: string;
  ended_at: string | null;
  end_reason: Recorded7dCycleEndReason;
  accounting_start_at?: string | null;
  cal_cycle_start_at?: string | null;
  trust_start_at?: string | null;
  p_trust_pct?: number | null;
  first_observed_at?: string | null;
  first_remaining_pct?: number | null;
  last_observed_at?: string | null;
  last_remaining_pct?: number | null;
  manual_reset_at_ms?: number | null;
  cal_finalized?: boolean;
}

export type Recorded5hCycle = Recorded7dCycle;

/**
 * Chronological (oldest-first, newest-last) per-pool 7D cycle ledger persisted in config_kv.
 */
export interface Pool7dCycleLedger {
  version: 1;
  rev?: number;
  pools: Record<PoolId, Recorded7dCycle[]>;
}

/**
 * Lightweight chronological per-pool 5H cycle ledger persisted in config_kv (`cycle_history_5h`)
 * for calibration v3 closed-cycle finalization after 24h grace.
 */
export interface Pool5hCycleLedger {
  version: 1;
  rev?: number;
  pools: Record<PoolId, Recorded5hCycle[]>;
}

export interface ClosingCycleAnchorMeta {
  prevAccountingStartAt?: string | null;
  prevCalCycleStartAt?: string | null;
  prevTrustStartAt?: string | null;
  prevPTrustPct?: number | null;
  prevFirstObservedAt?: string | null;
  prevFirstRemainingPct?: number | null;
  prevLastObservedAt?: string | null;
  prevLastRemainingPct?: number | null;
  prevManualResetAtMs?: number | null;
}

export interface Reconcile7dCycleEvent extends ClosingCycleAnchorMeta {
  prevResetAt: string | null;
  prevRemainingPct: number | null;
  nextResetAt: string | null;
  nextRemainingPct: number | null;
  observedAtIso: string;
  nowMs: number;
  manualReset?: boolean;
}

export type CycleBoundaryDecision = 'same_cycle' | 'minor_jitter' | 'new_cycle';

export interface CycleBoundaryInput {
  windowType: WindowType;
  prevResetAt: string | null;
  nextResetAt: string | null;
  prevRemainingPct?: number | null;
  nextRemainingPct?: number | null;
  observedAtMs?: number;
  manualReset?: boolean;
}

/**
 * Shared cycle-boundary decision helper used by both Calibration v3 (`calibration.ts`)
 * and the 7d/5h cycle ledgers (`cycleHistory.ts`) so minor Google reset_at jitter
 * only updates the cycle end time and never splits calibration state while the ledger
 * treats it as the same cycle.
 */
export function classifyCycleBoundary(input: CycleBoundaryInput): CycleBoundaryDecision {
  const {
    windowType,
    prevResetAt,
    nextResetAt,
    prevRemainingPct = null,
    nextRemainingPct = null,
    observedAtMs,
    manualReset = false,
  } = input;

  if (prevResetAt === null && nextResetAt === null) {
    return 'same_cycle';
  }
  if (prevResetAt === null) {
    return 'new_cycle';
  }

  const prevResetMs = parseUtcMs(prevResetAt);
  if (!Number.isFinite(prevResetMs)) {
    return nextResetAt !== null ? 'new_cycle' : 'same_cycle';
  }

  const preExpiryGuardMs = windowType === '7d' ? PRE_EXPIRY_GUARD_MS : PRE_EXPIRY_5H_GUARD_MS;

  if (nextResetAt === null) {
    if (manualReset) return 'new_cycle';
    if (observedAtMs === undefined || !Number.isFinite(observedAtMs)) {
      return 'new_cycle';
    }
    return observedAtMs >= prevResetMs - preExpiryGuardMs ? 'new_cycle' : 'same_cycle';
  }

  const nextResetMs = parseUtcMs(nextResetAt);
  if (!Number.isFinite(nextResetMs)) {
    return 'same_cycle';
  }

  const deltaMs = nextResetMs - prevResetMs;
  if (deltaMs === 0) {
    return manualReset ? 'new_cycle' : 'same_cycle';
  }
  if (manualReset) {
    return 'new_cycle';
  }

  if (windowType === '5h') {
    return Math.abs(deltaMs) <= JITTER_5H_WINDOW_MS ? 'minor_jitter' : 'new_cycle';
  }

  // 7d: Google reset_at can jitter by minutes (up to JITTER_WINDOW_MS = 1h) mid-cycle
  // without a genuine rollover (not near expiry, and remaining_pct did not jump > +5pp).
  const noRemainingJump =
    prevRemainingPct === null ||
    nextRemainingPct === null ||
    nextRemainingPct <= prevRemainingPct + 5;
  const isMinor7dJitter =
    Math.abs(deltaMs) <= JITTER_WINDOW_MS &&
    (observedAtMs === undefined ||
      !Number.isFinite(observedAtMs) ||
      observedAtMs < prevResetMs - PRE_EXPIRY_GUARD_MS) &&
    noRemainingJump;
  if (isMinor7dJitter) {
    return 'minor_jitter';
  }
  if (Math.abs(deltaMs) <= EARLY_RESET_TOLERANCE_MS && noRemainingJump) {
    return 'minor_jitter';
  }

  return 'new_cycle';
}

export function getCycleEntryStartKey(entry: Recorded7dCycle): string {
  return entry.cal_cycle_start_at ?? entry.accounting_start_at ?? entry.start_at;
}

/**
 * Locate the immediately previous cycle entry in a chronological (oldest-first) ledger
 * for `currentCycleStartIso`, without skipping an unfinalized cycle.
 */
export function findImmediatePrevLedgerEntry<T extends Recorded7dCycle>(
  entries: readonly T[],
  currentCycleStartIso: string,
): T | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (
      entry.cal_cycle_start_at === currentCycleStartIso ||
      entry.accounting_start_at === currentCycleStartIso ||
      entry.start_at === currentCycleStartIso
    ) {
      continue;
    }
    if (
      entry.ended_at === null &&
      entry.start_at <= currentCycleStartIso &&
      currentCycleStartIso < entry.scheduled_end_at
    ) {
      continue;
    }
    if (getCycleEntryStartKey(entry) < currentCycleStartIso) {
      return entry;
    }
  }
  return null;
}

export function emptyPool7dCycleLedger(): Pool7dCycleLedger {
  return {
    version: 1,
    rev: 0,
    pools: {
      gemini: [],
      '3p': [],
    },
  };
}

export function emptyPool5hCycleLedger(): Pool5hCycleLedger {
  return {
    version: 1,
    rev: 0,
    pools: {
      gemini: [],
      '3p': [],
    },
  };
}

function isRecordedEndReason(val: unknown): val is Recorded7dCycleEndReason {
  return val === 'active' || val === 'expired' || val === 'early_reset' || val === 'manual_reset';
}

function sanitizeOptionalUtcIso(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const ms = parseUtcMs(raw);
  return Number.isFinite(ms) ? toUtcIso(ms) : undefined;
}

function sanitizeRecordedEntries<T extends Recorded7dCycle>(
  raw: unknown,
  maxEntries = LEDGER_MAX_ENTRIES_PER_POOL,
): T[] {
  if (!Array.isArray(raw)) return [];
  const valid: T[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<Recorded7dCycle>;
    if (typeof rec.start_at !== 'string' || typeof rec.scheduled_end_at !== 'string') continue;
    const startMs = parseUtcMs(rec.start_at);
    const schedMs = parseUtcMs(rec.scheduled_end_at);
    if (!Number.isFinite(startMs) || !Number.isFinite(schedMs) || schedMs <= startMs) continue;
    if (!isRecordedEndReason(rec.end_reason)) continue;
    let endedAt: string | null = null;
    if (rec.ended_at !== null && rec.ended_at !== undefined) {
      if (typeof rec.ended_at !== 'string') continue;
      const endMs = parseUtcMs(rec.ended_at);
      if (!Number.isFinite(endMs) || endMs <= startMs) continue;
      endedAt = toUtcIso(endMs);
    }
    if (endedAt === null && rec.end_reason !== 'active') continue;
    if (endedAt !== null && rec.end_reason === 'active') continue;

    const entry: Recorded7dCycle = {
      start_at: toUtcIso(startMs),
      scheduled_end_at: toUtcIso(schedMs),
      ended_at: endedAt,
      end_reason: rec.end_reason,
    };
    const acctStart = sanitizeOptionalUtcIso(rec.accounting_start_at);
    if (acctStart !== undefined) entry.accounting_start_at = acctStart;
    const calCycleStart = sanitizeOptionalUtcIso(rec.cal_cycle_start_at);
    if (calCycleStart !== undefined) entry.cal_cycle_start_at = calCycleStart;
    const trustStart = sanitizeOptionalUtcIso(rec.trust_start_at);
    if (
      trustStart !== undefined &&
      typeof rec.p_trust_pct === 'number' &&
      Number.isFinite(rec.p_trust_pct) &&
      rec.p_trust_pct >= 0 &&
      rec.p_trust_pct <= 100
    ) {
      entry.trust_start_at = trustStart;
      entry.p_trust_pct = rec.p_trust_pct;
    }
    const firstObs = sanitizeOptionalUtcIso(rec.first_observed_at);
    if (
      firstObs !== undefined &&
      typeof rec.first_remaining_pct === 'number' &&
      Number.isFinite(rec.first_remaining_pct) &&
      rec.first_remaining_pct >= 0 &&
      rec.first_remaining_pct <= 100
    ) {
      entry.first_observed_at = firstObs;
      entry.first_remaining_pct = rec.first_remaining_pct;
    }
    const lastObs = sanitizeOptionalUtcIso(rec.last_observed_at);
    if (lastObs !== undefined) entry.last_observed_at = lastObs;
    if (
      typeof rec.last_remaining_pct === 'number' &&
      Number.isFinite(rec.last_remaining_pct) &&
      rec.last_remaining_pct >= 0 &&
      rec.last_remaining_pct <= 100
    ) {
      entry.last_remaining_pct = rec.last_remaining_pct;
    }
    if (
      typeof rec.manual_reset_at_ms === 'number' &&
      Number.isFinite(rec.manual_reset_at_ms) &&
      rec.manual_reset_at_ms >= 0
    ) {
      entry.manual_reset_at_ms = rec.manual_reset_at_ms;
    }
    if (typeof rec.cal_finalized === 'boolean') {
      entry.cal_finalized = rec.cal_finalized;
    }
    valid.push(entry as T);
  }
  valid.sort((a, b) => a.start_at.localeCompare(b.start_at));
  return valid.slice(-maxEntries);
}

function stampClosingMeta(entry: Recorded7dCycle, meta?: ClosingCycleAnchorMeta): void {
  if (!meta) return;
  if (meta.prevAccountingStartAt) {
    entry.accounting_start_at = meta.prevAccountingStartAt;
  }
  if (meta.prevCalCycleStartAt) {
    entry.cal_cycle_start_at = meta.prevCalCycleStartAt;
  }
  if (
    meta.prevTrustStartAt &&
    typeof meta.prevPTrustPct === 'number' &&
    Number.isFinite(meta.prevPTrustPct) &&
    meta.prevPTrustPct >= 0 &&
    meta.prevPTrustPct <= 100
  ) {
    entry.trust_start_at = meta.prevTrustStartAt;
    entry.p_trust_pct = meta.prevPTrustPct;
  }
  if (
    meta.prevFirstObservedAt &&
    typeof meta.prevFirstRemainingPct === 'number' &&
    Number.isFinite(meta.prevFirstRemainingPct) &&
    meta.prevFirstRemainingPct >= 0 &&
    meta.prevFirstRemainingPct <= 100
  ) {
    entry.first_observed_at = meta.prevFirstObservedAt;
    entry.first_remaining_pct = meta.prevFirstRemainingPct;
  }
  if (
    meta.prevLastObservedAt &&
    typeof meta.prevLastRemainingPct === 'number' &&
    Number.isFinite(meta.prevLastRemainingPct) &&
    meta.prevLastRemainingPct >= 0 &&
    meta.prevLastRemainingPct <= 100
  ) {
    entry.last_observed_at = meta.prevLastObservedAt;
    entry.last_remaining_pct = meta.prevLastRemainingPct;
  }
  if (
    typeof meta.prevManualResetAtMs === 'number' &&
    Number.isFinite(meta.prevManualResetAtMs) &&
    meta.prevManualResetAtMs >= 0
  ) {
    entry.manual_reset_at_ms = meta.prevManualResetAtMs;
  }
  if (entry.cal_finalized !== true) {
    entry.cal_finalized = false;
  }
}

export function parsePool7dCycleLedger(rawJson: string | null | undefined): Pool7dCycleLedger {
  if (!rawJson) return emptyPool7dCycleLedger();
  try {
    const parsed = JSON.parse(rawJson) as Partial<Pool7dCycleLedger> | null;
    if (!parsed || typeof parsed !== 'object') return emptyPool7dCycleLedger();
    const parsedRev = Number(parsed.rev ?? 0);
    const rev = Number.isFinite(parsedRev) ? Math.trunc(parsedRev) : 0;
    const rawPools = parsed.pools as Partial<Record<PoolId, unknown>> | undefined;
    return {
      version: 1,
      rev,
      pools: {
        gemini: sanitizeRecordedEntries<Recorded7dCycle>(rawPools?.gemini),
        '3p': sanitizeRecordedEntries<Recorded7dCycle>(rawPools?.['3p']),
      },
    };
  } catch {
    return emptyPool7dCycleLedger();
  }
}

export function parsePool5hCycleLedger(rawJson: string | null | undefined): Pool5hCycleLedger {
  if (!rawJson) return emptyPool5hCycleLedger();
  try {
    const parsed = JSON.parse(rawJson) as Partial<Pool5hCycleLedger> | null;
    if (!parsed || typeof parsed !== 'object') return emptyPool5hCycleLedger();
    const parsedRev = Number(parsed.rev ?? 0);
    const rev = Number.isFinite(parsedRev) ? Math.trunc(parsedRev) : 0;
    const rawPools = parsed.pools as Partial<Record<PoolId, unknown>> | undefined;
    return {
      version: 1,
      rev,
      pools: {
        gemini: sanitizeRecordedEntries<Recorded5hCycle>(
          rawPools?.gemini,
          LEDGER_5H_MAX_ENTRIES_PER_POOL,
        ),
        '3p': sanitizeRecordedEntries<Recorded5hCycle>(
          rawPools?.['3p'],
          LEDGER_5H_MAX_ENTRIES_PER_POOL,
        ),
      },
    };
  } catch {
    return emptyPool5hCycleLedger();
  }
}

export function prunePool7dCycleEntries(
  entries: Recorded7dCycle[],
  nowMs: number,
): Recorded7dCycle[] {
  const cutoffIso = toUtcIso(nowMs - LEDGER_PRUNE_AGE_MS);
  const kept = entries.filter((e) => e.ended_at === null || e.ended_at > cutoffIso);
  return kept.slice(-LEDGER_MAX_ENTRIES_PER_POOL);
}

export function prunePool5hCycleEntries(
  entries: Recorded5hCycle[],
  nowMs: number,
): Recorded5hCycle[] {
  const cutoffIso = toUtcIso(nowMs - LEDGER_5H_PRUNE_AGE_MS);
  const kept = entries.filter((e) => e.ended_at === null || e.ended_at > cutoffIso);
  return kept.slice(-LEDGER_5H_MAX_ENTRIES_PER_POOL);
}

export function reconcilePool7dCycleLedger(
  existing: Recorded7dCycle[],
  event: Reconcile7dCycleEvent,
): { next: Recorded7dCycle[]; changed: boolean } {
  const next = existing.map((e) => ({ ...e }));
  const obsMs = parseUtcMs(event.observedAtIso);
  let changed = false;

  if (next.length === 0) {
    if (event.prevResetAt) {
      const prevEndMs = parseUtcMs(event.prevResetAt);
      if (Number.isFinite(prevEndMs)) {
        next.push({
          start_at: toUtcIso(prevEndMs - CYCLE_DURATION_MS),
          scheduled_end_at: toUtcIso(prevEndMs),
          ended_at: null,
          end_reason: 'active',
        });
        changed = true;
      }
    } else if (event.nextResetAt) {
      const nextEndMs = parseUtcMs(event.nextResetAt);
      if (Number.isFinite(nextEndMs)) {
        next.push({
          start_at: toUtcIso(nextEndMs - CYCLE_DURATION_MS),
          scheduled_end_at: toUtcIso(nextEndMs),
          ended_at: null,
          end_reason: 'active',
        });
        return { next: prunePool7dCycleEntries(next, event.nowMs), changed: true };
      }
    }
    if (next.length === 0) {
      return { next: [], changed: false };
    }
  }

  const tail = next[next.length - 1]!;
  if (tail.ended_at !== null) {
    if (event.nextResetAt === null) {
      return { next: prunePool7dCycleEntries(next, event.nowMs), changed };
    }
    const nextResetMs = parseUtcMs(event.nextResetAt);
    const lastEndedMs = parseUtcMs(tail.ended_at);
    if (!Number.isFinite(nextResetMs) || nextResetMs <= lastEndedMs) {
      return { next: prunePool7dCycleEntries(next, event.nowMs), changed };
    }
    const startMs = Math.max(lastEndedMs, nextResetMs - CYCLE_DURATION_MS);
    next.push({
      start_at: toUtcIso(startMs),
      scheduled_end_at: toUtcIso(nextResetMs),
      ended_at: null,
      end_reason: 'active',
    });
    return { next: prunePool7dCycleEntries(next, event.nowMs), changed: true };
  }

  const active = tail;
  const activeStartMs = parseUtcMs(active.start_at);
  const prevScheduledEndMs = parseUtcMs(active.scheduled_end_at);

  const boundary = classifyCycleBoundary({
    windowType: '7d',
    prevResetAt: active.scheduled_end_at,
    nextResetAt: event.nextResetAt,
    prevRemainingPct: event.prevRemainingPct,
    nextRemainingPct: event.nextRemainingPct,
    observedAtMs: obsMs,
    manualReset: event.manualReset,
  });

  if (event.nextResetAt === null) {
    if (boundary === 'new_cycle') {
      const boundedEndMs = Number.isFinite(obsMs)
        ? Math.min(prevScheduledEndMs, Math.max(activeStartMs + 1000, obsMs))
        : prevScheduledEndMs;
      active.ended_at = toUtcIso(boundedEndMs);
      active.end_reason = event.manualReset ? 'manual_reset' : 'expired';
      stampClosingMeta(active, event);
      return { next: prunePool7dCycleEntries(next, event.nowMs), changed: true };
    }
    return { next: prunePool7dCycleEntries(next, event.nowMs), changed };
  }

  const nextResetMs = parseUtcMs(event.nextResetAt);
  if (!Number.isFinite(nextResetMs)) {
    return { next: prunePool7dCycleEntries(next, event.nowMs), changed };
  }

  const deltaMs = nextResetMs - prevScheduledEndMs;
  if (boundary === 'same_cycle') {
    return { next: prunePool7dCycleEntries(next, event.nowMs), changed };
  }

  if (boundary === 'minor_jitter') {
    // Minor reset_at jitter only updates the cycle end time; keep start_at stable.
    active.scheduled_end_at = toUtcIso(nextResetMs);
    return { next: prunePool7dCycleEntries(next, event.nowMs), changed: true };
  }

  if (event.manualReset && deltaMs === 0) {
    if (Number.isFinite(obsMs) && obsMs > activeStartMs && obsMs < prevScheduledEndMs) {
      const cutoffIso = toUtcIso(obsMs);
      active.ended_at = cutoffIso;
      active.end_reason = 'manual_reset';
      stampClosingMeta(active, event);
      next.push({
        start_at: cutoffIso,
        scheduled_end_at: toUtcIso(nextResetMs),
        ended_at: null,
        end_reason: 'active',
      });
      return { next: prunePool7dCycleEntries(next, event.nowMs), changed: true };
    }
    if (Number.isFinite(obsMs) && obsMs >= prevScheduledEndMs) {
      active.ended_at = active.scheduled_end_at;
      active.end_reason = 'manual_reset';
      stampClosingMeta(active, event);
      next.push({
        start_at: active.scheduled_end_at,
        scheduled_end_at: toUtcIso(nextResetMs),
        ended_at: null,
        end_reason: 'active',
      });
      return { next: prunePool7dCycleEntries(next, event.nowMs), changed: true };
    }
    return { next: prunePool7dCycleEntries(next, event.nowMs), changed };
  }

  // Genuine rollover, early reset, or manual reset with shifted reset_at
  const nextStartMs = nextResetMs - CYCLE_DURATION_MS;
  if (nextStartMs < prevScheduledEndMs - EARLY_RESET_TOLERANCE_MS) {
    const cutoffMs = Math.max(activeStartMs + 1000, nextStartMs);
    const endedAtIso = toUtcIso(cutoffMs);
    active.ended_at = endedAtIso;
    active.end_reason = event.manualReset ? 'manual_reset' : 'early_reset';
    stampClosingMeta(active, event);
    next.push({
      start_at: endedAtIso,
      scheduled_end_at: toUtcIso(nextResetMs),
      ended_at: null,
      end_reason: 'active',
    });
  } else {
    active.ended_at = active.scheduled_end_at;
    active.end_reason = event.manualReset ? 'manual_reset' : 'expired';
    stampClosingMeta(active, event);
    const openStartMs = Math.max(prevScheduledEndMs, nextStartMs);
    next.push({
      start_at: toUtcIso(openStartMs),
      scheduled_end_at: toUtcIso(nextResetMs),
      ended_at: null,
      end_reason: 'active',
    });
  }

  return { next: prunePool7dCycleEntries(next, event.nowMs), changed: true };
}

export function reconcileManualReset7dCycleLedger(
  existing: Recorded7dCycle[],
  currentResetAt: string | null,
  nowIso: string,
  nowMs: number,
  closingMeta?: ClosingCycleAnchorMeta,
): { next: Recorded7dCycle[]; changed: boolean } {
  if (currentResetAt !== null) {
    const resetMs = parseUtcMs(currentResetAt);
    if (Number.isFinite(resetMs) && resetMs > nowMs) {
      const next = existing.map((e) => ({ ...e }));
      if (next.length === 0) {
        next.push({
          start_at: toUtcIso(resetMs - CYCLE_DURATION_MS),
          scheduled_end_at: toUtcIso(resetMs),
          ended_at: null,
          end_reason: 'active',
        });
      }
      const tail = next[next.length - 1]!;
      if (tail.ended_at === null) {
        const activeStartMs = parseUtcMs(tail.start_at);
        const schedEndMs = parseUtcMs(tail.scheduled_end_at);
        if (nowMs > activeStartMs && nowMs < schedEndMs) {
          tail.ended_at = nowIso;
          tail.end_reason = 'manual_reset';
          stampClosingMeta(tail, closingMeta);
          next.push({
            start_at: nowIso,
            scheduled_end_at: toUtcIso(schedEndMs),
            ended_at: null,
            end_reason: 'active',
          });
          return { next: prunePool7dCycleEntries(next, nowMs), changed: true };
        }
      }
      return { next: prunePool7dCycleEntries(next, nowMs), changed: false };
    }
  }

  return reconcilePool7dCycleLedger(existing, {
    prevResetAt: currentResetAt,
    prevRemainingPct: null,
    nextResetAt: null,
    nextRemainingPct: null,
    observedAtIso: nowIso,
    nowMs,
    manualReset: true,
    ...closingMeta,
  });
}

export function reconcilePool5hCycleLedger(
  existing: Recorded5hCycle[],
  event: Reconcile7dCycleEvent,
): { next: Recorded5hCycle[]; changed: boolean } {
  const next = existing.map((e) => ({ ...e }));
  const obsMs = parseUtcMs(event.observedAtIso);
  let changed = false;

  if (next.length === 0) {
    if (event.prevResetAt) {
      const prevEndMs = parseUtcMs(event.prevResetAt);
      if (Number.isFinite(prevEndMs)) {
        next.push({
          start_at: toUtcIso(prevEndMs - CYCLE_5H_DURATION_MS),
          scheduled_end_at: toUtcIso(prevEndMs),
          ended_at: null,
          end_reason: 'active',
        });
        changed = true;
      }
    } else if (event.nextResetAt) {
      const nextEndMs = parseUtcMs(event.nextResetAt);
      if (Number.isFinite(nextEndMs)) {
        next.push({
          start_at: toUtcIso(nextEndMs - CYCLE_5H_DURATION_MS),
          scheduled_end_at: toUtcIso(nextEndMs),
          ended_at: null,
          end_reason: 'active',
        });
        return { next: prunePool5hCycleEntries(next, event.nowMs), changed: true };
      }
    }
    if (next.length === 0) {
      return { next: [], changed: false };
    }
  }

  const tail = next[next.length - 1]!;
  if (tail.ended_at !== null) {
    if (event.nextResetAt === null) {
      return { next: prunePool5hCycleEntries(next, event.nowMs), changed };
    }
    const nextResetMs = parseUtcMs(event.nextResetAt);
    const lastEndedMs = parseUtcMs(tail.ended_at);
    if (!Number.isFinite(nextResetMs) || nextResetMs <= lastEndedMs) {
      return { next: prunePool5hCycleEntries(next, event.nowMs), changed };
    }
    const startMs = Math.max(lastEndedMs, nextResetMs - CYCLE_5H_DURATION_MS);
    next.push({
      start_at: toUtcIso(startMs),
      scheduled_end_at: toUtcIso(nextResetMs),
      ended_at: null,
      end_reason: 'active',
    });
    return { next: prunePool5hCycleEntries(next, event.nowMs), changed: true };
  }

  const active = tail;
  const activeStartMs = parseUtcMs(active.start_at);
  const prevScheduledEndMs = parseUtcMs(active.scheduled_end_at);

  const boundary = classifyCycleBoundary({
    windowType: '5h',
    prevResetAt: active.scheduled_end_at,
    nextResetAt: event.nextResetAt,
    prevRemainingPct: event.prevRemainingPct,
    nextRemainingPct: event.nextRemainingPct,
    observedAtMs: obsMs,
    manualReset: event.manualReset,
  });

  if (event.nextResetAt === null) {
    if (boundary === 'new_cycle') {
      const boundedEndMs = Number.isFinite(obsMs)
        ? Math.min(prevScheduledEndMs, Math.max(activeStartMs + 1000, obsMs))
        : prevScheduledEndMs;
      active.ended_at = toUtcIso(boundedEndMs);
      active.end_reason = event.manualReset ? 'manual_reset' : 'expired';
      stampClosingMeta(active, event);
      return { next: prunePool5hCycleEntries(next, event.nowMs), changed: true };
    }
    return { next: prunePool5hCycleEntries(next, event.nowMs), changed };
  }

  const nextResetMs = parseUtcMs(event.nextResetAt);
  if (!Number.isFinite(nextResetMs)) {
    return { next: prunePool5hCycleEntries(next, event.nowMs), changed };
  }

  const deltaMs = nextResetMs - prevScheduledEndMs;
  if (boundary === 'same_cycle') {
    return { next: prunePool5hCycleEntries(next, event.nowMs), changed };
  }

  if (boundary === 'minor_jitter') {
    const nextEndIso = toUtcIso(nextResetMs);
    if (active.scheduled_end_at !== nextEndIso) {
      active.scheduled_end_at = nextEndIso;
      return { next: prunePool5hCycleEntries(next, event.nowMs), changed: true };
    }
    return { next: prunePool5hCycleEntries(next, event.nowMs), changed };
  }

  if (event.manualReset && Math.abs(deltaMs) <= JITTER_5H_WINDOW_MS) {
    if (Number.isFinite(obsMs) && obsMs > activeStartMs && obsMs < prevScheduledEndMs) {
      const cutoffIso = toUtcIso(obsMs);
      active.ended_at = cutoffIso;
      active.end_reason = 'manual_reset';
      stampClosingMeta(active, event);
      next.push({
        start_at: cutoffIso,
        scheduled_end_at: toUtcIso(nextResetMs),
        ended_at: null,
        end_reason: 'active',
      });
      return { next: prunePool5hCycleEntries(next, event.nowMs), changed: true };
    }
    return { next: prunePool5hCycleEntries(next, event.nowMs), changed };
  }

  const nextStartMs = nextResetMs - CYCLE_5H_DURATION_MS;
  if (nextStartMs < prevScheduledEndMs - EARLY_RESET_TOLERANCE_MS) {
    const cutoffMs = Math.max(activeStartMs + 1000, nextStartMs);
    const endedAtIso = toUtcIso(cutoffMs);
    active.ended_at = endedAtIso;
    active.end_reason = event.manualReset ? 'manual_reset' : 'early_reset';
    stampClosingMeta(active, event);
    next.push({
      start_at: endedAtIso,
      scheduled_end_at: toUtcIso(nextResetMs),
      ended_at: null,
      end_reason: 'active',
    });
  } else {
    active.ended_at = active.scheduled_end_at;
    active.end_reason = event.manualReset ? 'manual_reset' : 'expired';
    stampClosingMeta(active, event);
    const openStartMs = Math.max(prevScheduledEndMs, nextStartMs);
    next.push({
      start_at: toUtcIso(openStartMs),
      scheduled_end_at: toUtcIso(nextResetMs),
      ended_at: null,
      end_reason: 'active',
    });
  }

  return { next: prunePool5hCycleEntries(next, event.nowMs), changed: true };
}

export function reconcileManualReset5hCycleLedger(
  existing: Recorded5hCycle[],
  currentResetAt: string | null,
  nowIso: string,
  nowMs: number,
  closingMeta?: ClosingCycleAnchorMeta,
): { next: Recorded5hCycle[]; changed: boolean } {
  if (currentResetAt !== null) {
    const resetMs = parseUtcMs(currentResetAt);
    if (Number.isFinite(resetMs) && resetMs > nowMs) {
      const next = existing.map((e) => ({ ...e }));
      if (next.length === 0) {
        next.push({
          start_at: toUtcIso(resetMs - CYCLE_5H_DURATION_MS),
          scheduled_end_at: toUtcIso(resetMs),
          ended_at: null,
          end_reason: 'active',
        });
      }
      const tail = next[next.length - 1]!;
      if (tail.ended_at === null) {
        const activeStartMs = parseUtcMs(tail.start_at);
        const schedEndMs = parseUtcMs(tail.scheduled_end_at);
        if (nowMs > activeStartMs && nowMs < schedEndMs) {
          tail.ended_at = nowIso;
          tail.end_reason = 'manual_reset';
          stampClosingMeta(tail, closingMeta);
          next.push({
            start_at: nowIso,
            scheduled_end_at: toUtcIso(schedEndMs),
            ended_at: null,
            end_reason: 'active',
          });
          return { next: prunePool5hCycleEntries(next, nowMs), changed: true };
        }
      }
      return { next: prunePool5hCycleEntries(next, nowMs), changed: false };
    }
  }

  return reconcilePool5hCycleLedger(existing, {
    prevResetAt: currentResetAt,
    prevRemainingPct: null,
    nextResetAt: null,
    nextRemainingPct: null,
    observedAtIso: nowIso,
    nowMs,
    manualReset: true,
    ...closingMeta,
  });
}

export interface ResolvedPoolCycleSlot {
  poolId: PoolId;
  cycleIndex: number; // 0, -1, -2, ...
  hasAnchor: boolean;
  cycleStartMs: number;
  cycleEndMs: number;
  scheduledEndMs: number;
  effectiveStartMs: number;
  elapsedMs: number;
  durationMs: number;
  queryStartIso: string;
  queryEndIso: string;
  endInclusive: boolean;
  meta: Omit<BreakdownPoolCycleMeta, 'min_cycle'>;
}

export interface Pool7dCycleTimeline {
  poolId: PoolId;
  minCycle: number;
  hasAnchor: boolean;
  nextBoundaryMs: number | null;
  cyclesNewestFirst: ResolvedPoolCycleSlot[];
}

interface InternalCycleCandidate {
  startMs: number;
  endMs: number;
  scheduledEndMs: number;
  endReason: CycleEndReason;
  hasAnchor: boolean;
}

export function buildPool7dCycleTimeline(opts: {
  poolId: PoolId;
  ledgerEntries: Recorded7dCycle[];
  w7: QuotaWindowRecord | undefined;
  confirmedEarliestUsageMs: number | null;
  syntheticFloorMs?: number | null;
  retentionDays: number;
  nowMs: number;
}): Pool7dCycleTimeline {
  const {
    poolId,
    ledgerEntries,
    w7,
    confirmedEarliestUsageMs,
    syntheticFloorMs,
    retentionDays,
    nowMs,
  } = opts;
  const safeRetention = Number.isFinite(retentionDays)
    ? Math.max(7, Math.floor(retentionDays))
    : 30;
  const retentionCutoffMs = nowMs - safeRetention * 86_400_000;

  let working = ledgerEntries.map((e) => ({ ...e }));

  // Sync in-memory if quota_windows.reset_at was updated directly (e.g. legacy rows or SQL test fixtures)
  const w7ResetAt = w7?.reset_at ? toUtcIso(parseUtcMs(w7.reset_at)) : null;
  if (working.length > 0) {
    const tail = working[working.length - 1]!;
    const ledgerActiveReset = tail.ended_at === null ? tail.scheduled_end_at : null;
    if (w7ResetAt !== ledgerActiveReset) {
      if (w7ResetAt !== null) {
        working = reconcilePool7dCycleLedger(working, {
          prevResetAt: ledgerActiveReset,
          prevRemainingPct: null,
          nextResetAt: w7ResetAt,
          nextRemainingPct: w7?.remaining_pct ?? null,
          observedAtIso: w7?.observed_at ?? toUtcIso(nowMs),
          nowMs,
        }).next;
      }
    }
  } else if (w7ResetAt !== null) {
    const resetMs = parseUtcMs(w7ResetAt);
    if (Number.isFinite(resetMs)) {
      working.push({
        start_at: toUtcIso(resetMs - CYCLE_DURATION_MS),
        scheduled_end_at: w7ResetAt,
        ended_at: null,
        end_reason: 'active',
      });
    }
  }

  // Convert working entries into chronological candidates, projecting forward if active cycle already expired
  const chronological: InternalCycleCandidate[] = [];
  for (const entry of working) {
    const startMs = parseUtcMs(entry.start_at);
    const schedMs = parseUtcMs(entry.scheduled_end_at);
    if (entry.ended_at !== null) {
      chronological.push({
        startMs,
        endMs: parseUtcMs(entry.ended_at),
        scheduledEndMs: schedMs,
        endReason: entry.end_reason,
        hasAnchor: true,
      });
      continue;
    }

    if (nowMs < schedMs) {
      chronological.push({
        startMs,
        endMs: schedMs,
        scheduledEndMs: schedMs,
        endReason: 'active',
        hasAnchor: true,
      });
    } else {
      // Active cycle already passed scheduled_end without a new anchor yet: close it and project forward
      chronological.push({
        startMs,
        endMs: schedMs,
        scheduledEndMs: schedMs,
        endReason: 'expired',
        hasAnchor: true,
      });
      const steps = Math.floor((nowMs - schedMs) / CYCLE_DURATION_MS);
      for (let s = 0; s <= steps; s++) {
        const slotStartMs = schedMs + s * CYCLE_DURATION_MS;
        const slotEndMs = slotStartMs + CYCLE_DURATION_MS;
        chronological.push({
          startMs: slotStartMs,
          endMs: slotEndMs,
          scheduledEndMs: slotEndMs,
          endReason: s === steps ? 'active' : 'expired',
          hasAnchor: true,
        });
      }
    }
  }

  // Ensure current (cycle = 0) exists when pool has never been anchored or is currently idle after closing
  let currentHasAnchor = w7ResetAt !== null;
  if (chronological.length === 0) {
    const startMs = nowMs - CYCLE_DURATION_MS;
    chronological.push({
      startMs,
      endMs: nowMs,
      scheduledEndMs: nowMs,
      endReason: 'active',
      hasAnchor: false,
    });
    currentHasAnchor = false;
  } else if (chronological[chronological.length - 1]!.endReason !== 'active') {
    const lastEndedMs = chronological[chronological.length - 1]!.endMs;
    const startMs = Math.max(lastEndedMs, nowMs - CYCLE_DURATION_MS);
    const endMs = Math.max(nowMs, startMs);
    chronological.push({
      startMs,
      endMs,
      scheduledEndMs: endMs,
      endReason: 'active',
      hasAnchor: false,
    });
    currentHasAnchor = false;
  }

  const currentCand = chronological[chronological.length - 1]!;
  const nextBoundaryMs =
    currentCand.hasAnchor && currentCand.endMs > nowMs ? currentCand.endMs : null;

  // Build newest-first list: cycle 0 first, then closed cycles within retentionCutoffMs
  const selectedNewestFirst: InternalCycleCandidate[] = [currentCand];
  for (let i = chronological.length - 2; i >= 0; i--) {
    if (selectedNewestFirst.length >= MAX_BREAKDOWN_HISTORY_CYCLES + 1) break;
    const closed = chronological[i]!;
    if (closed.endMs <= retentionCutoffMs) break;
    selectedNewestFirst.push(closed);
  }

  // Only synthesize earlier 7D cycles if confirmed usage exists strictly before the earliest known cycle
  // (when a pool has no closed cycles yet, also guard against dual-pool launch-gap usage after another pool anchored)
  let earliestKnown = selectedNewestFirst[selectedNewestFirst.length - 1]!;
  const hasClosedLedgerCycles = selectedNewestFirst.length > 1;
  const synthesisThresholdMs = hasClosedLedgerCycles
    ? earliestKnown.startMs
    : Math.min(earliestKnown.startMs, syntheticFloorMs ?? earliestKnown.startMs);
  if (confirmedEarliestUsageMs !== null && confirmedEarliestUsageMs < synthesisThresholdMs) {
    const floorMs = Math.max(confirmedEarliestUsageMs, retentionCutoffMs);
    while (
      earliestKnown.startMs > floorMs &&
      selectedNewestFirst.length < MAX_BREAKDOWN_HISTORY_CYCLES + 1
    ) {
      const prevEndMs = earliestKnown.startMs;
      if (prevEndMs <= retentionCutoffMs) break;
      const prevStartMs = prevEndMs - CYCLE_DURATION_MS;
      const syntheticCand: InternalCycleCandidate = {
        startMs: prevStartMs,
        endMs: prevEndMs,
        scheduledEndMs: prevEndMs,
        endReason: 'synthetic',
        hasAnchor: false,
      };
      selectedNewestFirst.push(syntheticCand);
      earliestKnown = syntheticCand;
    }
  }

  const acctMs = w7?.accounting_started_at ? parseUtcMs(w7.accounting_started_at) : NaN;
  const cyclesNewestFirst: ResolvedPoolCycleSlot[] = selectedNewestFirst.map((cand, idx) => {
    const cycleIndex = -idx;
    const durationMs = Math.max(0, cand.endMs - cand.startMs);
    const durationSeconds = Math.round(durationMs / 1000);
    const isTruncated =
      durationSeconds < CYCLE_DURATION_SECONDS - CYCLE_TRUNCATION_TOLERANCE_SECONDS;

    if (cycleIndex === 0) {
      const effectiveStartMs = Number.isFinite(acctMs)
        ? Math.max(cand.startMs, Math.min(acctMs, cand.endMs))
        : cand.startMs;
      const elapsedMs = Math.max(
        0,
        Math.min(cand.endMs - effectiveStartMs, nowMs - effectiveStartMs),
      );
      const elapsedSeconds = Math.floor(elapsedMs / 1000);
      const effectiveStartIso = toUtcIso(effectiveStartMs);
      const skewEndMs = nowMs + BREAKDOWN_CLOCK_SKEW_MS;
      const clampAtCycleEnd = cand.hasAnchor && cand.endMs > nowMs && skewEndMs >= cand.endMs;
      const queryEndMs = clampAtCycleEnd ? cand.endMs : skewEndMs;
      const endInclusive = !clampAtCycleEnd;

      return {
        poolId,
        cycleIndex,
        hasAnchor: cand.hasAnchor,
        cycleStartMs: cand.startMs,
        cycleEndMs: cand.endMs,
        scheduledEndMs: cand.scheduledEndMs,
        effectiveStartMs,
        elapsedMs,
        durationMs,
        queryStartIso: effectiveStartIso,
        queryEndIso: toUtcIso(queryEndMs),
        endInclusive,
        meta: {
          cycle_start: toUtcIso(cand.startMs),
          cycle_end: toUtcIso(cand.endMs),
          scheduled_end: toUtcIso(cand.scheduledEndMs),
          effective_start: effectiveStartIso,
          elapsed_seconds: elapsedSeconds,
          duration_seconds: durationSeconds,
          end_reason: cand.endReason,
          is_truncated: isTruncated,
          has_anchor: cand.hasAnchor,
        },
      };
    }

    const startIso = toUtcIso(cand.startMs);
    const endIso = toUtcIso(cand.endMs);
    return {
      poolId,
      cycleIndex,
      hasAnchor: cand.hasAnchor,
      cycleStartMs: cand.startMs,
      cycleEndMs: cand.endMs,
      scheduledEndMs: cand.scheduledEndMs,
      effectiveStartMs: cand.startMs,
      elapsedMs: durationMs,
      durationMs,
      queryStartIso: startIso,
      queryEndIso: endIso,
      endInclusive: false,
      meta: {
        cycle_start: startIso,
        cycle_end: endIso,
        scheduled_end: toUtcIso(cand.scheduledEndMs),
        effective_start: startIso,
        elapsed_seconds: durationSeconds,
        duration_seconds: durationSeconds,
        end_reason: cand.endReason,
        is_truncated: isTruncated,
        has_anchor: cand.hasAnchor,
      },
    };
  });

  return {
    poolId,
    minCycle: -(cyclesNewestFirst.length - 1),
    hasAnchor: currentHasAnchor,
    nextBoundaryMs,
    cyclesNewestFirst,
  };
}

export function pickPrimaryPoolTimeline(
  timelines: Pool7dCycleTimeline[],
  cycleIndex: number,
): Pool7dCycleTimeline {
  const idx = Math.abs(cycleIndex);
  const candidates = timelines.filter((t) => idx < t.cyclesNewestFirst.length);
  const poolList = candidates.length > 0 ? candidates : timelines;

  for (const preferred of POOLS) {
    const found = poolList.find((t) => {
      if (t.poolId !== preferred) return false;
      const slot = t.cyclesNewestFirst[idx] ?? t.cyclesNewestFirst[0];
      return Boolean(slot?.hasAnchor);
    });
    if (found) return found;
  }

  let earliest = poolList[0]!;
  for (const t of poolList) {
    const slot = t.cyclesNewestFirst[idx] ?? t.cyclesNewestFirst[0]!;
    const earliestSlot = earliest.cyclesNewestFirst[idx] ?? earliest.cyclesNewestFirst[0]!;
    if (slot.cycleStartMs < earliestSlot.cycleStartMs) {
      earliest = t;
    }
  }
  return earliest;
}
