import { WINDOW_5H_TO_7D_RATIO } from '@agy-fairshare/shared';
import { randomTokenHex } from './auth.js';
import {
  aggregateDeviceAnchors,
  appendMedianSample,
  areOnlineDevicesFlushed,
  bucketCapPointAt,
  calKvKey,
  computeGapBreakdown,
  computeGroupReadyAt,
  computeRolloverFallbackRemaining,
  computeSameDeviceDeltaPct,
  derive5hCapFrom7d,
  deserializeCalV4State,
  DEVICE_SPREAD_WARN_PP,
  DROP_CONFIRM_THRESHOLD_RATIO,
  evaluateMilestoneCapDecision,
  evaluateQuietWindow,
  FULL_CYCLE_INITIAL_USED_PCT,
  FULL_CYCLE_READY_GRACE_MS,
  LEGACY_REL_SD_SENTINEL,
  MILESTONE_STEP_PCT,
  nextMilestonePct,
  QUIET_GAP_MS,
  SATURATED_REMAINING_PCT,
  serializeCalV4State,
  upsertDeviceAnchor,
  type CalV4State,
  type DeviceEnrollRef,
} from './calEstimator.js';
import {
  classifyCycleBoundary,
  CYCLE_HISTORY_7D_KEY,
  findImmediatePrevLedgerEntry,
  getCycleEntryStartKey,
  parsePool7dCycleLedger,
  reconcilePool7dCycleLedger,
  type ClosingCycleAnchorMeta,
  type Pool7dCycleLedger,
  type Recorded7dCycle,
} from './cycleHistory.js';
import {
  buildAnchorQuotaWindowUpdateSql,
  buildCalKvAnchorInsertSql,
  buildCalKvAnchorUpdateSql,
  buildCalKvCasUpdateSql,
  buildCapCycleDeleteUnfinalizedWithGuardSql,
  buildCapCycleStampFinalizedWithGuardSql,
  buildCapCycleUpsertWithGuardSql,
  buildCapPointUpsertWithGuardSql,
  buildCycleHistoryCasInsertSql,
  buildCycleHistoryCasUpdateSql,
  buildWindowCapUpdateSql,
  DEVICE_ACTIVE_GUARD_SQL,
  SQL_CAP_CYCLES_LATEST_BEFORE,
  SQL_CAP_CYCLES_RECENT,
  SQL_CAP_CYCLES_SINGLE,
  SQL_CAP_POINTS_FOR_CYCLE,
  SQL_CONFIG_KV_CAL4_RANGE,
  SQL_CONFIG_KV_CYCLE_HISTORY_7D,
  SQL_CRON_CYCLE_HISTORIES,
  SQL_DEVICE_HEARTBEAT_ONLY,
  SQL_DEVICE_HEARTBEAT_WITH_WATERMARK,
  SQL_GLOBAL_KV_GET,
  SQL_GLOBAL_KV_UPSERT,
  SQL_GROUP_DEVICES_COVERAGE,
  SQL_GROUP_MEMBERS_COVERAGE,
  SQL_Q8_QUOTA_WINDOW_SINGLE,
  SQL_Q9_CONFIG_KV_GET,
} from './db/queries.js';
import {
  normalizePlanTier,
  parseUtcMs,
  POOLS,
  round2,
  roundPositiveCapUsd,
  TIER_PRESETS,
  toUtcIso,
  WINDOW_DURATION_SECONDS,
  WINDOWS,
} from './defaults.js';
import { buildBumpStateVersionStatements } from './state.js';
import {
  queryCalibrationWindowUsage,
  queryCumulativePoolUsage,
  queryLatestPoolUsageTs,
} from './storage/usageStore.js';
import type {
  AdminCalibrationResponse,
  Calibration5hDetail,
  Calibration7dDetail,
  CalibrationCycleRecord,
  CalibrationPoint,
  CalibrationPriorSource,
  CalibrationQuietStatus,
  CapSource,
  PlanTier,
  PoolId,
  QuotaAnchorItem,
  QuotaWindowRecord,
  WindowType,
} from './types.js';

export const ROLLOVER_SHIFT_MS = 60_000;
export const EVAL_THROTTLE_MS = 10 * 60 * 1000;
export const CRON_CAL_FINALIZE_CURSOR_KEY = 'cron_cal_finalize_cursor';
export { SATURATED_REMAINING_PCT };

/** Cron retention horizons for formal calibration tables. */
export const CAP_POINTS_7D_RETENTION_MS = 8 * 7 * 86400 * 1000;
export const CAP_POINTS_5H_RETENTION_MS = 48 * 3600 * 1000;
export const CAP_CYCLES_7D_RETENTION_MS = 400 * 86400 * 1000;
export const CAP_CYCLES_5H_RETENTION_MS = 14 * 86400 * 1000;

export interface CapCycleDbRow {
  pool_id: PoolId;
  window_type: WindowType;
  cycle_start_at: string;
  cycle_end_at: string | null;
  trust_start_at: string | null;
  p_trust_pct: number | null;
  prior_cap_usd: number;
  prior_rel_sd: number;
  prior_source: CalibrationPriorSource;
  cap_usd: number;
  rel_sd: number;
  u_post_usd: number;
  p_post_pct: number;
  pre_trust_gap_pct: number | null;
  deviation_pct: number | null;
  finalized_at: string | null;
  updated_at: string;
}

export interface CapPointDbRow {
  point_at: string;
  cap_usd: number;
  rel_sd: number;
  p_used_pct: number;
  p_post_pct: number;
  u_post_usd: number;
  syncing_pct: number | null;
  pre_trust_gap_pct: number | null;
  alert: number;
  not_joined_count: number;
}

export interface GroupMemberCoverageRow {
  user_id: string;
  status: string;
  joined_at: string;
}

export interface GroupDeviceHealthRow {
  device_id: string;
  user_id: string;
  status: string;
  agent_version?: string;
  enrolled_at: string;
  last_seen_at: string;
  logs_flushed_until: string;
}

export interface GroupDeviceHealthSnapshot {
  activeMemberIds: Set<string>;
  members: GroupMemberCoverageRow[];
  devices: GroupDeviceHealthRow[];
}

export interface DeviceAuthGuard {
  deviceId: string;
  tokenHash: string;
  clockSkewMs?: number;
  logsFlushedUntil?: string;
}

export interface AnchorProcessResult {
  updated: boolean;
  ignoredOutOfOrder: boolean;
  rolledOver: boolean;
  accountingStartedChanged: boolean;
  resetAtChanged?: boolean;
  cycleHistoryChanged?: boolean;
  authFailed?: boolean;
  calState?: CalV4State;
  windowRecord?: QuotaWindowRecord;
  ledgerJson?: string | null;
}

/**
 * Unified 60s threshold: rollover occurs when reset_at becomes null, becomes non-null,
 * or shifts by strictly > 60s.
 */
export function detectWindowRollover(
  existingResetAt: string | null,
  incomingResetAt: string | null,
): boolean {
  if (existingResetAt === null && incomingResetAt === null) return false;
  if (existingResetAt === null || incomingResetAt === null) return true;
  return Math.abs(parseUtcMs(existingResetAt) - parseUtcMs(incomingResetAt)) > ROLLOVER_SHIFT_MS;
}

/**
 * Guard against spurious idle/unstarted anchors (`reset_at: null`, e.g. from another member's
 * device or CLI probe reporting an empty/epoch-0 3P bucket) overwriting an unexpired active
 * window (`existingResetAt > obsMs + ROLLOVER_SHIFT_MS`).
 */
export function isSpuriousIdleReset(
  existingResetAt: string | null,
  incomingResetAt: string | null,
  obsMs: number,
): boolean {
  if (existingResetAt === null || incomingResetAt !== null) return false;
  const existingResetMs = parseUtcMs(existingResetAt);
  return Number.isFinite(existingResetMs) && existingResetMs > obsMs + ROLLOVER_SHIFT_MS;
}

/**
 * Normalize anchor observed_at so a fast-clock device (positive clock_skew_ms or observed_at > serverNow)
 * can never push quota_windows.observed_at into the future and freeze accurate-clock devices out.
 */
export function normalizeAnchorObservedAt(
  observedAtIso: string,
  nowMs: number,
  clockSkewMs = 0,
): { obsMs: number; obsIso: string } {
  const rawMs = parseUtcMs(observedAtIso);
  const positiveSkew =
    Number.isFinite(clockSkewMs) && clockSkewMs > 0 ? Math.round(clockSkewMs) : 0;
  const normalizedMs = Math.min(rawMs - positiveSkew, nowMs);
  return { obsMs: normalizedMs, obsIso: toUtcIso(normalizedMs) };
}

export function toDeviceEnrollRefs(devices: readonly GroupDeviceHealthRow[]): DeviceEnrollRef[] {
  const out: DeviceEnrollRef[] = [];
  for (const d of devices) {
    const enrolledMs = parseUtcMs(d.enrolled_at);
    if (!Number.isFinite(enrolledMs)) continue;
    const lastSeenMs = parseUtcMs(d.last_seen_at);
    const flushedMs = parseUtcMs(d.logs_flushed_until);
    out.push({
      device_id: d.device_id,
      user_id: d.user_id,
      status: d.status,
      agent_version: d.agent_version,
      enrolled_at_ms: enrolledMs,
      last_seen_at_ms: Number.isFinite(lastSeenMs) ? lastSeenMs : undefined,
      logs_flushed_until_ms: Number.isFinite(flushedMs) ? flushedMs : undefined,
    });
  }
  return out;
}

export async function loadGroupDeviceHealth(
  db: D1Database,
  groupId: string,
): Promise<GroupDeviceHealthSnapshot> {
  const [membersRes, devicesRes] = await db.batch([
    db.prepare(SQL_GROUP_MEMBERS_COVERAGE).bind(groupId),
    db.prepare(SQL_GROUP_DEVICES_COVERAGE).bind(groupId),
  ]);
  const members = (membersRes?.results ?? []) as GroupMemberCoverageRow[];
  const devices = (devicesRes?.results ?? []) as GroupDeviceHealthRow[];
  const activeMemberIds = new Set(
    members.filter((m) => m.status === 'active').map((m) => m.user_id),
  );
  return { activeMemberIds, members, devices };
}

export async function resolveImmediatePrevFinalizedCap(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  cycleStartIso: string,
  ledgerEntries?: readonly Recorded7dCycle[],
): Promise<{ capUsd: number | null; cycleStartAt: string | null; d1Calls: number }> {
  let d1Calls = 0;
  let entries = ledgerEntries;
  if (entries === undefined) {
    const row = await db
      .prepare(SQL_Q9_CONFIG_KV_GET)
      .bind(groupId, CYCLE_HISTORY_7D_KEY)
      .first<{ value_json: string }>();
    d1Calls += 1;
    entries = parsePool7dCycleLedger(row?.value_json).pools[poolId];
  }

  const prevLedgerEntry = findImmediatePrevLedgerEntry(entries, cycleStartIso);
  if (prevLedgerEntry) {
    const prevStartKey = getCycleEntryStartKey(prevLedgerEntry);
    const prevRow = await db
      .prepare(SQL_CAP_CYCLES_SINGLE)
      .bind(groupId, poolId, '7d', prevStartKey)
      .first<{ cap_usd: number; cycle_start_at: string; finalized_at: string | null }>();
    d1Calls += 1;
    if (
      prevRow &&
      prevRow.finalized_at !== null &&
      Number.isFinite(prevRow.cap_usd) &&
      prevRow.cap_usd > 0
    ) {
      return { capUsd: prevRow.cap_usd, cycleStartAt: prevRow.cycle_start_at, d1Calls };
    }
  }

  // Fallback to latest finalized row strictly before cycleStartIso (handles skipped low-usage weeks)
  const latestBefore = await db
    .prepare(SQL_CAP_CYCLES_LATEST_BEFORE)
    .bind(groupId, poolId, '7d', cycleStartIso)
    .first<{ cap_usd: number; cycle_start_at: string; finalized_at: string | null }>();
  d1Calls += 1;
  if (
    latestBefore &&
    latestBefore.finalized_at !== null &&
    Number.isFinite(latestBefore.cap_usd) &&
    latestBefore.cap_usd > 0
  ) {
    return { capUsd: latestBefore.cap_usd, cycleStartAt: latestBefore.cycle_start_at, d1Calls };
  }
  return { capUsd: null, cycleStartAt: null, d1Calls };
}

export function buildClosingMetaFromCalState(
  calState: CalV4State,
  winRow: QuotaWindowRecord,
): ClosingCycleAnchorMeta {
  const firstPt = calState.median_ring[0] ?? null;
  const fallbackLast = computeRolloverFallbackRemaining(calState.median_ring);
  const lastObsIso = fallbackLast
    ? toUtcIso(fallbackLast.observedAtMs)
    : (winRow.observed_at ?? null);
  const lastRemPct = fallbackLast
    ? fallbackLast.medianRemainingPct
    : (winRow.remaining_pct ?? null);

  return {
    prevAccountingStartAt: winRow.accounting_started_at ?? null,
    prevCalCycleStartAt: calState.cycle_start_at ?? winRow.accounting_started_at ?? null,
    prevTrustStartAt: calState.trust_start_at ?? null,
    prevPTrustPct: calState.p_trust_pct ?? null,
    prevFirstObservedAt: firstPt ? toUtcIso(firstPt.observed_at_ms) : null,
    prevFirstRemainingPct: firstPt ? firstPt.remaining_pct : null,
    prevLastObservedAt: lastObsIso,
    prevLastRemainingPct: lastRemPct,
  };
}

function maxClosedCycleStartMs(entries: readonly Recorded7dCycle[]): number | null {
  let maxMs: number | null = null;
  for (const entry of entries) {
    if (entry.ended_at === null) continue;
    for (const iso of [entry.start_at, getCycleEntryStartKey(entry), entry.accounting_start_at]) {
      if (!iso) continue;
      const ms = parseUtcMs(iso);
      if (Number.isFinite(ms) && (maxMs === null || ms > maxMs)) {
        maxMs = ms;
      }
    }
  }
  return maxMs;
}

/**
 * Hot-path official quota anchor ingestion:
 * - Updates per-device anchor snapshots in `cal4:{pool}:{window}` (strictly monotonic per device).
 * - Computes cross-device median remaining_pct so a single offset device never causes ping-pong.
 * - Treats 5h idle `100% -> 100%` sliding `reset_at` as minor_jitter (zero spurious rollovers).
 * - Reconciles `cycle_history_7d` for 7d windows on rollover.
 */
export async function processAnchorForWindow(
  db: D1Database,
  groupId: string,
  item: QuotaAnchorItem,
  nowMs: number,
  deviceAuth?: DeviceAuthGuard,
): Promise<AnchorProcessResult> {
  const nowIso = toUtcIso(nowMs);
  const kvKey = calKvKey(item.pool_id, item.window_type);
  const deviceKey = deviceAuth?.deviceId ?? `source:${item.source}`;
  const { obsMs, obsIso } = normalizeAnchorObservedAt(
    item.observed_at,
    nowMs,
    deviceAuth?.clockSkewMs ?? 0,
  );

  for (let attempt = 0; attempt < 3; attempt++) {
    const readStmts: D1PreparedStatement[] = [
      db.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, item.pool_id, item.window_type),
      db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, kvKey),
    ];
    if (item.window_type === '7d') {
      readStmts.push(db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, CYCLE_HISTORY_7D_KEY));
    }
    const readResults = await db.batch(readStmts);
    const winRow = (readResults[0]?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    const kvRow =
      (readResults[1]?.results?.[0] as { value_json: string; updated_at: string } | undefined) ??
      null;
    const ledgerKvRow =
      item.window_type === '7d'
        ? ((readResults[2]?.results?.[0] as
            | { value_json: string; updated_at: string }
            | undefined) ?? null)
        : null;

    if (!winRow) {
      return {
        updated: false,
        ignoredOutOfOrder: false,
        rolledOver: false,
        accountingStartedChanged: false,
      };
    }

    if (isSpuriousIdleReset(winRow.reset_at, item.reset_at, obsMs)) {
      return {
        updated: false,
        ignoredOutOfOrder: false,
        rolledOver: false,
        accountingStartedChanged: false,
      };
    }

    const hadKvRow = kvRow !== null;
    const currentCal = deserializeCalV4State(kvRow?.value_json);
    const prevCalRev = currentCal.rev;

    const boundary = classifyCycleBoundary({
      windowType: item.window_type,
      prevResetAt: winRow.reset_at,
      nextResetAt: item.reset_at,
      prevRemainingPct: winRow.remaining_pct,
      nextRemainingPct: item.remaining_pct,
      observedAtMs: obsMs,
    });
    const rolledOver = boundary === 'new_cycle';

    // Per-device monotonicity when staying in the same cycle; global guard if no per-device entry and rolled over
    if (!rolledOver) {
      const prevDev = currentCal.device_anchors[deviceKey];
      if (prevDev && obsMs <= prevDev.observed_at_ms) {
        return {
          updated: false,
          ignoredOutOfOrder: true,
          rolledOver: false,
          accountingStartedChanged: false,
        };
      }
      if (!prevDev && Object.keys(currentCal.device_anchors).length === 0) {
        if (winRow.observed_at !== null && obsIso <= winRow.observed_at) {
          return {
            updated: false,
            ignoredOutOfOrder: true,
            rolledOver: false,
            accountingStartedChanged: false,
          };
        }
      }
    } else if (winRow.observed_at !== null && obsIso <= winRow.observed_at) {
      return {
        updated: false,
        ignoredOutOfOrder: true,
        rolledOver: false,
        accountingStartedChanged: false,
      };
    }

    const durationMs = WINDOW_DURATION_SECONDS[item.window_type] * 1000;
    const incomingDefaultStart = item.reset_at
      ? toUtcIso(parseUtcMs(item.reset_at) - durationMs)
      : null;

    let nextAccountingStartedAt = winRow.accounting_started_at;
    if (rolledOver) {
      if (incomingDefaultStart !== null) {
        let floorMs = parseUtcMs(incomingDefaultStart);
        if (winRow.reset_at && parseUtcMs(winRow.reset_at) <= obsMs) {
          floorMs = Math.max(floorMs, parseUtcMs(winRow.reset_at));
        }
        if (winRow.accounting_started_at && parseUtcMs(winRow.accounting_started_at) <= obsMs) {
          floorMs = Math.max(floorMs, parseUtcMs(winRow.accounting_started_at));
        }
        nextAccountingStartedAt = toUtcIso(floorMs);
      } else {
        let floorMs =
          winRow.reset_at && parseUtcMs(winRow.reset_at) <= obsMs
            ? parseUtcMs(winRow.reset_at)
            : obsMs;
        if (winRow.accounting_started_at) {
          floorMs = Math.max(floorMs, parseUtcMs(winRow.accounting_started_at));
        }
        nextAccountingStartedAt = toUtcIso(floorMs);
      }
    } else if (nextAccountingStartedAt === null && incomingDefaultStart !== null) {
      nextAccountingStartedAt = incomingDefaultStart;
    } else if (
      item.window_type === '5h' &&
      boundary === 'minor_jitter' &&
      item.remaining_pct >= 99.9 &&
      (winRow.remaining_pct === null || winRow.remaining_pct >= 99.9) &&
      incomingDefaultStart !== null
    ) {
      // Smoothly slide accounting_started_at alongside idle 100% 5h reset_at
      if (!nextAccountingStartedAt || incomingDefaultStart > nextAccountingStartedAt) {
        nextAccountingStartedAt = incomingDefaultStart;
      }
    }

    const incomingDevSnap = {
      remaining_pct: item.remaining_pct,
      reset_at: item.reset_at,
      observed_at_ms: obsMs,
      source: item.source,
    };

    let closingMeta: ClosingCycleAnchorMeta | undefined;
    let nextCycleStartAt = currentCal.cycle_start_at;
    let nextCycleEndAt = currentCal.cycle_end_at;
    let nextIsFullCycle = currentCal.is_full_cycle;
    let nextTrustStartAt = currentCal.trust_start_at;
    let nextPTrustPct = currentCal.p_trust_pct;
    let nextTrustByDevice = currentCal.trust_start_by_device;
    let nextDeviceAnchors = currentCal.device_anchors;
    let nextMedianRing = currentCal.median_ring;
    let nextLastStep = currentCal.last_calibrated_step;
    let nextLastSample = currentCal.last_sample;
    let nextDropAlert = currentCal.drop_alert;
    let nextLastEvalMs = currentCal.last_eval_at_ms;
    let effectiveRemainingPct = item.remaining_pct;

    if (rolledOver) {
      if (item.window_type === '7d') {
        closingMeta = buildClosingMetaFromCalState(currentCal, winRow);
      }
      nextCycleStartAt = item.reset_at ? nextAccountingStartedAt : null;
      nextCycleEndAt = item.reset_at;
      nextIsFullCycle = false;
      nextTrustStartAt = null;
      nextPTrustPct = null;
      nextTrustByDevice = {};
      nextDeviceAnchors = item.reset_at ? { [deviceKey]: incomingDevSnap } : {};
      nextMedianRing = item.reset_at
        ? [{ observed_at_ms: obsMs, remaining_pct: item.remaining_pct }]
        : [];
      nextLastStep = 0;
      nextLastSample = null;
      nextDropAlert = null;
      nextLastEvalMs = null;
      effectiveRemainingPct = item.remaining_pct;
    } else {
      if (nextCycleStartAt === null && nextAccountingStartedAt !== null && item.reset_at !== null) {
        nextCycleStartAt = nextAccountingStartedAt;
      }
      if (item.reset_at !== null) {
        nextCycleEndAt = item.reset_at;
      }
      const up = upsertDeviceAnchor(currentCal.device_anchors, deviceKey, incomingDevSnap);
      nextDeviceAnchors = up.next;
      const agg = aggregateDeviceAnchors(
        nextDeviceAnchors,
        nowMs,
        nextCycleEndAt ?? item.reset_at,
        item.window_type,
      );
      effectiveRemainingPct = agg.medianRemainingPct ?? item.remaining_pct;
      nextMedianRing = item.reset_at
        ? appendMedianSample(currentCal.median_ring, {
            observed_at_ms: obsMs,
            remaining_pct: effectiveRemainingPct,
          })
        : currentCal.median_ring;
    }

    // Reconcile 7d cycle ledger BEFORE finalizing nextAccountingStartedAt / nextCycleStartAt
    // and BEFORE running the finalized-cycle / cap_cycles guards so same-second rollovers
    // never collide with a closed cycle's start key.
    let parsedLedger7d: Pool7dCycleLedger | null = null;
    let nextLedgerJson: string | null = null;
    const hadLedgerRow = ledgerKvRow !== null;
    let prevLedgerRev = 0;

    if (item.window_type === '7d') {
      parsedLedger7d = parsePool7dCycleLedger(ledgerKvRow?.value_json);
      prevLedgerRev = parsedLedger7d.rev ?? 0;
      const prevPoolEntries = parsedLedger7d.pools[item.pool_id];
      const prevLedgerTail =
        prevPoolEntries.length > 0 ? prevPoolEntries[prevPoolEntries.length - 1]! : null;

      const reconciled = reconcilePool7dCycleLedger(prevPoolEntries, {
        prevResetAt: winRow.reset_at,
        prevRemainingPct: winRow.remaining_pct,
        nextResetAt: item.reset_at,
        nextRemainingPct: effectiveRemainingPct,
        observedAtIso: obsIso,
        nowMs,
        ...closingMeta,
      });

      const reconciledTail =
        reconciled.next.length > 0 ? reconciled.next[reconciled.next.length - 1]! : null;

      // On 7d rollover that opens an active ledger entry, align nextAccountingStartedAt &
      // nextCycleStartAt >= reconciledActive.start_at and strictly > any closed entry's start key.
      if (
        rolledOver &&
        item.reset_at !== null &&
        reconciledTail !== null &&
        reconciledTail.ended_at === null
      ) {
        let alignedMs = nextAccountingStartedAt ? parseUtcMs(nextAccountingStartedAt) : NaN;
        const activeStartMs = parseUtcMs(reconciledTail.start_at);
        if (Number.isFinite(activeStartMs)) {
          alignedMs = Number.isFinite(alignedMs)
            ? Math.max(alignedMs, activeStartMs)
            : activeStartMs;
        }
        const maxClosedMs = maxClosedCycleStartMs(reconciled.next);
        if (maxClosedMs !== null) {
          alignedMs = Number.isFinite(alignedMs)
            ? Math.max(alignedMs, maxClosedMs + 1000)
            : maxClosedMs + 1000;
        }
        if (Number.isFinite(alignedMs)) {
          const alignedIso = toUtcIso(alignedMs);
          nextAccountingStartedAt = alignedIso;
          nextCycleStartAt = alignedIso;
        }
      }

      // When staying in the same cycle and the current ledger tail is active & unfinalized
      // matching item.reset_at, the incoming anchor unambiguously belongs to the active cycle.
      const matchesActiveUnfinalizedTail =
        !rolledOver &&
        item.reset_at !== null &&
        prevLedgerTail !== null &&
        prevLedgerTail.ended_at === null &&
        prevLedgerTail.cal_finalized !== true &&
        classifyCycleBoundary({
          windowType: '7d',
          prevResetAt: prevLedgerTail.scheduled_end_at,
          nextResetAt: item.reset_at,
          observedAtMs: obsMs,
        }) !== 'new_cycle';

      if (matchesActiveUnfinalizedTail && prevLedgerTail !== null && nextCycleStartAt !== null) {
        const collidesWithClosedEntry = prevPoolEntries.some(
          (entry) =>
            entry.ended_at !== null &&
            (getCycleEntryStartKey(entry) === nextCycleStartAt ||
              entry.start_at === nextCycleStartAt),
        );
        if (collidesWithClosedEntry) {
          let healedMs = parseUtcMs(nextCycleStartAt);
          const curAcctMs = nextAccountingStartedAt ? parseUtcMs(nextAccountingStartedAt) : NaN;
          if (Number.isFinite(curAcctMs)) {
            healedMs = Number.isFinite(healedMs) ? Math.max(healedMs, curAcctMs) : curAcctMs;
          }
          const tailStartMs = parseUtcMs(prevLedgerTail.start_at);
          if (Number.isFinite(tailStartMs)) {
            healedMs = Number.isFinite(healedMs) ? Math.max(healedMs, tailStartMs) : tailStartMs;
          }
          const maxClosedMs = maxClosedCycleStartMs(prevPoolEntries);
          if (maxClosedMs !== null) {
            healedMs = Number.isFinite(healedMs)
              ? Math.max(healedMs, maxClosedMs + 1000)
              : maxClosedMs + 1000;
          }
          if (Number.isFinite(healedMs)) {
            const healedIso = toUtcIso(healedMs);
            nextCycleStartAt = healedIso;
            nextAccountingStartedAt = healedIso;
          }
        }
      }

      // Refuse late anchors belonging to an already-finalized 7d cycle
      const finalizedEntriesMatchStart =
        nextCycleStartAt !== null &&
        prevPoolEntries.some(
          (entry) =>
            entry.cal_finalized === true &&
            (!matchesActiveUnfinalizedTail || entry.ended_at === null) &&
            (getCycleEntryStartKey(entry) === nextCycleStartAt ||
              entry.start_at === nextCycleStartAt),
        );
      const ledgerTailClosedAndFinalized =
        item.reset_at !== null &&
        prevLedgerTail !== null &&
        prevLedgerTail.ended_at !== null &&
        prevLedgerTail.cal_finalized === true &&
        (!rolledOver || (reconciledTail !== null && reconciledTail.ended_at !== null)) &&
        classifyCycleBoundary({
          windowType: '7d',
          prevResetAt: prevLedgerTail.scheduled_end_at,
          nextResetAt: item.reset_at,
          observedAtMs: obsMs,
        }) !== 'new_cycle';

      if (finalizedEntriesMatchStart || ledgerTailClosedAndFinalized) {
        return {
          updated: false,
          ignoredOutOfOrder: true,
          rolledOver: false,
          accountingStartedChanged: false,
        };
      }
      if (nextCycleStartAt !== null) {
        const existingCycle = await db
          .prepare(SQL_CAP_CYCLES_SINGLE)
          .bind(groupId, item.pool_id, '7d', nextCycleStartAt)
          .first<{ finalized_at: string | null }>();
        if (existingCycle && existingCycle.finalized_at !== null) {
          return {
            updated: false,
            ignoredOutOfOrder: true,
            rolledOver: false,
            accountingStartedChanged: false,
          };
        }
      }

      if (reconciled.changed) {
        const nextLedger: Pool7dCycleLedger = {
          version: 1,
          rev: prevLedgerRev + 1,
          pools: {
            ...parsedLedger7d.pools,
            [item.pool_id]: reconciled.next,
          },
        };
        nextLedgerJson = JSON.stringify(nextLedger);
      }
    }

    const nextCalState: CalV4State = {
      ...currentCal,
      rev: prevCalRev + 1,
      cycle_start_at: nextCycleStartAt,
      cycle_end_at: nextCycleEndAt,
      is_full_cycle: nextIsFullCycle,
      trust_start_at: nextTrustStartAt,
      p_trust_pct: nextPTrustPct,
      trust_start_by_device: nextTrustByDevice,
      device_anchors: nextDeviceAnchors,
      median_ring: nextMedianRing,
      last_calibrated_step: nextLastStep,
      last_sample: nextLastSample,
      drop_alert: nextDropAlert,
      last_eval_at_ms: nextLastEvalMs,
      fin_token: null,
    };
    const calJson = serializeCalV4State(nextCalState);

    const nextObsIso =
      winRow.observed_at !== null && winRow.observed_at > obsIso ? winRow.observed_at : obsIso;

    const statements: D1PreparedStatement[] = [];
    const deviceExistsSql = deviceAuth ? DEVICE_ACTIVE_GUARD_SQL : '';
    const deviceExistsBinds = deviceAuth
      ? [groupId, deviceAuth.deviceId, deviceAuth.tokenHash]
      : [];

    const calGuardSql = hadKvRow
      ? ` AND EXISTS (
            SELECT 1 FROM config_kv
            WHERE group_id = ? AND key = ? AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
          )`
      : ` AND NOT EXISTS (
            SELECT 1 FROM config_kv
            WHERE group_id = ? AND key = ?
          )`;
    const calGuardBinds = hadKvRow ? [groupId, kvKey, prevCalRev] : [groupId, kvKey];

    const ledgerGuardSql =
      nextLedgerJson !== null
        ? hadLedgerRow
          ? ` AND EXISTS (
                SELECT 1 FROM config_kv
                WHERE group_id = ? AND key = 'cycle_history_7d' AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
              )`
          : ` AND NOT EXISTS (
                SELECT 1 FROM config_kv
                WHERE group_id = ? AND key = 'cycle_history_7d'
              )`
        : '';
    const ledgerGuardBinds =
      nextLedgerJson !== null ? (hadLedgerRow ? [groupId, prevLedgerRev] : [groupId]) : [];

    if (deviceAuth) {
      if (deviceAuth.logsFlushedUntil) {
        statements.push(
          db
            .prepare(SQL_DEVICE_HEARTBEAT_WITH_WATERMARK)
            .bind(
              nowIso,
              deviceAuth.logsFlushedUntil,
              deviceAuth.logsFlushedUntil,
              groupId,
              deviceAuth.deviceId,
              deviceAuth.tokenHash,
            ),
        );
      } else {
        statements.push(
          db
            .prepare(SQL_DEVICE_HEARTBEAT_ONLY)
            .bind(nowIso, groupId, deviceAuth.deviceId, deviceAuth.tokenHash),
        );
      }
    }

    const winUpdateIdx = statements.length;
    statements.push(
      db
        .prepare(
          buildAnchorQuotaWindowUpdateSql(`${deviceExistsSql}${calGuardSql}${ledgerGuardSql}`),
        )
        .bind(
          effectiveRemainingPct,
          item.reset_at,
          nextAccountingStartedAt,
          item.source,
          nextObsIso,
          nowIso,
          groupId,
          item.pool_id,
          item.window_type,
          winRow.observed_at,
          ...deviceExistsBinds,
          ...calGuardBinds,
          ...ledgerGuardBinds,
        ),
    );

    if (hadKvRow) {
      statements.push(
        db
          .prepare(buildCalKvAnchorUpdateSql(deviceExistsSql))
          .bind(
            calJson,
            nowIso,
            groupId,
            kvKey,
            prevCalRev,
            groupId,
            item.pool_id,
            item.window_type,
            nextObsIso,
            ...deviceExistsBinds,
          ),
      );
    } else {
      statements.push(
        db
          .prepare(buildCalKvAnchorInsertSql(deviceExistsSql))
          .bind(
            kvKey,
            calJson,
            nowIso,
            groupId,
            item.pool_id,
            item.window_type,
            nextObsIso,
            ...deviceExistsBinds,
          ),
      );
    }

    if (nextLedgerJson !== null && item.window_type === '7d') {
      if (hadLedgerRow) {
        statements.push(
          db
            .prepare(buildCycleHistoryCasUpdateSql(deviceExistsSql))
            .bind(
              nextLedgerJson,
              nowIso,
              groupId,
              prevLedgerRev,
              groupId,
              item.pool_id,
              nextObsIso,
              ...deviceExistsBinds,
            ),
        );
      } else {
        statements.push(
          db
            .prepare(buildCycleHistoryCasInsertSql(deviceExistsSql))
            .bind(nextLedgerJson, nowIso, groupId, item.pool_id, nextObsIso, ...deviceExistsBinds),
        );
      }
    }

    const batchRes = await db.batch(statements);
    if (deviceAuth && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return {
        updated: false,
        ignoredOutOfOrder: false,
        rolledOver: false,
        accountingStartedChanged: false,
        authFailed: true,
      };
    }

    if ((batchRes[winUpdateIdx]?.meta?.changes ?? 0) > 0) {
      const updatedWin: QuotaWindowRecord = {
        ...winRow,
        remaining_pct: effectiveRemainingPct,
        reset_at: item.reset_at,
        accounting_started_at: nextAccountingStartedAt,
        source: item.source,
        observed_at: nextObsIso,
      };
      return {
        updated: true,
        ignoredOutOfOrder: false,
        rolledOver,
        accountingStartedChanged: nextAccountingStartedAt !== winRow.accounting_started_at,
        resetAtChanged: winRow.reset_at !== item.reset_at,
        cycleHistoryChanged: nextLedgerJson !== null,
        calState: nextCalState,
        windowRecord: updatedWin,
        ledgerJson: nextLedgerJson ?? ledgerKvRow?.value_json ?? null,
      };
    }
  }

  return {
    updated: false,
    ignoredOutOfOrder: false,
    rolledOver: false,
    accountingStartedChanged: false,
  };
}

export interface Settle7dOptions {
  calState?: CalV4State;
  health?: GroupDeviceHealthSnapshot;
  planTier?: PlanTier;
  window7d?: QuotaWindowRecord;
  window5h?: QuotaWindowRecord;
  ledgerEntries?: readonly Recorded7dCycle[];
  force?: boolean;
}

export interface Settle7dResult {
  settled: boolean;
  capUpdated: boolean;
  trustStartChanged: boolean;
  dropAlertChanged: boolean;
  d1Calls: number;
  calState?: CalV4State;
  capUsd?: number;
}

/**
 * 7D quiet-median 15%-milestone calibration evaluator:
 * - Zero D1 writes during active usage, before 30m quiet + 2 samples, or when same milestone bracket.
 * - Direct `U / P` division at 15% / 30% / 45% / 60% / 75% / 90% milestones.
 * - >15% downward plunge holds cap and sets admin confirmation alert.
 * - Emergency physical floor rescue prevents `cap < u_total` lockout.
 * - Automatically updates linked 5H window (`cap7d * ratio`) unless 5H is manually locked.
 */
export async function settle7dCalibration(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  nowMs: number,
  opts?: Settle7dOptions,
): Promise<Settle7dResult> {
  const nowIso = toUtcIso(nowMs);
  const kvKey = calKvKey(poolId, '7d');
  let d1Calls = 0;

  let calState = opts?.calState;
  let win7 = opts?.window7d;
  let win5 = opts?.window5h;
  let planTier = opts?.planTier;

  if (!calState || !win7 || !win5 || !planTier) {
    const fetchStmts: D1PreparedStatement[] = [];
    const w7Idx = !win7 ? fetchStmts.length : -1;
    if (!win7) fetchStmts.push(db.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '7d'));
    const w5Idx = !win5 ? fetchStmts.length : -1;
    if (!win5) fetchStmts.push(db.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '5h'));
    const kvIdx = !calState ? fetchStmts.length : -1;
    if (!calState) fetchStmts.push(db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, kvKey));
    const grpIdx = !planTier ? fetchStmts.length : -1;
    if (!planTier) {
      fetchStmts.push(db.prepare(`SELECT plan_tier FROM groups WHERE group_id = ?`).bind(groupId));
    }
    const batchRes = await db.batch(fetchStmts);
    d1Calls += fetchStmts.length;
    if (w7Idx >= 0)
      win7 = (batchRes[w7Idx]?.results?.[0] as QuotaWindowRecord | undefined) ?? undefined;
    if (w5Idx >= 0)
      win5 = (batchRes[w5Idx]?.results?.[0] as QuotaWindowRecord | undefined) ?? undefined;
    if (kvIdx >= 0) {
      const kvRow = (batchRes[kvIdx]?.results?.[0] as { value_json: string } | undefined) ?? null;
      if (!kvRow) {
        return {
          settled: false,
          capUpdated: false,
          trustStartChanged: false,
          dropAlertChanged: false,
          d1Calls,
        };
      }
      calState = deserializeCalV4State(kvRow.value_json);
    }
    if (grpIdx >= 0) {
      const gRow = batchRes[grpIdx]?.results?.[0] as { plan_tier?: string } | undefined;
      planTier = normalizePlanTier(gRow?.plan_tier);
    }
  }

  if (!calState || !win7 || calState.median_ring.length === 0 || !calState.cycle_start_at) {
    return {
      settled: false,
      capUpdated: false,
      trustStartChanged: false,
      dropAlertChanged: false,
      calState,
      d1Calls,
    };
  }

  const cycleStartIso = calState.cycle_start_at;
  const cycleStartMs = parseUtcMs(cycleStartIso);
  if (!Number.isFinite(cycleStartMs)) {
    return {
      settled: false,
      capUpdated: false,
      trustStartChanged: false,
      dropAlertChanged: false,
      calState,
      d1Calls,
    };
  }
  const cycleEndIso = calState.cycle_end_at ?? win7.reset_at;
  const presetCapUsd = TIER_PRESETS[planTier ?? 'ultra_5x'][poolId]['7d'];

  if (
    !opts?.force &&
    calState.last_eval_at_ms !== null &&
    nowMs - calState.last_eval_at_ms < EVAL_THROTTLE_MS
  ) {
    return {
      settled: false,
      capUpdated: false,
      trustStartChanged: false,
      dropAlertChanged: false,
      calState,
      d1Calls,
    };
  }

  const health = opts?.health
    ? opts.health
    : await loadGroupDeviceHealth(db, groupId).then((h) => {
        d1Calls += 2;
        return h;
      });
  const deviceRefs = toDeviceEnrollRefs(health.devices);
  const ready = computeGroupReadyAt(health.members, deviceRefs);
  if (ready.group_ready_at_ms === null || ready.not_joined_count > 0) {
    return {
      settled: false,
      capUpdated: false,
      trustStartChanged: false,
      dropAlertChanged: false,
      calState,
      d1Calls,
    };
  }

  const latestUsageRes = await queryLatestPoolUsageTs(db, groupId, poolId, {
    nowMs,
    quietGapMs: QUIET_GAP_MS,
  });
  d1Calls += latestUsageRes.d1_calls;
  const lastUsageMs = latestUsageRes.last_usage_iso
    ? parseUtcMs(latestUsageRes.last_usage_iso)
    : null;

  const quiet = evaluateQuietWindow(calState.median_ring, lastUsageMs, nowMs);
  if (quiet.status !== 'ready' || quiet.medianRemainingPct === null || quiet.settledAtMs === null) {
    return {
      settled: false,
      capUpdated: false,
      trustStartChanged: false,
      dropAlertChanged: false,
      calState,
      d1Calls,
    };
  }

  if (!areOnlineDevicesFlushed(health.members, deviceRefs, lastUsageMs, nowMs)) {
    return {
      settled: false,
      capUpdated: false,
      trustStartChanged: false,
      dropAlertChanged: false,
      calState,
      d1Calls,
    };
  }

  const settledAtIso = toUtcIso(quiet.settledAtMs);
  const firstRingPt = calState.median_ring[0]!;
  const isFullCycle =
    ready.group_ready_at_ms <= cycleStartMs + FULL_CYCLE_READY_GRACE_MS ||
    (calState.trust_start_at === null &&
      firstRingPt.observed_at_ms >= ready.group_ready_at_ms &&
      100 - firstRingPt.remaining_pct <= FULL_CYCLE_INITIAL_USED_PCT);

  // Check if cycle is already finalized + resolve prior cap
  const [existingCycleRes, prevFinalRes] = await Promise.all([
    db
      .prepare(SQL_CAP_CYCLES_SINGLE)
      .bind(groupId, poolId, '7d', cycleStartIso)
      .first<CapCycleDbRow>()
      .then((r) => {
        d1Calls += 1;
        return r ?? undefined;
      }),
    resolveImmediatePrevFinalizedCap(db, groupId, poolId, cycleStartIso, opts?.ledgerEntries),
  ]);
  d1Calls += prevFinalRes.d1Calls;

  if (existingCycleRes && existingCycleRes.finalized_at !== null) {
    return {
      settled: false,
      capUpdated: false,
      trustStartChanged: false,
      dropAlertChanged: false,
      calState,
      d1Calls,
    };
  }

  const priorCapUsd = prevFinalRes.capUsd ?? presetCapUsd;
  const priorSource: CalibrationPriorSource =
    prevFinalRes.capUsd !== null ? 'prev_cycle' : 'preset';
  const manualLocked = win7.cap_source === 'admin_override';

  let trustStartAt = calState.trust_start_at;
  let pTrustPct = calState.p_trust_pct;
  let trustByDevice = calState.trust_start_by_device;
  let trustStartChanged = false;

  // Mid-week partial cycle: establish per-device quiet baseline on first quiet-settled moment
  const trustNeedsInit =
    !isFullCycle &&
    (trustStartAt === null ||
      pTrustPct === null ||
      parseUtcMs(trustStartAt) < ready.group_ready_at_ms);

  if (trustNeedsInit) {
    trustStartAt = settledAtIso;
    pTrustPct = Math.max(0, Math.min(100, 100 - quiet.medianRemainingPct));
    const agg = aggregateDeviceAnchors(calState.device_anchors, nowMs, cycleEndIso, '7d');
    const nextMap: Record<string, number> = {};
    for (const devId of agg.freshDeviceIds) {
      const snap = calState.device_anchors[devId];
      if (snap) nextMap[devId] = snap.remaining_pct;
    }
    trustByDevice = nextMap;
    trustStartChanged = true;
  }

  // Compute usage totals
  let uTotalUsd = 0;
  let uMeasuredUsd = 0;
  let pMeasuredPct = 0;
  let preTrustGapPct: number | null = 0;

  if (isFullCycle) {
    const cumRes = await queryCumulativePoolUsage(db, groupId, poolId, cycleStartIso, settledAtIso);
    d1Calls += cumRes.d1_calls;
    uTotalUsd = cumRes.quota_usd;
    uMeasuredUsd = cumRes.quota_usd;
    pMeasuredPct = Math.max(0, Math.min(100, 100 - quiet.medianRemainingPct));
    preTrustGapPct = 0;
  } else if (trustStartAt !== null && pTrustPct !== null) {
    if (trustStartChanged) {
      const cumRes = await queryCumulativePoolUsage(
        db,
        groupId,
        poolId,
        cycleStartIso,
        settledAtIso,
      );
      d1Calls += cumRes.d1_calls;
      uTotalUsd = cumRes.quota_usd;
      uMeasuredUsd = 0;
      pMeasuredPct = 0;
      preTrustGapPct = computeGapBreakdown({
        p_trust_pct: pTrustPct,
        u_pre_usd: uTotalUsd,
        dp_now_pct: 0,
        u_post_received_usd: 0,
        cap_usd: win7.cap_usd,
      }).pre_trust_gap_pct;
    } else {
      const splitRes = await queryCalibrationWindowUsage(db, groupId, poolId, {
        cycleStartIso,
        trustStartIso: trustStartAt,
        settledIso: settledAtIso,
        receivedEndIso: settledAtIso,
      });
      d1Calls += splitRes.d1_calls;
      uTotalUsd = splitRes.u_pre_usd + splitRes.u_post_settled_usd;
      uMeasuredUsd = splitRes.u_post_settled_usd;
      const deltaRes = computeSameDeviceDeltaPct(
        trustByDevice,
        calState.device_anchors,
        nowMs,
        cycleEndIso,
        pTrustPct,
        quiet.medianRemainingPct,
      );
      pMeasuredPct = deltaRes.deltaPct;
      preTrustGapPct = computeGapBreakdown({
        p_trust_pct: pTrustPct,
        u_pre_usd: splitRes.u_pre_usd,
        dp_now_pct: pMeasuredPct,
        u_post_received_usd: uMeasuredUsd,
        cap_usd: win7.cap_usd,
      }).pre_trust_gap_pct;
    }
  }

  const decision = evaluateMilestoneCapDecision({
    currentCapUsd: win7.cap_usd,
    currentCapSource: win7.cap_source,
    manualLocked,
    uTotalUsd,
    uMeasuredUsd,
    pMeasuredPct,
    quietMedianRemainingPct: quiet.medianRemainingPct,
    isFullCycle,
    lastCalibratedStep: trustStartChanged ? 0 : calState.last_calibrated_step,
    hasActiveDropAlert: calState.drop_alert !== null,
    settledAtIso,
  });

  const nextDropAlert = decision.sample !== null ? decision.dropAlert : calState.drop_alert;
  const dropAlertChanged =
    Boolean(nextDropAlert) !== Boolean(calState.drop_alert) ||
    (nextDropAlert?.measured_cap_usd ?? null) !== (calState.drop_alert?.measured_cap_usd ?? null);

  const anythingChanged =
    trustStartChanged ||
    decision.shouldUpdateCap ||
    decision.recordPoint ||
    decision.sample !== null ||
    dropAlertChanged ||
    isFullCycle !== calState.is_full_cycle;

  if (!anythingChanged) {
    return {
      settled: false,
      capUpdated: false,
      trustStartChanged: false,
      dropAlertChanged: false,
      calState,
      d1Calls,
    };
  }

  const nextLastSample = decision.sample ?? calState.last_sample;
  const prevRev = calState.rev;
  const nextCalState: CalV4State = {
    ...calState,
    rev: prevRev + 1,
    is_full_cycle: isFullCycle,
    trust_start_at: isFullCycle ? null : trustStartAt,
    p_trust_pct: isFullCycle ? null : pTrustPct,
    trust_start_by_device: isFullCycle ? {} : trustByDevice,
    last_calibrated_step: decision.nextCalibratedStep,
    last_sample: nextLastSample,
    drop_alert: nextDropAlert,
    prev_final_cap_usd: prevFinalRes.capUsd,
    last_eval_at_ms: nowMs,
    fin_token: null,
  };

  const calCasGuard = ` AND EXISTS (
    SELECT 1 FROM config_kv
    WHERE group_id = ? AND key = ?
      AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
  ) AND NOT EXISTS (
    SELECT 1 FROM cap_cycles
    WHERE group_id = ? AND pool_id = ? AND window_type = '7d' AND cycle_start_at = ?
      AND finalized_at IS NOT NULL
  )`;
  const calCasBinds = [groupId, kvKey, prevRev, groupId, poolId, cycleStartIso];

  const stmts: D1PreparedStatement[] = [];
  let win7UpdateIdx = -1;
  if (decision.shouldUpdateCap) {
    win7UpdateIdx = stmts.length;
    stmts.push(
      db
        .prepare(buildWindowCapUpdateSql(calCasGuard, false))
        .bind(
          decision.nextCapUsd,
          decision.nextCapSource,
          nowIso,
          groupId,
          poolId,
          '7d',
          ...calCasBinds,
        ),
    );
    if (win5 && win5.cap_source !== 'admin_override') {
      const derived5h = derive5hCapFrom7d(poolId, decision.nextCapUsd);
      stmts.push(
        db
          .prepare(buildWindowCapUpdateSql(calCasGuard, true))
          .bind(derived5h, 'auto_median', nowIso, groupId, poolId, '5h', ...calCasBinds),
      );
    }
  }

  const deviationVsPriorPct =
    prevFinalRes.capUsd !== null && prevFinalRes.capUsd > 0
      ? ((decision.nextCapUsd - prevFinalRes.capUsd) / prevFinalRes.capUsd) * 100
      : null;

  // Upsert live 7d cap_cycles row (finalized_at = NULL)
  stmts.push(
    db
      .prepare(buildCapCycleUpsertWithGuardSql(calCasGuard))
      .bind(
        poolId,
        '7d',
        cycleStartIso,
        cycleEndIso,
        isFullCycle ? null : trustStartAt,
        isFullCycle ? null : pTrustPct,
        priorCapUsd,
        LEGACY_REL_SD_SENTINEL,
        priorSource,
        decision.nextCapUsd,
        LEGACY_REL_SD_SENTINEL,
        nextLastSample?.u_usd ?? uMeasuredUsd,
        nextLastSample?.p_used_pct ?? pMeasuredPct,
        preTrustGapPct,
        deviationVsPriorPct,
        null,
        nowIso,
        groupId,
        ...calCasBinds,
      ),
  );

  if (decision.recordPoint) {
    const pointAt = bucketCapPointAt(Math.max(cycleStartMs, quiet.settledAtMs));
    const pTotalNow = Math.max(0, Math.min(100, 100 - quiet.medianRemainingPct));
    stmts.push(
      db
        .prepare(buildCapPointUpsertWithGuardSql(calCasGuard))
        .bind(
          poolId,
          '7d',
          cycleStartIso,
          pointAt,
          decision.nextCapUsd,
          LEGACY_REL_SD_SENTINEL,
          pTotalNow,
          nextLastSample?.p_used_pct ?? pMeasuredPct,
          nextLastSample?.u_usd ?? uMeasuredUsd,
          0,
          preTrustGapPct,
          nextDropAlert ? 1 : 0,
          ready.not_joined_count,
          groupId,
          ...calCasBinds,
        ),
    );
  }

  const kvUpdateIdx = stmts.length;
  stmts.push(
    db
      .prepare(
        `UPDATE config_kv
         SET value_json = ?, updated_at = ?
         WHERE group_id = ? AND key = ?
           AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
           AND NOT EXISTS (
             SELECT 1 FROM cap_cycles
             WHERE group_id = ? AND pool_id = ? AND window_type = '7d' AND cycle_start_at = ?
               AND finalized_at IS NOT NULL
           )`,
      )
      .bind(
        serializeCalV4State(nextCalState),
        nowIso,
        groupId,
        kvKey,
        prevRev,
        groupId,
        poolId,
        cycleStartIso,
      ),
  );

  const batchRes = await db.batch(stmts);
  d1Calls += stmts.length;
  const kvChanged = (batchRes[kvUpdateIdx]?.meta?.changes ?? 0) > 0;
  if (!kvChanged) {
    return {
      settled: false,
      capUpdated: false,
      trustStartChanged: false,
      dropAlertChanged: false,
      calState,
      d1Calls,
    };
  }
  const winChanged = win7UpdateIdx >= 0 && (batchRes[win7UpdateIdx]?.meta?.changes ?? 0) > 0;
  return {
    settled: decision.sample !== null || decision.floorRescued,
    capUpdated: winChanged,
    trustStartChanged,
    dropAlertChanged,
    d1Calls,
    calState: nextCalState,
    capUsd: decision.nextCapUsd,
  };
}

interface PendingClosed7dCandidate {
  poolId: PoolId;
  entryIndex: number;
  entry: Recorded7dCycle;
  isExpiredActive: boolean;
}

function findEligible7dCycles(
  pools: Record<PoolId, Recorded7dCycle[]>,
  nowMs: number,
): PendingClosed7dCandidate[] {
  const out: PendingClosed7dCandidate[] = [];
  for (const poolId of POOLS) {
    const list = pools[poolId] ?? [];
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      if (entry.cal_finalized === true) continue;
      if (entry.ended_at !== null) {
        out.push({ poolId, entryIndex: i, entry, isExpiredActive: false });
      } else {
        const schedEndMs = parseUtcMs(entry.scheduled_end_at);
        if (Number.isFinite(schedEndMs) && schedEndMs <= nowMs) {
          out.push({ poolId, entryIndex: i, entry, isExpiredActive: true });
        }
      }
    }
  }
  return out;
}

export function hasPendingFinalizeCyclesInLedger(
  ledger7dJson: string | null | undefined,
  nowMs: number,
): boolean {
  const l7 = parsePool7dCycleLedger(ledger7dJson);
  return findEligible7dCycles(l7.pools, nowMs).length > 0;
}

export interface FinalizeGroupCyclesResult {
  finalizedCount: number;
  closedCount?: number;
  d1Calls: number;
  updatedCalStates?: Map<string, CalV4State>;
  updatedWindows?: Map<string, QuotaWindowRecord>;
  updatedLedger7d?: Pool7dCycleLedger;
  health?: GroupDeviceHealthSnapshot;
}

/**
 * Immediate 7D rollover/expiry finalization (zero 24h grace period):
 * - Primary path: if the closing cycle already reached >=1 clean quiet 15% milestone, stamp
 *   `finalized_at` directly on the live `cap_cycles` row (0 extra usage queries) and carry its cap.
 * - 24/7 non-stop fallback: if 0 quiet milestones ran during a full cycle yet official used >=15%
 *   and remaining >1%, compute `U_total / P_last_30m_median` with the same >15% plunge guard.
 * - Low-usage (<15%) or uncalibrated mid-week cycles carry the previous cap unchanged.
 */
export async function finalizePendingClosedCyclesForGroup(
  db: D1Database,
  groupId: string,
  nowMs: number,
  opts?: {
    maxCycles?: number;
    maxD1Calls?: number;
    prefetchedLedger7dJson?: string | null;
    health?: GroupDeviceHealthSnapshot;
    planTier?: PlanTier;
    skipStateVersionBump?: boolean;
  },
): Promise<FinalizeGroupCyclesResult> {
  const nowIso = toUtcIso(nowMs);
  const maxCycles = opts?.maxCycles ?? 4;
  const maxD1Calls = opts?.maxD1Calls ?? 24;
  let d1Calls = 0;

  let ledger7dJson = opts?.prefetchedLedger7dJson;
  if (ledger7dJson === undefined) {
    if (d1Calls + 1 > maxD1Calls) return { finalizedCount: 0, d1Calls };
    const r7 = await db
      .prepare(SQL_Q9_CONFIG_KV_GET)
      .bind(groupId, CYCLE_HISTORY_7D_KEY)
      .first<{ value_json?: string }>();
    d1Calls += 1;
    ledger7dJson = r7?.value_json ?? null;
  }

  let ledger7d = parsePool7dCycleLedger(ledger7dJson);
  const candidates = findEligible7dCycles(ledger7d.pools, nowMs).slice(0, maxCycles);
  if (candidates.length === 0) {
    return { finalizedCount: 0, d1Calls };
  }

  const needHealth = !opts?.health;
  const needTier = !opts?.planTier;
  const setupCost = 2 + (needHealth ? 2 : 0) + (needTier ? 1 : 0);
  if (d1Calls + setupCost > maxD1Calls) {
    return { finalizedCount: 0, d1Calls };
  }

  const setupStmts: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ?`,
      )
      .bind(groupId),
    db.prepare(SQL_CONFIG_KV_CAL4_RANGE).bind(groupId),
  ];
  const membersIdx = needHealth ? setupStmts.length : -1;
  const devicesIdx = needHealth ? setupStmts.length + 1 : -1;
  if (needHealth) {
    setupStmts.push(
      db.prepare(SQL_GROUP_MEMBERS_COVERAGE).bind(groupId),
      db.prepare(SQL_GROUP_DEVICES_COVERAGE).bind(groupId),
    );
  }
  const tierIdx = needTier ? setupStmts.length : -1;
  if (needTier) {
    setupStmts.push(db.prepare(`SELECT plan_tier FROM groups WHERE group_id = ?`).bind(groupId));
  }
  const setupRes = await db.batch(setupStmts);
  d1Calls += setupStmts.length;

  const winMap = new Map<string, QuotaWindowRecord>();
  for (const w of (setupRes[0]?.results ?? []) as QuotaWindowRecord[]) {
    winMap.set(`${w.pool_id}:${w.window_type}`, w);
  }
  const calRawMap = new Map<string, string>();
  for (const r of (setupRes[1]?.results ?? []) as Array<{ key: string; value_json: string }>) {
    calRawMap.set(r.key, r.value_json);
  }

  let health: GroupDeviceHealthSnapshot;
  if (opts?.health) {
    health = opts.health;
  } else {
    const memberRows = (setupRes[membersIdx]?.results ?? []) as GroupMemberCoverageRow[];
    health = {
      activeMemberIds: new Set(
        memberRows.filter((m) => m.status === 'active').map((m) => m.user_id),
      ),
      members: memberRows,
      devices: (setupRes[devicesIdx]?.results ?? []) as GroupDeviceHealthRow[],
    };
  }
  const planTier: PlanTier = opts?.planTier
    ? opts.planTier
    : normalizePlanTier(
        (setupRes[tierIdx]?.results?.[0] as { plan_tier?: string } | undefined)?.plan_tier,
      );

  const calMap = new Map<string, CalV4State>();
  const hadCalRow = new Map<string, boolean>();
  for (const poolId of POOLS) {
    for (const winType of WINDOWS) {
      const key = calKvKey(poolId, winType);
      const raw = calRawMap.get(key);
      hadCalRow.set(key, raw !== undefined);
      calMap.set(key, deserializeCalV4State(raw));
    }
  }

  let finalizedCount = 0;
  let closedCount = 0;
  const bumpReserve = opts?.skipStateVersionBump ? 0 : 2;
  const cycleBudgetLimit = maxD1Calls - bumpReserve;

  for (const cand of candidates) {
    if (d1Calls + 6 > cycleBudgetLimit) break;

    const { poolId, entryIndex, entry, isExpiredActive } = cand;
    const kvKey = calKvKey(poolId, '7d');
    const win7 = winMap.get(`${poolId}:7d`);
    const win5 = winMap.get(`${poolId}:5h`);
    const calState = calMap.get(kvKey) ?? deserializeCalV4State(null);
    if (!win7) continue;

    const presetCapUsd = TIER_PRESETS[planTier][poolId]['7d'];
    const cycleStartIso = getCycleEntryStartKey(entry);
    const cycleStartMs = parseUtcMs(cycleStartIso);
    if (!Number.isFinite(cycleStartMs)) continue;
    const cycleEndIso = entry.ended_at ?? entry.scheduled_end_at;

    const existingCycleRow =
      (await db
        .prepare(SQL_CAP_CYCLES_SINGLE)
        .bind(groupId, poolId, '7d', cycleStartIso)
        .first<CapCycleDbRow>()) ?? undefined;
    d1Calls += 1;

    const nextEntry: Recorded7dCycle = { ...entry };
    let clearRingAndCycle = isExpiredActive;
    let stampExisting = false;
    let upsertFinal = false;
    let finalCapUsd = win7.cap_usd;
    let hasFinalizedCap = false;

    let fallbackPriorCap = presetCapUsd;
    let fallbackPriorSource: CalibrationPriorSource = 'preset';
    let fallbackUMeasured = 0;
    let fallbackPMeasured = 0;
    let fallbackDevPct: number | null = null;

    const isAlreadyFinalized =
      existingCycleRow !== undefined && existingCycleRow.finalized_at !== null;
    const hasLearnedLiveRow =
      existingCycleRow !== undefined &&
      existingCycleRow.finalized_at === null &&
      existingCycleRow.p_post_pct >= MILESTONE_STEP_PCT &&
      existingCycleRow.u_post_usd > 0;

    if (isAlreadyFinalized) {
      finalCapUsd = existingCycleRow.cap_usd;
      hasFinalizedCap = Number.isFinite(finalCapUsd) && finalCapUsd > 0;
      if (isExpiredActive) {
        nextEntry.ended_at = nextEntry.scheduled_end_at;
        nextEntry.end_reason = 'expired';
        nextEntry.cal_cycle_start_at = cycleStartIso;
      }
      nextEntry.cal_finalized = true;
    } else if (hasLearnedLiveRow) {
      finalCapUsd = existingCycleRow.cap_usd;
      stampExisting = true;
      hasFinalizedCap = true;
      if (isExpiredActive) {
        nextEntry.ended_at = nextEntry.scheduled_end_at;
        nextEntry.end_reason = 'expired';
        nextEntry.cal_cycle_start_at = cycleStartIso;
      }
      nextEntry.cal_finalized = true;
    } else {
      // Fallback: 24/7 non-stop full cycle with >=15% usage and 0 quiet milestones
      const prevFinal = await resolveImmediatePrevFinalizedCap(
        db,
        groupId,
        poolId,
        cycleStartIso,
        ledger7d.pools[poolId],
      );
      d1Calls += prevFinal.d1Calls;
      fallbackPriorCap = prevFinal.capUsd ?? presetCapUsd;
      fallbackPriorSource = prevFinal.capUsd !== null ? 'prev_cycle' : 'preset';

      const ready = computeGroupReadyAt(health.members, toDeviceEnrollRefs(health.devices));
      const wasFullCycle =
        ready.group_ready_at_ms !== null &&
        ready.group_ready_at_ms <= cycleStartMs + FULL_CYCLE_READY_GRACE_MS;

      let lastRemPct: number | null = entry.last_remaining_pct ?? null;
      let lastObsIso: string | null = entry.last_observed_at ?? null;
      if (isExpiredActive) {
        const ringFb = computeRolloverFallbackRemaining(calState.median_ring);
        if (ringFb) {
          lastRemPct = ringFb.medianRemainingPct;
          lastObsIso = toUtcIso(ringFb.observedAtMs);
        } else if (win7.remaining_pct !== null && win7.observed_at) {
          lastRemPct = win7.remaining_pct;
          lastObsIso = win7.observed_at;
        }
        nextEntry.ended_at = nextEntry.scheduled_end_at;
        nextEntry.end_reason = 'expired';
        nextEntry.cal_cycle_start_at = cycleStartIso;
        if (lastObsIso !== null && lastRemPct !== null) {
          nextEntry.last_observed_at = lastObsIso;
          nextEntry.last_remaining_pct = lastRemPct;
        }
      }

      const pUsed =
        lastRemPct !== null && Number.isFinite(lastRemPct) && lastRemPct > SATURATED_REMAINING_PCT
          ? Math.max(0, Math.min(100, 100 - lastRemPct))
          : 0;

      if (
        wasFullCycle &&
        pUsed >= MILESTONE_STEP_PCT &&
        lastObsIso !== null &&
        d1Calls + 6 <= cycleBudgetLimit
      ) {
        const cumRes = await queryCumulativePoolUsage(
          db,
          groupId,
          poolId,
          cycleStartIso,
          lastObsIso,
        );
        d1Calls += cumRes.d1_calls;
        if (cumRes.quota_usd > 0) {
          const implied = roundPositiveCapUsd((100 * cumRes.quota_usd) / pUsed);
          const ratioDelta = (implied - fallbackPriorCap) / fallbackPriorCap;
          // Apply the same >15% downward plunge guard: never poison next week on unverified drop
          finalCapUsd = ratioDelta < -DROP_CONFIRM_THRESHOLD_RATIO ? fallbackPriorCap : implied;
          fallbackUMeasured = cumRes.quota_usd;
          fallbackPMeasured = pUsed;
          fallbackDevPct = ((finalCapUsd - fallbackPriorCap) / fallbackPriorCap) * 100;
          upsertFinal = true;
          hasFinalizedCap = true;
        }
      }
      nextEntry.cal_finalized = true;
    }

    const prevLedgerRev = ledger7d.rev ?? 0;
    const updatedPoolLedger = ledger7d.pools[poolId].map((item, idx) =>
      idx === entryIndex ? nextEntry : item,
    );
    const nextLedger7d: Pool7dCycleLedger = {
      version: 1,
      rev: prevLedgerRev + 1,
      pools: {
        ...ledger7d.pools,
        [poolId]: updatedPoolLedger,
      },
    };
    const nextLedgerJson = JSON.stringify(nextLedger7d);

    const prevRev = calState.rev;
    const finToken = randomTokenHex(12);
    const nextCalState: CalV4State = {
      ...calState,
      rev: prevRev + 1,
      cycle_start_at: clearRingAndCycle ? null : calState.cycle_start_at,
      cycle_end_at: clearRingAndCycle ? null : calState.cycle_end_at,
      is_full_cycle: clearRingAndCycle ? false : calState.is_full_cycle,
      trust_start_at: clearRingAndCycle ? null : calState.trust_start_at,
      p_trust_pct: clearRingAndCycle ? null : calState.p_trust_pct,
      trust_start_by_device: clearRingAndCycle ? {} : calState.trust_start_by_device,
      device_anchors: clearRingAndCycle ? {} : calState.device_anchors,
      median_ring: clearRingAndCycle ? [] : calState.median_ring,
      last_calibrated_step: clearRingAndCycle ? 0 : calState.last_calibrated_step,
      last_sample: clearRingAndCycle ? null : calState.last_sample,
      drop_alert: clearRingAndCycle ? null : calState.drop_alert,
      prev_final_cap_usd: hasFinalizedCap ? finalCapUsd : calState.prev_final_cap_usd,
      last_eval_at_ms: clearRingAndCycle ? null : calState.last_eval_at_ms,
      fin_token: finToken,
    };

    const kvExists = hadCalRow.get(kvKey) === true;
    const ledgerCasGuard = ` AND EXISTS (
      SELECT 1 FROM config_kv
      WHERE group_id = ? AND key = 'cycle_history_7d'
        AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
    )`;
    const calCasGuard = kvExists
      ? ` AND EXISTS (
          SELECT 1 FROM config_kv
          WHERE group_id = ? AND key = ?
            AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
        )`
      : ` AND NOT EXISTS (
          SELECT 1 FROM config_kv
          WHERE group_id = ? AND key = ?
        )`;
    const calCasBinds = kvExists ? [groupId, kvKey, prevRev] : [groupId, kvKey];

    const shouldUpdateWin7 =
      hasFinalizedCap &&
      win7.cap_source !== 'admin_override' &&
      (clearRingAndCycle || calState.last_calibrated_step === 0) &&
      (Math.abs(finalCapUsd - win7.cap_usd) > 1e-6 || win7.cap_source !== 'auto_median');

    const writeStmts: D1PreparedStatement[] = [];
    if (shouldUpdateWin7) {
      writeStmts.push(
        db
          .prepare(buildWindowCapUpdateSql(`${ledgerCasGuard}${calCasGuard}`, true))
          .bind(
            finalCapUsd,
            'auto_median',
            nowIso,
            groupId,
            poolId,
            '7d',
            groupId,
            prevLedgerRev,
            ...calCasBinds,
          ),
      );
      if (win5 && win5.cap_source !== 'admin_override') {
        const derived5h = derive5hCapFrom7d(poolId, finalCapUsd);
        writeStmts.push(
          db
            .prepare(buildWindowCapUpdateSql(`${ledgerCasGuard}${calCasGuard}`, true))
            .bind(
              derived5h,
              'auto_median',
              nowIso,
              groupId,
              poolId,
              '5h',
              groupId,
              prevLedgerRev,
              ...calCasBinds,
            ),
        );
      }
    }

    if (kvExists) {
      writeStmts.push(
        db
          .prepare(buildCalKvCasUpdateSql(ledgerCasGuard))
          .bind(
            serializeCalV4State(nextCalState),
            nowIso,
            groupId,
            kvKey,
            prevRev,
            groupId,
            prevLedgerRev,
          ),
      );
    } else {
      writeStmts.push(
        db
          .prepare(
            `INSERT INTO config_kv (group_id, key, value_json, updated_at)
             SELECT ?, ?, ?, ?
             FROM (SELECT 1)
             WHERE EXISTS (
               SELECT 1 FROM config_kv
               WHERE group_id = ? AND key = 'cycle_history_7d'
                 AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
             )
             ON CONFLICT(group_id, key) DO NOTHING`,
          )
          .bind(groupId, kvKey, serializeCalV4State(nextCalState), nowIso, groupId, prevLedgerRev),
      );
    }

    const calUpdatedGuard = ` AND EXISTS (
      SELECT 1 FROM config_kv
      WHERE group_id = ? AND key = ?
        AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
        AND json_extract(value_json, '$.fin_token') = ?
    )`;

    if (stampExisting) {
      writeStmts.push(
        db
          .prepare(buildCapCycleStampFinalizedWithGuardSql(`${ledgerCasGuard}${calUpdatedGuard}`))
          .bind(
            cycleEndIso,
            nowIso,
            nowIso,
            groupId,
            poolId,
            '7d',
            cycleStartIso,
            groupId,
            prevLedgerRev,
            groupId,
            kvKey,
            nextCalState.rev,
            finToken,
          ),
      );
    } else if (upsertFinal) {
      writeStmts.push(
        db
          .prepare(buildCapCycleUpsertWithGuardSql(`${ledgerCasGuard}${calUpdatedGuard}`))
          .bind(
            poolId,
            '7d',
            cycleStartIso,
            cycleEndIso,
            null,
            null,
            fallbackPriorCap,
            LEGACY_REL_SD_SENTINEL,
            fallbackPriorSource,
            finalCapUsd,
            LEGACY_REL_SD_SENTINEL,
            fallbackUMeasured,
            fallbackPMeasured,
            0,
            fallbackDevPct,
            nowIso,
            nowIso,
            groupId,
            groupId,
            prevLedgerRev,
            groupId,
            kvKey,
            nextCalState.rev,
            finToken,
          ),
      );
    } else if (!isAlreadyFinalized && existingCycleRow !== undefined) {
      // Closed cycle had insufficient quiet/full-cycle signal to finalize: remove stale unfinalized orphan row
      writeStmts.push(
        db
          .prepare(
            buildCapCycleDeleteUnfinalizedWithGuardSql(`${ledgerCasGuard}${calUpdatedGuard}`),
          )
          .bind(
            groupId,
            poolId,
            cycleStartIso,
            groupId,
            prevLedgerRev,
            groupId,
            kvKey,
            nextCalState.rev,
            finToken,
          ),
      );
    }

    const ledgerUpdateIdx = writeStmts.length;
    writeStmts.push(
      db
        .prepare(buildCalKvCasUpdateSql(calUpdatedGuard))
        .bind(
          nextLedgerJson,
          nowIso,
          groupId,
          CYCLE_HISTORY_7D_KEY,
          prevLedgerRev,
          groupId,
          kvKey,
          nextCalState.rev,
          finToken,
        ),
    );

    const writeRes = await db.batch(writeStmts);
    d1Calls += writeStmts.length;
    if ((writeRes[ledgerUpdateIdx]?.meta?.changes ?? 0) > 0) {
      ledger7d = nextLedger7d;
      hadCalRow.set(kvKey, true);
      calMap.set(kvKey, nextCalState);
      if (shouldUpdateWin7) {
        winMap.set(`${poolId}:7d`, { ...win7, cap_usd: finalCapUsd, cap_source: 'auto_median' });
        if (win5 && win5.cap_source !== 'admin_override') {
          winMap.set(`${poolId}:5h`, {
            ...win5,
            cap_usd: derive5hCapFrom7d(poolId, finalCapUsd),
            cap_source: 'auto_median',
          });
        }
      }
      closedCount += 1;
      if (stampExisting || upsertFinal) {
        finalizedCount += 1;
      }
    }
  }

  if (
    !opts?.skipStateVersionBump &&
    (finalizedCount > 0 || closedCount > 0) &&
    d1Calls + 2 <= maxD1Calls
  ) {
    const bumpStmts = buildBumpStateVersionStatements(db, groupId, nowIso, 'state_only');
    await db.batch(bumpStmts);
    d1Calls += bumpStmts.length;
  }

  return {
    finalizedCount,
    closedCount,
    d1Calls,
    updatedCalStates: calMap,
    updatedWindows: winMap,
    updatedLedger7d: ledger7d,
    health,
  };
}

/**
 * Cron-level closed/expired 7D cycle finalization across all active groups within a strict D1 call budget.
 */
export async function finalizePendingClosedCyclesCron(
  db: D1Database,
  activeGroupIds: ReadonlySet<string>,
  nowMs: number,
  maxD1Calls: number,
  planTierByGroup?: ReadonlyMap<string, PlanTier>,
): Promise<{ finalizedCount: number; d1Calls: number }> {
  const nowIso = toUtcIso(nowMs);
  let d1Calls = 0;
  if (activeGroupIds.size === 0 || maxD1Calls < 2) {
    return { finalizedCount: 0, d1Calls };
  }

  const [ledgersRes, cursorRes] = await db.batch([
    db.prepare(SQL_CRON_CYCLE_HISTORIES),
    db.prepare(SQL_GLOBAL_KV_GET).bind(CRON_CAL_FINALIZE_CURSOR_KEY),
  ]);
  d1Calls += 2;

  const ledgerByGroup = new Map<string, string>();
  for (const row of (ledgersRes?.results ?? []) as Array<{
    group_id: string;
    key: string;
    value_json: string;
  }>) {
    if (!activeGroupIds.has(row.group_id)) continue;
    if (row.key === CYCLE_HISTORY_7D_KEY) {
      ledgerByGroup.set(row.group_id, row.value_json);
    }
  }

  const eligibleGroupIds: string[] = [];
  for (const [gid, json] of ledgerByGroup.entries()) {
    if (hasPendingFinalizeCyclesInLedger(json, nowMs)) {
      eligibleGroupIds.push(gid);
    }
  }
  eligibleGroupIds.sort();

  if (eligibleGroupIds.length === 0) {
    return { finalizedCount: 0, d1Calls };
  }

  let lastGroupId: string | null = null;
  const cursorRaw = (cursorRes?.results?.[0] as { value_json?: string } | undefined)?.value_json;
  if (cursorRaw) {
    try {
      const parsed = JSON.parse(cursorRaw) as { last_group_id?: unknown };
      if (typeof parsed.last_group_id === 'string' && parsed.last_group_id.length > 0) {
        lastGroupId = parsed.last_group_id;
      }
    } catch {
      lastGroupId = null;
    }
  }

  let queue = eligibleGroupIds;
  if (lastGroupId !== null && eligibleGroupIds.length > 1) {
    const startIdx = eligibleGroupIds.findIndex((gid) => gid > lastGroupId!);
    if (startIdx > 0) {
      queue = [...eligibleGroupIds.slice(startIdx), ...eligibleGroupIds.slice(0, startIdx)];
    }
  }

  let finalizedCount = 0;
  let lastProcessedGroupId: string | null = null;
  const workBudget = Math.max(d1Calls, maxD1Calls - 1);

  for (const gid of queue) {
    const remaining = workBudget - d1Calls;
    if (remaining < 8) break;
    const res = await finalizePendingClosedCyclesForGroup(db, gid, nowMs, {
      maxCycles: 2,
      maxD1Calls: remaining,
      prefetchedLedger7dJson: ledgerByGroup.get(gid) ?? null,
      planTier: planTierByGroup?.get(gid),
    });
    d1Calls += res.d1Calls;
    finalizedCount += res.finalizedCount;
    if (res.d1Calls > 0) {
      lastProcessedGroupId = gid;
    }
  }

  if (lastProcessedGroupId !== null && d1Calls < maxD1Calls) {
    await db
      .prepare(SQL_GLOBAL_KV_UPSERT)
      .bind(
        CRON_CAL_FINALIZE_CURSOR_KEY,
        JSON.stringify({ last_group_id: lastProcessedGroupId }),
        nowIso,
      )
      .run();
    d1Calls += 1;
  }

  return { finalizedCount, d1Calls };
}

/**
 * Build the admin calibration payload from formal tables (`quota_windows`, `cap_cycles`, `cap_points`,
 * `members`, `devices`) + `cal4:{pool}:{window}` internal metadata.
 */
export async function getAdminCalibrationResponse(
  db: D1Database,
  groupId: string,
  nowMs: number,
): Promise<AdminCalibrationResponse | null> {
  const nowIso = toUtcIso(nowMs);

  const [groupRow, windowsRes, membersRes, devicesRes, cal4Res, ledger7dRow, cyclesBatchRes] =
    await Promise.all([
      db
        .prepare(`SELECT group_id, plan_tier FROM groups WHERE group_id = ? AND status = 'active'`)
        .bind(groupId)
        .first<{ group_id: string; plan_tier: string }>(),
      db
        .prepare(
          `SELECT pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct, reset_at, accounting_started_at, source, observed_at
           FROM quota_windows
           WHERE group_id = ?`,
        )
        .bind(groupId)
        .all<QuotaWindowRecord>(),
      db.prepare(SQL_GROUP_MEMBERS_COVERAGE).bind(groupId).all<GroupMemberCoverageRow>(),
      db.prepare(SQL_GROUP_DEVICES_COVERAGE).bind(groupId).all<GroupDeviceHealthRow>(),
      db.prepare(SQL_CONFIG_KV_CAL4_RANGE).bind(groupId).all<{ key: string; value_json: string }>(),
      db
        .prepare(SQL_CONFIG_KV_CYCLE_HISTORY_7D)
        .bind(groupId)
        .first<{ key: string; value_json: string }>(),
      db.batch([
        db.prepare(SQL_CAP_CYCLES_RECENT).bind(groupId, 'gemini', '7d'),
        db.prepare(SQL_CAP_CYCLES_RECENT).bind(groupId, '3p', '7d'),
      ]),
    ]);

  if (!groupRow) return null;

  const planTier = normalizePlanTier(groupRow.plan_tier);
  const preset = TIER_PRESETS[planTier] ?? TIER_PRESETS.ultra_5x;
  const winMap = new Map<string, QuotaWindowRecord>();
  for (const w of windowsRes.results ?? []) {
    winMap.set(`${w.pool_id}:${w.window_type}`, w);
  }
  const calRawMap = new Map<string, string>();
  for (const r of cal4Res.results ?? []) {
    calRawMap.set(r.key, r.value_json);
  }
  const ledger7d = parsePool7dCycleLedger(ledger7dRow?.value_json);
  const members = membersRes.results ?? [];
  const devices = devicesRes.results ?? [];
  const deviceRefs = toDeviceEnrollRefs(devices);
  const ready = computeGroupReadyAt(members, deviceRefs);

  const buildPoolDetails = async (
    poolId: PoolId,
    cycleRows: CapCycleDbRow[],
  ): Promise<{ w5h: Calibration5hDetail; w7d: Calibration7dDetail }> => {
    const w7 = winMap.get(`${poolId}:7d`);
    const w5 = winMap.get(`${poolId}:5h`);
    const cal7 = deserializeCalV4State(calRawMap.get(calKvKey(poolId, '7d')));
    const cal5 = deserializeCalV4State(calRawMap.get(calKvKey(poolId, '5h')));

    const finalizedRows = cycleRows.filter((r) => r.finalized_at !== null).slice(0, 12);
    const active7d =
      w7?.reset_at !== null && w7?.reset_at !== undefined && parseUtcMs(w7.reset_at) > nowMs;
    const activeCycleStartAt = active7d
      ? (cal7.cycle_start_at ?? w7?.accounting_started_at ?? null)
      : null;
    const activeCycleEndAt = active7d ? (w7?.reset_at ?? cal7.cycle_end_at ?? null) : null;

    // Resolve prior cap
    const poolLedger = ledger7d.pools[poolId];
    let prevFinalRow: CapCycleDbRow | undefined;
    if (activeCycleStartAt !== null) {
      const prevEntry = findImmediatePrevLedgerEntry(poolLedger, activeCycleStartAt);
      if (prevEntry) {
        const key = getCycleEntryStartKey(prevEntry);
        prevFinalRow = finalizedRows.find((r) => r.cycle_start_at === key);
      }
      if (!prevFinalRow) {
        prevFinalRow = finalizedRows.find((r) => r.cycle_start_at < activeCycleStartAt);
      }
    } else {
      prevFinalRow = finalizedRows[0];
    }

    const preset7d = preset[poolId]['7d'];
    const priorCapUsd = prevFinalRow?.cap_usd ?? preset7d;
    const priorSource: CalibrationPriorSource = prevFinalRow ? 'prev_cycle' : 'preset';

    const cap7dUsd = roundPositiveCapUsd(w7?.cap_usd ?? priorCapUsd);
    const cap7dSource: CapSource =
      w7?.cap_source ?? (priorSource === 'prev_cycle' ? 'auto_median' : 'preset');
    const manualLocked7d = (w7?.cap_source ?? 'preset') === 'admin_override';

    const agg7 = aggregateDeviceAnchors(cal7.device_anchors, nowMs, activeCycleEndAt, '7d');
    const rem7Pct = agg7.medianRemainingPct ?? (active7d ? (w7?.remaining_pct ?? null) : null);
    const pNow7Pct = rem7Pct !== null ? Math.max(0, Math.min(100, 100 - rem7Pct)) : null;

    // Usage, points, and quiet status
    let uTotalUsd = 0;
    let uPostUsd = 0;
    let pDeltaPct: number | null = pNow7Pct;
    let preTrustGapPct: number | null = null;
    let syncingPct: number | null = null;
    let quietStatus: CalibrationQuietStatus = 'idle_window';
    let pointsRaw: CapPointDbRow[] = [];

    if (activeCycleStartAt !== null) {
      const [ptsRes, latestUsageRes] = await Promise.all([
        db
          .prepare(SQL_CAP_POINTS_FOR_CYCLE)
          .bind(groupId, poolId, '7d', activeCycleStartAt)
          .all<CapPointDbRow>(),
        queryLatestPoolUsageTs(db, groupId, poolId, { nowMs, quietGapMs: QUIET_GAP_MS }),
      ]);
      pointsRaw = ptsRes.results ?? [];

      const cycleStartMs = parseUtcMs(activeCycleStartAt);
      const isFull =
        cal7.is_full_cycle ||
        (ready.group_ready_at_ms !== null &&
          Number.isFinite(cycleStartMs) &&
          ready.group_ready_at_ms <= cycleStartMs + FULL_CYCLE_READY_GRACE_MS);

      if (isFull || cal7.trust_start_at === null) {
        const cum = await queryCumulativePoolUsage(db, groupId, poolId, activeCycleStartAt, nowIso);
        uTotalUsd = cum.quota_usd;
        uPostUsd = isFull ? cum.quota_usd : 0;
        pDeltaPct = isFull ? pNow7Pct : 0;
        if (ready.not_joined_count === 0 && pNow7Pct !== null) {
          if (isFull) {
            preTrustGapPct = 0;
            syncingPct = round2(Math.max(0, pNow7Pct - (100 * uTotalUsd) / cap7dUsd));
          } else {
            preTrustGapPct = null;
            syncingPct = null;
          }
        }
      } else {
        const split = await queryCalibrationWindowUsage(db, groupId, poolId, {
          cycleStartIso: activeCycleStartAt,
          trustStartIso: cal7.trust_start_at,
          settledIso: null,
          receivedEndIso: nowIso,
        });
        uTotalUsd = split.u_pre_usd + split.u_post_received_usd;
        uPostUsd = split.u_post_received_usd;
        const deltaRes = computeSameDeviceDeltaPct(
          cal7.trust_start_by_device,
          cal7.device_anchors,
          nowMs,
          activeCycleEndAt,
          cal7.p_trust_pct,
          rem7Pct ?? 100,
        );
        pDeltaPct = deltaRes.deltaPct;
        if (ready.not_joined_count === 0 && cal7.p_trust_pct !== null) {
          const gap = computeGapBreakdown({
            p_trust_pct: cal7.p_trust_pct,
            u_pre_usd: split.u_pre_usd,
            dp_now_pct: deltaRes.deltaPct,
            u_post_received_usd: split.u_post_received_usd,
            cap_usd: cap7dUsd,
          });
          preTrustGapPct = round2(gap.pre_trust_gap_pct);
          syncingPct = round2(gap.syncing_pct);
        }
      }

      if (ready.not_joined_count > 0) {
        quietStatus = 'not_joined';
      } else {
        const lastUsageMs = latestUsageRes.last_usage_iso
          ? parseUtcMs(latestUsageRes.last_usage_iso)
          : null;
        const qEval = evaluateQuietWindow(cal7.median_ring, lastUsageMs, nowMs);
        if (qEval.status !== 'ready') {
          quietStatus = qEval.status;
        } else if (!areOnlineDevicesFlushed(members, deviceRefs, lastUsageMs, nowMs)) {
          quietStatus = 'waiting_flush';
        } else if ((pDeltaPct ?? 0) < MILESTONE_STEP_PCT) {
          quietStatus = 'below_threshold';
        } else {
          quietStatus = 'ready';
        }
      }
    } else if (ready.not_joined_count > 0) {
      quietStatus = 'not_joined';
    }

    const points: CalibrationPoint[] = pointsRaw.map((pt) => ({
      point_at: pt.point_at,
      cap_usd: roundPositiveCapUsd(pt.cap_usd),
      p_used_pct: round2(pt.p_used_pct),
      p_measured_pct: round2(pt.p_post_pct),
      u_measured_usd: round2(pt.u_post_usd),
      alert: pt.alert === 1,
      not_joined_count: pt.not_joined_count,
    }));

    const cycles: CalibrationCycleRecord[] = finalizedRows.map((c) => ({
      cycle_start_at: c.cycle_start_at,
      cycle_end_at: c.cycle_end_at,
      prior_cap_usd: roundPositiveCapUsd(c.prior_cap_usd),
      prior_source: c.prior_source,
      cap_usd: roundPositiveCapUsd(c.cap_usd),
      u_measured_usd: round2(c.u_post_usd),
      p_measured_pct: round2(c.p_post_pct),
      deviation_pct: c.deviation_pct !== null ? round2(c.deviation_pct) : null,
      finalized_at: c.finalized_at!,
    }));

    const isFullDisplay =
      cal7.is_full_cycle ||
      (activeCycleStartAt !== null &&
        ready.group_ready_at_ms !== null &&
        ready.group_ready_at_ms <= parseUtcMs(activeCycleStartAt) + FULL_CYCLE_READY_GRACE_MS);

    const w7d: Calibration7dDetail = {
      pool_id: poolId,
      cap_usd: cap7dUsd,
      cap_source: w7?.cap_source ?? cap7dSource,
      manual_locked: manualLocked7d,
      preset_cap_usd: preset7d,
      prior_cap_usd: roundPositiveCapUsd(priorCapUsd),
      prior_source: priorSource,
      cycle_start_at: activeCycleStartAt,
      cycle_end_at: activeCycleEndAt,
      is_full_cycle: isFullDisplay,
      trust_start_at: isFullDisplay ? null : cal7.trust_start_at,
      p_now_pct: pNow7Pct !== null ? round2(pNow7Pct) : null,
      u_total_usd: round2(uTotalUsd),
      u_post_usd: round2(uPostUsd),
      p_delta_pct: pDeltaPct !== null ? round2(pDeltaPct) : null,
      last_calibrated_step: cal7.last_calibrated_step,
      next_milestone_pct: nextMilestonePct(cal7.last_calibrated_step),
      quiet_status: quietStatus,
      not_joined_count: ready.not_joined_count,
      device_readings_count: agg7.count,
      device_spread_pp: agg7.spreadPp !== null ? round2(agg7.spreadPp) : null,
      device_spread_warning: agg7.spreadPp !== null && agg7.spreadPp >= DEVICE_SPREAD_WARN_PP,
      last_sample: cal7.last_sample
        ? {
            measured_at: cal7.last_sample.measured_at,
            p_used_pct: round2(cal7.last_sample.p_used_pct),
            u_usd: round2(cal7.last_sample.u_usd),
            implied_cap_usd: roundPositiveCapUsd(cal7.last_sample.implied_cap_usd),
            milestone_pct: cal7.last_sample.milestone_pct,
            is_diff_mode: cal7.last_sample.is_diff_mode,
          }
        : null,
      drop_alert: cal7.drop_alert
        ? {
            active: true,
            measured_cap_usd: roundPositiveCapUsd(cal7.drop_alert.measured_cap_usd),
            deviation_pct: round2(cal7.drop_alert.deviation_pct),
            measured_at: cal7.drop_alert.measured_at,
            p_used_pct: round2(cal7.drop_alert.p_used_pct),
            u_usd: round2(cal7.drop_alert.u_usd),
          }
        : {
            active: false,
            measured_cap_usd: null,
            deviation_pct: null,
            measured_at: null,
            p_used_pct: null,
            u_usd: null,
          },
      gaps: {
        pre_trust_gap_pct: preTrustGapPct,
        syncing_pct: syncingPct,
        not_joined_count: ready.not_joined_count,
      },
      points,
      cycles,
    };

    const ratio5h = WINDOW_5H_TO_7D_RATIO[poolId];
    const derived5h = derive5hCapFrom7d(poolId, cap7dUsd);
    const manualLocked5h = (w5?.cap_source ?? 'preset') === 'admin_override';
    const active5h =
      w5?.reset_at !== null && w5?.reset_at !== undefined && parseUtcMs(w5.reset_at) > nowMs;
    const agg5 = aggregateDeviceAnchors(
      cal5.device_anchors,
      nowMs,
      active5h ? (w5?.reset_at ?? null) : null,
      '5h',
    );
    const rem5Pct = agg5.medianRemainingPct ?? (active5h ? (w5?.remaining_pct ?? null) : null);

    const w5h: Calibration5hDetail = {
      pool_id: poolId,
      cap_usd: roundPositiveCapUsd(w5?.cap_usd ?? derived5h),
      cap_source: w5?.cap_source ?? 'preset',
      manual_locked: manualLocked5h,
      linked_to_7d: !manualLocked5h,
      ratio_of_7d: ratio5h,
      derived_cap_usd: derived5h,
      p_now_pct: rem5Pct !== null ? round2(Math.max(0, Math.min(100, 100 - rem5Pct))) : null,
      reset_at: active5h ? (w5?.reset_at ?? null) : null,
      idle: !active5h,
      device_readings_count: agg5.count,
      device_spread_pp: agg5.spreadPp !== null ? round2(agg5.spreadPp) : null,
    };

    return { w5h, w7d };
  };

  const [geminiDetails, thirdPDetails] = await Promise.all([
    buildPoolDetails('gemini', (cyclesBatchRes[0]?.results ?? []) as CapCycleDbRow[]),
    buildPoolDetails('3p', (cyclesBatchRes[1]?.results ?? []) as CapCycleDbRow[]),
  ]);

  return {
    group_id: groupId,
    server_time_utc: nowIso,
    pools: {
      gemini: geminiDetails,
      '3p': thirdPDetails,
    },
  };
}
