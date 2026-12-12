import { randomTokenHex } from './auth.js';
import {
  appendRingSample,
  bucketCapPointAt,
  cal3KvKey,
  checkGranularity,
  computeGapBreakdown,
  computeGroupReadyAt,
  cyclePrior,
  deserializeCalV3State,
  estimateCycle,
  evaluateDeviation,
  filterValidAnchors,
  MIN_DP_POST_PCT,
  PRIOR_CYCLE_REL_SD_5H,
  PRIOR_CYCLE_REL_SD_7D,
  PRIOR_PRESET_REL_SD,
  REBOUND_FILTER_TOLERANCE_PP,
  SATURATED_REMAINING_PCT,
  selectLatestSettledAnchor,
  selectTrustStart,
  serializeCalV3State,
  updateDelta,
  type CalV3State,
  type DeviceEnrollRef,
  type RingAnchorSample,
  type TrustStartAnchor,
} from './calEstimator.js';
import {
  classifyCycleBoundary,
  CYCLE_HISTORY_5H_KEY,
  CYCLE_HISTORY_7D_KEY,
  findImmediatePrevLedgerEntry,
  getCycleEntryStartKey,
  parsePool5hCycleLedger,
  parsePool7dCycleLedger,
  reconcilePool5hCycleLedger,
  reconcilePool7dCycleLedger,
  type ClosingCycleAnchorMeta,
  type Pool5hCycleLedger,
  type Pool7dCycleLedger,
  type Recorded5hCycle,
  type Recorded7dCycle,
} from './cycleHistory.js';
import {
  buildCapCycleStampFinalizedWithGuardSql,
  buildCapCycleUpsertWithGuardSql,
  buildCapPointUpsertWithGuardSql,
  buildCycleHistory5hCasInsertSql,
  buildCycleHistory5hCasUpdateSql,
  buildCycleHistoryCasInsertSql,
  buildCycleHistoryCasUpdateSql,
  DEVICE_ACTIVE_GUARD_SQL,
  DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL,
  SQL_CAP_CYCLES_LATEST_BEFORE,
  SQL_CAP_CYCLES_RECENT,
  SQL_CAP_CYCLES_SINGLE,
  SQL_CAP_POINTS_FOR_CYCLE,
  SQL_CONFIG_KV_CAL3_RANGE,
  SQL_CONFIG_KV_CYCLE_HISTORIES,
  SQL_CRON_CYCLE_HISTORIES,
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
  round4,
  roundPositiveCapUsd,
  TIER_PRESETS,
  toUtcIso,
  WINDOW_DURATION_SECONDS,
  WINDOWS,
} from './defaults.js';
import { buildBumpStateVersionStatements } from './state.js';
import { queryCalibrationWindowUsage } from './storage/usageStore.js';
import type {
  AdminCalibrationResponse,
  CalibrationCycleRecord,
  CalibrationPoint,
  CalibrationPriorSource,
  CalibrationWindowDetail,
  CapSource,
  PlanTier,
  PoolId,
  QuotaAnchorItem,
  QuotaWindowRecord,
  WindowType,
} from './types.js';

export const ROLLOVER_SHIFT_MS = 60_000;
export const SETTLE_THROTTLE_MS = 10 * 60 * 1000;
export const FLUSH_SAFETY_MARGIN_MS = 2 * 60 * 1000;
export const CRON_CAL_FINALIZE_CURSOR_KEY = 'cron_cal_finalize_cursor';
export { SATURATED_REMAINING_PCT };

/** Cron retention horizons for formal calibration tables (D9). */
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

/**
 * Resolve the admin-facing `cap_rel_sd` for a quota window row.
 * For pre-migration rows where `cap_rel_sd` is NULL:
 *   - 'preset' -> PRIOR_PRESET_REL_SD (0.50)
 *   - 'auto_median' / legacy 'admin_override' -> PRIOR_CYCLE_REL_SD_5H (0.12) or PRIOR_CYCLE_REL_SD_7D (0.20)
 */
export function resolveWindowCapRelSd(win: {
  window_type?: WindowType;
  cap_rel_sd?: number | null;
  cap_source: CapSource;
}): number {
  if (typeof win.cap_rel_sd === 'number' && Number.isFinite(win.cap_rel_sd) && win.cap_rel_sd > 0) {
    return round4(win.cap_rel_sd);
  }
  if (win.cap_source === 'preset') {
    return PRIOR_PRESET_REL_SD;
  }
  return win.window_type === '5h' ? PRIOR_CYCLE_REL_SD_5H : PRIOR_CYCLE_REL_SD_7D;
}

/**
 * Pick the final non-rebounded, non-saturated anchor for a closing cycle from its ring buffer
 * within a finite horizon, falling back to the window row's last snapshot if the ring was empty.
 * Never uses an infinite horizon.
 */
export function selectFinalNonSaturatedAnchor(
  ring: readonly RingAnchorSample[],
  fallbackWin?: { observed_at: string | null; remaining_pct: number | null } | null,
  afterObservedAtMs?: number,
  settleHorizonMs?: number,
): { observedAtIso: string; remainingPct: number } | null {
  let effectiveHorizonMs: number | null = null;
  if (settleHorizonMs !== undefined) {
    if (!Number.isFinite(settleHorizonMs)) return null;
    effectiveHorizonMs = settleHorizonMs;
  } else {
    let maxObsMs = -Infinity;
    for (const pt of ring) {
      if (Number.isFinite(pt.observed_at_ms) && pt.observed_at_ms > maxObsMs) {
        maxObsMs = pt.observed_at_ms;
      }
    }
    if (Number.isFinite(maxObsMs)) {
      effectiveHorizonMs = maxObsMs;
    }
  }

  if (effectiveHorizonMs !== null) {
    const fromRing = selectLatestSettledAnchor(
      ring,
      effectiveHorizonMs,
      afterObservedAtMs !== undefined ? { afterObservedAtMs } : undefined,
    );
    if (fromRing) {
      return {
        observedAtIso: toUtcIso(fromRing.observed_at_ms),
        remainingPct: fromRing.remaining_pct,
      };
    }
  }

  if (
    afterObservedAtMs === undefined &&
    fallbackWin?.observed_at &&
    typeof fallbackWin.remaining_pct === 'number' &&
    Number.isFinite(fallbackWin.remaining_pct) &&
    fallbackWin.remaining_pct > SATURATED_REMAINING_PCT
  ) {
    const fallbackMs = parseUtcMs(fallbackWin.observed_at);
    if (
      Number.isFinite(fallbackMs) &&
      (settleHorizonMs === undefined || fallbackMs <= settleHorizonMs)
    ) {
      return {
        observedAtIso: fallbackWin.observed_at,
        remainingPct: fallbackWin.remaining_pct,
      };
    }
  }
  return null;
}

/**
 * Return true when an existing persisted trust start is no longer valid under the current
 * group readiness (`groupReadyAtMs`) or manual D8 relearn timestamp.
 */
export function isTrustStartInvalidForReadiness(
  calState: CalV3State | undefined,
  groupReadyAtMs: number | null,
): boolean {
  if (!calState || calState.trust_start_at === null) return false;
  if (groupReadyAtMs === null || !Number.isFinite(groupReadyAtMs)) return true;
  const trustMs = parseUtcMs(calState.trust_start_at);
  if (!Number.isFinite(trustMs)) return true;
  if (trustMs < groupReadyAtMs) return true;
  if (
    calState.manual_reset_at_ms !== null &&
    Number.isFinite(calState.manual_reset_at_ms) &&
    trustMs < calState.manual_reset_at_ms
  ) {
    return true;
  }
  return false;
}

/**
 * Return true when the previously settled post-trust anchor was subsequently evicted by a
 * pre-deduct rebound (a later anchor in the same cycle rebounded higher).
 */
export function wasLastSettledEvictedByRebound(calState: CalV3State | undefined): boolean {
  if (!calState || calState.last_settled_obs_ms === null) return false;
  const inRawRing = calState.ring.some((pt) => pt.observed_at_ms === calState.last_settled_obs_ms);
  if (!inRawRing) return false;
  const valid = filterValidAnchors(calState.ring);
  return !valid.some((pt) => pt.observed_at_ms === calState.last_settled_obs_ms);
}

/**
 * Return true when the anchor no-op dedupe gate MUST NOT skip an incoming anchor because
 * v3 state is missing, awaiting a post-relearn anchor, or group readiness (`groupReadyAtMs`)
 * requires a fresh anchor at/after `max(cycle_start_at, group_ready_at, manual_reset_at_ms)`
 * to establish or move the trust start.
 */
export function needsAnchorForReadiness(
  calState: CalV3State | undefined,
  groupReadyAtMs: number | null,
): boolean {
  if (!calState) return true;
  if (
    calState.manual_reset_at_ms !== null &&
    !calState.ring.some((pt) => pt.observed_at_ms >= calState.manual_reset_at_ms!)
  ) {
    return true;
  }
  if (groupReadyAtMs === null || !Number.isFinite(groupReadyAtMs)) {
    return false;
  }
  const cycleStartMs = calState.cycle_start_at ? parseUtcMs(calState.cycle_start_at) : Number.NaN;
  let floorMs = Number.isFinite(cycleStartMs)
    ? Math.max(cycleStartMs, groupReadyAtMs)
    : groupReadyAtMs;
  if (calState.manual_reset_at_ms !== null && Number.isFinite(calState.manual_reset_at_ms)) {
    floorMs = Math.max(floorMs, calState.manual_reset_at_ms);
  }
  const trustMs = calState.trust_start_at !== null ? parseUtcMs(calState.trust_start_at) : null;
  const trustStillValid = trustMs !== null && Number.isFinite(trustMs) && trustMs >= floorMs;
  if (trustStillValid) return false;

  const valid = filterValidAnchors(calState.ring);
  return !valid.some((pt) => pt.observed_at_ms >= floorMs);
}

/**
 * Return true when `calState` needs settlement: either trust start was invalidated by readiness,
 * the last settled reading was evicted by a rebound, or there is a matured valid non-saturated
 * ring sample (`observed_at_ms <= nowMs - FLUSH_SAFETY_MARGIN_MS`) awaiting trust-start selection
 * or post-trust settlement (ΔP_post >= MIN_DP_POST_PCT) after the 10-minute settle throttle.
 */
export function hasUnsettledRingSample(
  calState: CalV3State | undefined,
  nowMs: number,
  groupReadyAtMs?: number | null,
): boolean {
  if (!calState || !calState.cycle_start_at) return false;
  if (groupReadyAtMs !== undefined && isTrustStartInvalidForReadiness(calState, groupReadyAtMs)) {
    return true;
  }
  if (wasLastSettledEvictedByRebound(calState)) {
    return true;
  }
  if (calState.ring.length === 0) return false;
  if (
    calState.trust_start_at !== null &&
    calState.last_settled_at_ms !== null &&
    nowMs - calState.last_settled_at_ms < SETTLE_THROTTLE_MS
  ) {
    return false;
  }
  const valid = filterValidAnchors(calState.ring);
  if (valid.length === 0) return false;

  const cycleStartMs = parseUtcMs(calState.cycle_start_at);
  if (!Number.isFinite(cycleStartMs)) return false;

  const settleHorizonMs = computeSettleHorizonMs(nowMs);

  if (calState.trust_start_at === null || calState.p_trust_pct === null) {
    if (groupReadyAtMs === null) return false;
    let floorMs = cycleStartMs;
    if (groupReadyAtMs !== undefined && Number.isFinite(groupReadyAtMs)) {
      floorMs = Math.max(floorMs, groupReadyAtMs);
    }
    if (calState.manual_reset_at_ms !== null && Number.isFinite(calState.manual_reset_at_ms)) {
      floorMs = Math.max(floorMs, calState.manual_reset_at_ms);
    }
    return valid.some((pt) => pt.observed_at_ms >= floorMs && pt.observed_at_ms <= settleHorizonMs);
  }

  const trustStartMs = parseUtcMs(calState.trust_start_at);
  if (!Number.isFinite(trustStartMs)) return false;
  let matured: RingAnchorSample | null = null;
  for (let i = valid.length - 1; i >= 0; i--) {
    const pt = valid[i]!;
    if (pt.observed_at_ms <= settleHorizonMs) {
      matured = pt;
      break;
    }
  }
  if (!matured || matured.observed_at_ms <= trustStartMs) return false;
  if (
    calState.last_settled_obs_ms !== null &&
    matured.observed_at_ms <= calState.last_settled_obs_ms
  ) {
    return false;
  }
  const dpPostPct = 100 - matured.remaining_pct - calState.p_trust_pct;
  return dpPostPct >= MIN_DP_POST_PCT;
}

export interface GroupMemberCoverageRow {
  user_id: string;
  status: string;
  joined_at?: string;
}

export interface GroupDeviceHealthRow {
  device_id?: string;
  user_id: string;
  status: 'active' | 'revoked';
  enrolled_at: string;
  last_seen_at: string;
  logs_flushed_until: string;
}

export interface GroupDeviceHealthSnapshot {
  activeMemberIds: Set<string>;
  members: GroupMemberCoverageRow[];
  devices: GroupDeviceHealthRow[];
}

export function toDeviceEnrollRefs(devices: readonly GroupDeviceHealthRow[]): DeviceEnrollRef[] {
  const out: DeviceEnrollRef[] = [];
  for (const d of devices) {
    const enrolledMs = parseUtcMs(d.enrolled_at);
    if (!Number.isFinite(enrolledMs)) continue;
    out.push({
      user_id: d.user_id,
      status: d.status,
      enrolled_at_ms: enrolledMs,
    });
  }
  return out;
}

export async function loadGroupDeviceHealth(
  db: D1Database,
  groupId: string,
): Promise<GroupDeviceHealthSnapshot> {
  const results = await db.batch([
    db.prepare(SQL_GROUP_MEMBERS_COVERAGE).bind(groupId),
    db.prepare(SQL_GROUP_DEVICES_COVERAGE).bind(groupId),
  ]);
  const members = (results[0]?.results ?? []) as GroupMemberCoverageRow[];
  const activeMemberIds = new Set(
    members.filter((m) => m.status === 'active').map((m) => m.user_id),
  );
  const devices = (results[1]?.results ?? []) as GroupDeviceHealthRow[];
  return { activeMemberIds, members, devices };
}

/**
 * Compute the calibration settle horizon `nowMs - FLUSH_SAFETY_MARGIN_MS` (`now - 2m`).
 * Calibration never depends on per-device `logs_flushed_until` watermarks so an idle
 * online member cannot freeze live calibration or rollover finalization.
 */
export function computeSettleHorizonMs(nowMs: number): number {
  return nowMs - FLUSH_SAFETY_MARGIN_MS;
}

/**
 * Resolve the prior cap from the IMMEDIATELY previous cycle located via the cycle ledger (D3/D6).
 * If the immediately previous cycle is awaiting finalization (or has no v3 `cap_cycles` row),
 * returns `capUsd: null` so the caller uses the preset prior (`prior_source: 'preset'`) and
 * NEVER skips back to an older cycle.
 */
export async function resolveImmediatePrevFinalizedCap(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  windowType: WindowType,
  cycleStartIso: string,
  ledgerEntries?: readonly Recorded7dCycle[],
): Promise<{ capUsd: number | null; cycleStartAt: string | null; d1Calls: number }> {
  let d1Calls = 0;
  let entries = ledgerEntries;
  if (entries === undefined) {
    const ledgerKey = windowType === '7d' ? CYCLE_HISTORY_7D_KEY : CYCLE_HISTORY_5H_KEY;
    const row = await db
      .prepare(SQL_Q9_CONFIG_KV_GET)
      .bind(groupId, ledgerKey)
      .first<{ value_json: string }>();
    d1Calls += 1;
    entries =
      windowType === '7d'
        ? parsePool7dCycleLedger(row?.value_json).pools[poolId]
        : parsePool5hCycleLedger(row?.value_json).pools[poolId];
  }

  const prevLedgerEntry = findImmediatePrevLedgerEntry(entries, cycleStartIso);
  if (prevLedgerEntry) {
    const prevStartKey = getCycleEntryStartKey(prevLedgerEntry);
    const prevRow = await db
      .prepare(SQL_CAP_CYCLES_SINGLE)
      .bind(groupId, poolId, windowType, prevStartKey)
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
    return { capUsd: null, cycleStartAt: null, d1Calls };
  }

  // No preceding ledger entry (e.g. direct fixture or pruned ledger): inspect only the single
  // immediately preceding cap_cycles row without skipping an unfinalized one.
  const latestBefore = await db
    .prepare(SQL_CAP_CYCLES_LATEST_BEFORE)
    .bind(groupId, poolId, windowType, cycleStartIso)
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

/**
 * Resolve trust start for an active cycle per D2 & D8:
 * - Persists the first valid settled anchor at/after `max(cycleStartMs, groupReadyAtMs, manualResetAtMs?)`.
 * - Moves it later if readiness moved later (`groupReadyAtMs > trust_start_at`), if a manual D8 relearn
 *   occurred (`manualResetAtMs > trust_start_at`), if the group became unready (`groupReadyAtMs === null`),
 *   or if a later ring sample proved the persisted trust start was a pre-deduct dip.
 */
export function resolveTrustStartForCycle(
  calState: CalV3State,
  cycleStartMs: number,
  groupReadyAtMs: number | null,
  settleHorizonMs: number,
): { trustStart: TrustStartAnchor | null; changed: boolean } {
  if (groupReadyAtMs === null || !Number.isFinite(groupReadyAtMs)) {
    return {
      trustStart: null,
      changed: calState.trust_start_at !== null || calState.p_trust_pct !== null,
    };
  }

  let effectiveFloorMs = Math.max(cycleStartMs, groupReadyAtMs);
  if (calState.manual_reset_at_ms !== null && Number.isFinite(calState.manual_reset_at_ms)) {
    effectiveFloorMs = Math.max(effectiveFloorMs, calState.manual_reset_at_ms);
  }

  if (calState.trust_start_at !== null && calState.p_trust_pct !== null) {
    const existingMs = parseUtcMs(calState.trust_start_at);
    const existingRemPct = Math.max(0, Math.min(100, 100 - calState.p_trust_pct));
    const reboundedLater = calState.ring.some(
      (pt) =>
        pt.observed_at_ms > existingMs &&
        pt.remaining_pct > existingRemPct + REBOUND_FILTER_TOLERANCE_PP,
    );
    if (Number.isFinite(existingMs) && existingMs >= effectiveFloorMs && !reboundedLater) {
      return {
        trustStart: {
          observed_at_ms: existingMs,
          remaining_pct: existingRemPct,
          p_trust_pct: calState.p_trust_pct,
        },
        changed: false,
      };
    }
  }

  const picked = selectTrustStart(calState.ring, cycleStartMs, groupReadyAtMs, settleHorizonMs, {
    manualResetAtMs: calState.manual_reset_at_ms,
  });
  const nextIso = picked ? toUtcIso(picked.observed_at_ms) : null;
  const changed =
    nextIso !== calState.trust_start_at || (picked?.p_trust_pct ?? null) !== calState.p_trust_pct;
  return { trustStart: picked, changed };
}

export function buildClosingMetaFromCalState(
  calState: CalV3State,
  winRow: QuotaWindowRecord,
): ClosingCycleAnchorMeta {
  const validRing = filterValidAnchors(calState.ring);
  const firstValid = validRing.length > 0 ? validRing[0]! : null;
  const trustStartMs =
    calState.trust_start_at !== null ? parseUtcMs(calState.trust_start_at) : undefined;
  const validFallbackWin =
    winRow.observed_at &&
    (!winRow.accounting_started_at || winRow.observed_at >= winRow.accounting_started_at)
      ? winRow
      : null;
  const closingAnchor =
    trustStartMs !== undefined && Number.isFinite(trustStartMs)
      ? selectFinalNonSaturatedAnchor(calState.ring, null, trustStartMs)
      : selectFinalNonSaturatedAnchor(calState.ring, validFallbackWin);

  return {
    prevAccountingStartAt: winRow.accounting_started_at ?? calState.cycle_start_at,
    prevCalCycleStartAt: calState.cycle_start_at ?? winRow.accounting_started_at,
    prevTrustStartAt: calState.trust_start_at,
    prevPTrustPct: calState.p_trust_pct,
    prevFirstObservedAt: firstValid ? toUtcIso(firstValid.observed_at_ms) : null,
    prevFirstRemainingPct: firstValid ? firstValid.remaining_pct : null,
    prevLastObservedAt: closingAnchor?.observedAtIso ?? null,
    prevLastRemainingPct: closingAnchor?.remainingPct ?? null,
    prevManualResetAtMs: calState.manual_reset_at_ms,
  };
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
  calState?: CalV3State;
  windowRecord?: QuotaWindowRecord;
  ledgerJson?: string | null;
}

/**
 * Hot-path official quota anchor ingestion (Calibration v3):
 * Atomically updates `quota_windows`, appends the anchor to `cal3:{pool}:{window}` ring (<= 16 pts),
 * and reconciles `cycle_history_7d` / `cycle_history_5h` on rollover.
 */
export async function processAnchorForWindow(
  db: D1Database,
  groupId: string,
  item: QuotaAnchorItem,
  nowMs: number,
  deviceAuth?: DeviceAuthGuard,
): Promise<AnchorProcessResult> {
  const nowIso = toUtcIso(nowMs);
  const kvKey = cal3KvKey(item.pool_id, item.window_type);
  const ledgerKey = item.window_type === '7d' ? CYCLE_HISTORY_7D_KEY : CYCLE_HISTORY_5H_KEY;
  const { obsMs, obsIso } = normalizeAnchorObservedAt(
    item.observed_at,
    nowMs,
    deviceAuth?.clockSkewMs ?? 0,
  );

  for (let attempt = 0; attempt < 3; attempt++) {
    const [winBatchRes, kvBatchRes, ledgerBatchRes] = await db.batch([
      db.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, item.pool_id, item.window_type),
      db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, kvKey),
      db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, ledgerKey),
    ]);

    const winRow = (winBatchRes?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    const kvRow =
      (kvBatchRes?.results?.[0] as { value_json: string; updated_at: string } | undefined) ?? null;
    const ledgerKvRow =
      (ledgerBatchRes?.results?.[0] as { value_json: string; updated_at: string } | undefined) ??
      null;

    if (!winRow) {
      return {
        updated: false,
        ignoredOutOfOrder: false,
        rolledOver: false,
        accountingStartedChanged: false,
      };
    }

    if (winRow.observed_at !== null && obsIso <= winRow.observed_at) {
      return {
        updated: false,
        ignoredOutOfOrder: true,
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
    const currentCal = deserializeCalV3State(kvRow?.value_json, item.window_type);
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
    }

    let closingMeta: ClosingCycleAnchorMeta | undefined;
    let nextRing: RingAnchorSample[];
    let nextCycleStartAt = currentCal.cycle_start_at;
    let nextCycleEndAt = currentCal.cycle_end_at;
    let nextTrustStartAt = currentCal.trust_start_at;
    let nextPTrustPct = currentCal.p_trust_pct;
    let nextManualResetAtMs = currentCal.manual_reset_at_ms;
    let nextLastSettledAtMs = currentCal.last_settled_at_ms;
    let nextLastSettledObsMs = currentCal.last_settled_obs_ms;

    if (rolledOver) {
      closingMeta = buildClosingMetaFromCalState(currentCal, winRow);
      nextRing = item.reset_at
        ? appendRingSample([], { observed_at_ms: obsMs, remaining_pct: item.remaining_pct })
        : [];
      nextCycleStartAt = item.reset_at ? nextAccountingStartedAt : null;
      nextCycleEndAt = item.reset_at;
      nextTrustStartAt = null;
      nextPTrustPct = null;
      nextManualResetAtMs = null;
      nextLastSettledAtMs = null;
      nextLastSettledObsMs = null;
    } else {
      nextRing = item.reset_at
        ? appendRingSample(currentCal.ring, {
            observed_at_ms: obsMs,
            remaining_pct: item.remaining_pct,
          })
        : currentCal.ring;
      if (nextCycleStartAt === null && nextAccountingStartedAt !== null && item.reset_at !== null) {
        nextCycleStartAt = nextAccountingStartedAt;
      }
      if (item.reset_at !== null) {
        nextCycleEndAt = item.reset_at;
      }
    }

    // Refuse late anchors belonging to an already-finalized cycle (check both ledger and cap_cycles PK).
    const parsedLedger7d =
      item.window_type === '7d' ? parsePool7dCycleLedger(ledgerKvRow?.value_json) : null;
    const parsedLedger5h =
      item.window_type === '5h' ? parsePool5hCycleLedger(ledgerKvRow?.value_json) : null;
    const poolLedgerEntries: Recorded7dCycle[] =
      item.window_type === '7d'
        ? (parsedLedger7d?.pools[item.pool_id] ?? [])
        : (parsedLedger5h?.pools[item.pool_id] ?? []);

    const ledgerTail =
      poolLedgerEntries.length > 0 ? poolLedgerEntries[poolLedgerEntries.length - 1]! : null;
    const ledgerSaysFinalized =
      poolLedgerEntries.some(
        (entry) =>
          entry.cal_finalized === true &&
          nextCycleStartAt !== null &&
          (getCycleEntryStartKey(entry) === nextCycleStartAt ||
            entry.start_at === nextCycleStartAt),
      ) ||
      (!rolledOver &&
        item.reset_at !== null &&
        ledgerTail !== null &&
        ledgerTail.ended_at !== null &&
        ledgerTail.cal_finalized === true &&
        classifyCycleBoundary({
          windowType: item.window_type,
          prevResetAt: ledgerTail.scheduled_end_at,
          nextResetAt: item.reset_at,
          observedAtMs: obsMs,
        }) !== 'new_cycle');
    if (ledgerSaysFinalized) {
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
        .bind(groupId, item.pool_id, item.window_type, nextCycleStartAt)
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

    const nextCalState: CalV3State = {
      ...currentCal,
      rev: prevCalRev + 1,
      cycle_start_at: nextCycleStartAt,
      cycle_end_at: nextCycleEndAt,
      trust_start_at: nextTrustStartAt,
      p_trust_pct: nextPTrustPct,
      manual_reset_at_ms: nextManualResetAtMs,
      last_settled_at_ms: nextLastSettledAtMs,
      last_settled_obs_ms: nextLastSettledObsMs,
      ring: nextRing,
      fin_token: null,
    };
    const calJson = serializeCalV3State(nextCalState);

    let nextLedgerJson: string | null = null;
    const hadLedgerRow = ledgerKvRow !== null;
    let prevLedgerRev = 0;

    if (item.window_type === '7d') {
      const parsedLedger = parsedLedger7d!;
      prevLedgerRev = parsedLedger.rev ?? 0;
      const reconciled = reconcilePool7dCycleLedger(parsedLedger.pools[item.pool_id], {
        prevResetAt: winRow.reset_at,
        prevRemainingPct: winRow.remaining_pct,
        nextResetAt: item.reset_at,
        nextRemainingPct: item.remaining_pct,
        observedAtIso: obsIso,
        nowMs,
        ...closingMeta,
      });
      if (reconciled.changed) {
        const nextLedger: Pool7dCycleLedger = {
          version: 1,
          rev: prevLedgerRev + 1,
          pools: {
            ...parsedLedger.pools,
            [item.pool_id]: reconciled.next,
          },
        };
        nextLedgerJson = JSON.stringify(nextLedger);
      }
    } else {
      const parsedLedger = parsedLedger5h!;
      prevLedgerRev = parsedLedger.rev ?? 0;
      const reconciled = reconcilePool5hCycleLedger(parsedLedger.pools[item.pool_id], {
        prevResetAt: winRow.reset_at,
        prevRemainingPct: winRow.remaining_pct,
        nextResetAt: item.reset_at,
        nextRemainingPct: item.remaining_pct,
        observedAtIso: obsIso,
        nowMs,
        ...closingMeta,
      });
      if (reconciled.changed) {
        const nextLedger: Pool5hCycleLedger = {
          version: 1,
          rev: prevLedgerRev + 1,
          pools: {
            ...parsedLedger.pools,
            [item.pool_id]: reconciled.next,
          },
        };
        nextLedgerJson = JSON.stringify(nextLedger);
      }
    }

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
                WHERE group_id = ? AND key = ? AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
              )`
          : ` AND NOT EXISTS (
                SELECT 1 FROM config_kv
                WHERE group_id = ? AND key = ?
              )`
        : '';
    const ledgerGuardBinds =
      nextLedgerJson !== null
        ? hadLedgerRow
          ? [groupId, ledgerKey, prevLedgerRev]
          : [groupId, ledgerKey]
        : [];

    if (deviceAuth) {
      if (deviceAuth.logsFlushedUntil) {
        statements.push(
          db
            .prepare(
              `UPDATE devices
               SET last_seen_at = CASE WHEN ? > last_seen_at THEN ? ELSE last_seen_at END,
                   logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END
               WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
            )
            .bind(
              nowIso,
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
            .prepare(
              `UPDATE devices
               SET last_seen_at = CASE WHEN ? > last_seen_at THEN ? ELSE last_seen_at END
               WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
            )
            .bind(nowIso, nowIso, groupId, deviceAuth.deviceId, deviceAuth.tokenHash),
        );
      }
    }

    const winStmtIdx = statements.length;
    statements.push(
      db
        .prepare(
          `UPDATE quota_windows
           SET remaining_pct = ?, reset_at = ?, accounting_started_at = ?, source = ?, observed_at = ?, updated_at = ?
           WHERE group_id = ? AND pool_id = ? AND window_type = ?
             AND (observed_at IS NULL OR observed_at < ?)${calGuardSql}${ledgerGuardSql}${deviceExistsSql}`,
        )
        .bind(
          item.remaining_pct,
          item.reset_at,
          nextAccountingStartedAt,
          item.source,
          obsIso,
          nowIso,
          groupId,
          item.pool_id,
          item.window_type,
          obsIso,
          ...calGuardBinds,
          ...ledgerGuardBinds,
          ...deviceExistsBinds,
        ),
    );

    if (hadKvRow) {
      statements.push(
        db
          .prepare(
            `UPDATE config_kv
             SET value_json = ?, updated_at = ?
             WHERE group_id = ? AND key = ?
               AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
               AND EXISTS (
                 SELECT 1 FROM quota_windows
                 WHERE group_id = ? AND pool_id = ? AND window_type = ? AND observed_at = ?
               )${deviceExistsSql}`,
          )
          .bind(
            calJson,
            nowIso,
            groupId,
            kvKey,
            prevCalRev,
            groupId,
            item.pool_id,
            item.window_type,
            obsIso,
            ...deviceExistsBinds,
          ),
      );
    } else {
      statements.push(
        db
          .prepare(
            `INSERT INTO config_kv (group_id, key, value_json, updated_at)
             SELECT ?, ?, ?, ?
             FROM (SELECT 1)
             WHERE EXISTS (
               SELECT 1 FROM quota_windows
               WHERE group_id = ? AND pool_id = ? AND window_type = ? AND observed_at = ?
             )${deviceExistsSql}
             ON CONFLICT(group_id, key) DO NOTHING`,
          )
          .bind(
            groupId,
            kvKey,
            calJson,
            nowIso,
            groupId,
            item.pool_id,
            item.window_type,
            obsIso,
            ...deviceExistsBinds,
          ),
      );
    }

    if (nextLedgerJson !== null) {
      const updateSql =
        item.window_type === '7d'
          ? buildCycleHistoryCasUpdateSql(deviceExistsSql)
          : buildCycleHistory5hCasUpdateSql(deviceExistsSql);
      const insertSql =
        item.window_type === '7d'
          ? buildCycleHistoryCasInsertSql(deviceExistsSql)
          : buildCycleHistory5hCasInsertSql(deviceExistsSql);

      if (hadLedgerRow) {
        statements.push(
          db
            .prepare(updateSql)
            .bind(
              nextLedgerJson,
              nowIso,
              groupId,
              prevLedgerRev,
              groupId,
              item.pool_id,
              obsIso,
              ...deviceExistsBinds,
            ),
        );
      } else {
        statements.push(
          db
            .prepare(insertSql)
            .bind(nextLedgerJson, nowIso, groupId, item.pool_id, obsIso, ...deviceExistsBinds),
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

    if ((batchRes[winStmtIdx]?.meta?.changes ?? 0) === 0) {
      const latest = await db
        .prepare(
          `SELECT observed_at FROM quota_windows WHERE group_id = ? AND pool_id = ? AND window_type = ?`,
        )
        .bind(groupId, item.pool_id, item.window_type)
        .first<{ observed_at: string | null }>();
      if (latest?.observed_at && obsIso <= latest.observed_at) {
        return {
          updated: false,
          ignoredOutOfOrder: true,
          rolledOver: false,
          accountingStartedChanged: false,
        };
      }
      continue;
    }

    const updatedWin: QuotaWindowRecord = {
      ...winRow,
      remaining_pct: item.remaining_pct,
      reset_at: item.reset_at,
      accounting_started_at: nextAccountingStartedAt,
      source: item.source,
      observed_at: obsIso,
    };

    return {
      updated: true,
      ignoredOutOfOrder: false,
      rolledOver,
      accountingStartedChanged: nextAccountingStartedAt !== winRow.accounting_started_at,
      resetAtChanged: item.reset_at !== winRow.reset_at,
      cycleHistoryChanged: nextLedgerJson !== null,
      calState: nextCalState,
      windowRecord: updatedWin,
      ...(nextLedgerJson !== null ? { ledgerJson: nextLedgerJson } : {}),
    };
  }

  return {
    updated: false,
    ignoredOutOfOrder: true,
    rolledOver: false,
    accountingStartedChanged: false,
  };
}

export interface SettleWindowOptions {
  calState?: CalV3State;
  health?: GroupDeviceHealthSnapshot;
  planTier?: PlanTier;
  windowRecord?: QuotaWindowRecord;
  ledgerEntries?: readonly Recorded7dCycle[];
}

export interface SettleWindowResult {
  settled: boolean;
  capUpdated: boolean;
  trustStartChanged: boolean;
  reverted?: boolean;
  d1Calls?: number;
  calState?: CalV3State;
  capUsd?: number;
  capRelSd?: number;
}

/**
 * Throttled Calibration v3 settle-on-flush for a single (pool, window):
 * - Throttled to <= 1 post-trust settlement per (pool, window) per 10 minutes
 *   (bypassed immediately when readiness invalidates trust start, rebound evicts the settled
 *   observation, or the immediately previous cycle just finalized)
 * - Computes group readiness (`computeGroupReadyAt`) and trust start (`selectTrustStart`)
 * - Moves trust start later if readiness moves later or D8 relearn was triggered
 * - Recomputes estimate from scratch via `cyclePrior` + `estimateCycle` on `(U_post, ΔP_post)`
 * - Evaluates stateless D6 deviation alert (`evaluateDeviation`) & D7 gaps (`computeGapBreakdown`)
 * - Atomically writes `quota_windows`, live `cap_cycles` row (`finalized_at IS NULL`),
 *   bucketed `cap_points` row (7d -> 1h, 5h -> 10m), and internal `cal3:*` state.
 */
export async function settleWindowCalibration(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  windowType: WindowType,
  nowMs: number,
  opts?: SettleWindowOptions,
): Promise<SettleWindowResult> {
  const nowIso = toUtcIso(nowMs);
  const kvKey = cal3KvKey(poolId, windowType);
  let d1Calls = 0;

  let calState = opts?.calState;
  let winRow = opts?.windowRecord;
  let planTier = opts?.planTier;

  if (!calState || !winRow || !planTier) {
    const fetchStmts: D1PreparedStatement[] = [];
    const winIdx = !winRow ? fetchStmts.length : -1;
    if (!winRow) {
      fetchStmts.push(db.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, windowType));
    }
    const kvIdx = !calState ? fetchStmts.length : -1;
    if (!calState) {
      fetchStmts.push(db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, kvKey));
    }
    const grpIdx = !planTier ? fetchStmts.length : -1;
    if (!planTier) {
      fetchStmts.push(db.prepare(`SELECT plan_tier FROM groups WHERE group_id = ?`).bind(groupId));
    }
    const batchRes = await db.batch(fetchStmts);
    d1Calls += fetchStmts.length;
    if (winIdx >= 0) {
      winRow = (batchRes[winIdx]?.results?.[0] as QuotaWindowRecord | undefined) ?? undefined;
    }
    if (kvIdx >= 0) {
      const kvRow = (batchRes[kvIdx]?.results?.[0] as { value_json: string } | undefined) ?? null;
      if (!kvRow) {
        return { settled: false, capUpdated: false, trustStartChanged: false, d1Calls };
      }
      calState = deserializeCalV3State(kvRow.value_json, windowType);
    }
    if (grpIdx >= 0) {
      const gRow = batchRes[grpIdx]?.results?.[0] as { plan_tier?: string } | undefined;
      planTier = normalizePlanTier(gRow?.plan_tier);
    }
  }

  if (!calState || !winRow || calState.ring.length === 0 || !calState.cycle_start_at) {
    return { settled: false, capUpdated: false, trustStartChanged: false, calState, d1Calls };
  }

  const cycleStartIso = calState.cycle_start_at;
  const cycleStartMs = parseUtcMs(cycleStartIso);
  if (!Number.isFinite(cycleStartMs)) {
    return { settled: false, capUpdated: false, trustStartChanged: false, calState, d1Calls };
  }
  const cycleEndIso = calState.cycle_end_at ?? winRow.reset_at;
  const presetCapUsd = TIER_PRESETS[planTier ?? 'ultra_5x'][poolId][windowType];

  const health = opts?.health
    ? opts.health
    : await loadGroupDeviceHealth(db, groupId).then((h) => {
        d1Calls += 2;
        return h;
      });

  const ready = computeGroupReadyAt(health.members, toDeviceEnrollRefs(health.devices));
  const trustInvalidForReadiness = isTrustStartInvalidForReadiness(
    calState,
    ready.group_ready_at_ms,
  );
  const reboundEvicted = wasLastSettledEvictedByRebound(calState);

  if (
    !trustInvalidForReadiness &&
    !reboundEvicted &&
    calState.trust_start_at !== null &&
    calState.last_settled_at_ms !== null &&
    nowMs - calState.last_settled_at_ms < SETTLE_THROTTLE_MS
  ) {
    return { settled: false, capUpdated: false, trustStartChanged: false, calState, d1Calls };
  }

  let existingCycleRow: CapCycleDbRow | undefined;
  let prevFinalCapUsd: number | null;
  if (opts?.ledgerEntries !== undefined) {
    const prevLedgerEntry = findImmediatePrevLedgerEntry(opts.ledgerEntries, cycleStartIso);
    const prevLookupStmt = prevLedgerEntry
      ? db
          .prepare(SQL_CAP_CYCLES_SINGLE)
          .bind(groupId, poolId, windowType, getCycleEntryStartKey(prevLedgerEntry))
      : db.prepare(SQL_CAP_CYCLES_LATEST_BEFORE).bind(groupId, poolId, windowType, cycleStartIso);
    const [existingRes, prevRes] = await db.batch([
      db.prepare(SQL_CAP_CYCLES_SINGLE).bind(groupId, poolId, windowType, cycleStartIso),
      prevLookupStmt,
    ]);
    d1Calls += 2;
    existingCycleRow = (existingRes?.results?.[0] as CapCycleDbRow | undefined) ?? undefined;
    const prevRow = prevRes?.results?.[0] as
      | { cap_usd?: number; finalized_at?: string | null }
      | undefined;
    prevFinalCapUsd =
      prevRow &&
      prevRow.finalized_at !== null &&
      prevRow.finalized_at !== undefined &&
      typeof prevRow.cap_usd === 'number' &&
      prevRow.cap_usd > 0
        ? prevRow.cap_usd
        : null;
  } else {
    const [existingRow, prevFinalRes] = await Promise.all([
      db
        .prepare(SQL_CAP_CYCLES_SINGLE)
        .bind(groupId, poolId, windowType, cycleStartIso)
        .first<CapCycleDbRow>()
        .then((r) => {
          d1Calls += 1;
          return r ?? undefined;
        }),
      resolveImmediatePrevFinalizedCap(db, groupId, poolId, windowType, cycleStartIso),
    ]);
    d1Calls += prevFinalRes.d1Calls;
    existingCycleRow = existingRow;
    prevFinalCapUsd = prevFinalRes.capUsd;
  }

  // Never modify or re-open an already-finalized cycle.
  if (existingCycleRow && existingCycleRow.finalized_at !== null) {
    return { settled: false, capUpdated: false, trustStartChanged: false, calState, d1Calls };
  }

  const prior = cyclePrior(prevFinalCapUsd, presetCapUsd, windowType);
  const priorSource: CalibrationPriorSource = prevFinalCapUsd !== null ? 'prev_cycle' : 'preset';
  const priorChanged =
    existingCycleRow !== undefined &&
    (existingCycleRow.prior_source !== priorSource ||
      Math.abs(existingCycleRow.prior_cap_usd - prior.cap_usd) > 1e-6);

  const latestRing = calState.ring[calState.ring.length - 1]!;
  const pNowPct = Math.max(0, Math.min(100, 100 - latestRing.remaining_pct));
  const pointAt = bucketCapPointAt(Math.max(cycleStartMs, nowMs), windowType);

  let trustStart: TrustStartAnchor | null = null;
  let trustStartChanged = false;
  let nextDelta = calState.delta;
  let est = prior;
  let uPostSettled = 0;
  let dpPostPct = 0;
  let preTrustGapPct: number | null = null;
  let syncingPct: number | null = null;
  let alertActive = false;
  let deviationPct: number | null = null;
  let nextLastSettledAtMs = calState.last_settled_at_ms;
  let nextLastSettledObsMs = calState.last_settled_obs_ms;
  let learnedFromPostTrust = false;
  let reverted = false;

  if (ready.group_ready_at_ms === null) {
    // Group not ready (active member without active device): clear trust start, hold prior.
    trustStartChanged = calState.trust_start_at !== null || calState.p_trust_pct !== null;
    if (trustStartChanged || calState.last_settled_obs_ms !== null) {
      reverted = true;
    }
    nextLastSettledObsMs = null;
    const needsWindowReset =
      Math.abs(winRow.cap_usd - prior.cap_usd) > 1e-6 ||
      Math.abs(resolveWindowCapRelSd(winRow) - prior.rel_sd) > 1e-4;
    const throttledUnready =
      calState.last_settled_at_ms !== null &&
      nowMs - calState.last_settled_at_ms < SETTLE_THROTTLE_MS;
    if (!trustStartChanged && !needsWindowReset && !priorChanged && throttledUnready) {
      return { settled: false, capUpdated: false, trustStartChanged: false, calState, d1Calls };
    }
    // Throttle repeated unready point writes to 10 minutes; cleared immediately once group becomes ready.
    nextLastSettledAtMs = nowMs;
  } else {
    const settleHorizonMs = computeSettleHorizonMs(nowMs);

    const resolved = resolveTrustStartForCycle(
      calState,
      cycleStartMs,
      ready.group_ready_at_ms,
      settleHorizonMs,
    );
    trustStart = resolved.trustStart;
    trustStartChanged = resolved.changed;

    if (trustStart === null) {
      // Waiting for the first valid anchor at/after max(cycleStart, groupReadyAt, manualReset) to mature (now - 2m).
      if (!trustStartChanged && !priorChanged && calState.last_settled_obs_ms === null) {
        return { settled: false, capUpdated: false, trustStartChanged: false, calState, d1Calls };
      }
      // Trust start just moved later (invalidated) and no new anchor settled yet: revert to prior, don't throttle.
      reverted = trustStartChanged || calState.last_settled_obs_ms !== null;
      nextLastSettledAtMs = null;
      nextLastSettledObsMs = null;
    } else {
      const trustStartIso = toUtcIso(trustStart.observed_at_ms);
      const settled = selectLatestSettledAnchor(calState.ring, settleHorizonMs, {
        afterObservedAtMs: trustStart.observed_at_ms,
      });

      const candidateDpPost = settled
        ? Math.max(0, trustStart.remaining_pct - settled.remaining_pct)
        : 0;
      const prevSettledInvalidated =
        calState.last_settled_obs_ms !== null &&
        (settled === null || candidateDpPost < MIN_DP_POST_PCT);

      if (
        !trustStartChanged &&
        !prevSettledInvalidated &&
        !priorChanged &&
        (settled === null || candidateDpPost < MIN_DP_POST_PCT)
      ) {
        return { settled: false, capUpdated: false, trustStartChanged: false, calState, d1Calls };
      }

      if (prevSettledInvalidated) {
        reverted = true;
      }

      const settledIso = settled ? toUtcIso(settled.observed_at_ms) : null;
      const usage = await queryCalibrationWindowUsage(db, groupId, poolId, {
        cycleStartIso,
        trustStartIso,
        settledIso,
        receivedEndIso: nowIso,
      });
      d1Calls += usage.d1_calls;

      uPostSettled = settled ? usage.u_post_settled_usd : 0;
      dpPostPct = candidateDpPost;

      if (settled && dpPostPct >= MIN_DP_POST_PCT && uPostSettled > 0) {
        nextDelta = updateDelta(
          calState.delta,
          {
            cycleId: `${cycleStartIso}@${trustStartIso}`,
            usedPct: dpPostPct,
            cumulativeUsd: uPostSettled,
            observedAtMs: settled.observed_at_ms,
          },
          windowType,
        );
      }

      est = estimateCycle(
        prior,
        settled
          ? {
              u_post_usd: uPostSettled,
              dp_post_pct: dpPostPct,
              delta_pp: nextDelta.est_pp,
            }
          : null,
      );
      learnedFromPostTrust = settled !== null && dpPostPct >= MIN_DP_POST_PCT && uPostSettled > 0;

      const devEval = evaluateDeviation(est, prevFinalCapUsd, dpPostPct);
      alertActive = devEval.active;
      deviationPct = devEval.deviation_pct;

      const dpNowPct = Math.max(0, pNowPct - trustStart.p_trust_pct);
      const gap = computeGapBreakdown({
        p_trust_pct: trustStart.p_trust_pct,
        u_pre_usd: usage.u_pre_usd,
        dp_now_pct: dpNowPct,
        u_post_received_usd: usage.u_post_received_usd,
        cap_usd: est.cap_usd,
      });
      preTrustGapPct = gap.pre_trust_gap_pct;
      syncingPct = gap.syncing_pct;

      if (learnedFromPostTrust && settled) {
        nextLastSettledAtMs = nowMs;
        nextLastSettledObsMs = settled.observed_at_ms;
      } else {
        // Observation not valid / reverted / trust start just established -> clear throttle so retry runs once horizon advances.
        nextLastSettledAtMs = null;
        nextLastSettledObsMs = null;
      }
    }
  }

  const prevRev = calState.rev;
  const nextTrustStartIso = trustStart ? toUtcIso(trustStart.observed_at_ms) : null;
  const nextPTrustPct = trustStart ? trustStart.p_trust_pct : null;
  const nextCapSource: CapSource =
    learnedFromPostTrust || priorSource === 'prev_cycle' ? 'auto_median' : 'preset';

  const nextCalState: CalV3State = {
    ...calState,
    rev: prevRev + 1,
    delta: nextDelta,
    trust_start_at: nextTrustStartIso,
    p_trust_pct: nextPTrustPct,
    prev_final_cap_usd: prevFinalCapUsd,
    last_settled_at_ms: nextLastSettledAtMs,
    last_settled_obs_ms: nextLastSettledObsMs,
    fin_token: null,
  };

  const calCasGuard = ` AND EXISTS (
    SELECT 1 FROM config_kv
    WHERE group_id = ? AND key = ?
      AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
  ) AND NOT EXISTS (
    SELECT 1 FROM cap_cycles
    WHERE group_id = ? AND pool_id = ? AND window_type = ? AND cycle_start_at = ?
      AND finalized_at IS NOT NULL
  )`;
  const calCasBinds = [groupId, kvKey, prevRev, groupId, poolId, windowType, cycleStartIso];

  const capNeedsWindowUpdate =
    Math.abs(est.cap_usd - winRow.cap_usd) > 1e-6 ||
    Math.abs(est.rel_sd - resolveWindowCapRelSd(winRow)) > 1e-4 ||
    nextCapSource !== winRow.cap_source;

  const stmts: D1PreparedStatement[] = [];
  let winUpdateIdx = -1;
  if (capNeedsWindowUpdate) {
    winUpdateIdx = stmts.length;
    stmts.push(
      db
        .prepare(
          `UPDATE quota_windows
           SET cap_usd = ?, cap_rel_sd = ?, cap_source = ?, updated_at = ?
           WHERE group_id = ? AND pool_id = ? AND window_type = ?${calCasGuard}`,
        )
        .bind(
          est.cap_usd,
          est.rel_sd,
          nextCapSource,
          nowIso,
          groupId,
          poolId,
          windowType,
          ...calCasBinds,
        ),
    );
  }

  // Upsert live cap_cycles row (finalized_at = NULL; SQL also enforces WHERE finalized_at IS NULL)
  stmts.push(
    db
      .prepare(buildCapCycleUpsertWithGuardSql(calCasGuard))
      .bind(
        poolId,
        windowType,
        cycleStartIso,
        cycleEndIso,
        nextTrustStartIso,
        nextPTrustPct,
        prior.cap_usd,
        prior.rel_sd,
        priorSource,
        est.cap_usd,
        est.rel_sd,
        uPostSettled,
        dpPostPct,
        preTrustGapPct,
        deviationPct,
        null,
        nowIso,
        groupId,
        ...calCasBinds,
      ),
  );

  // Upsert bucketed cap_points row (latest value per bucket)
  stmts.push(
    db
      .prepare(buildCapPointUpsertWithGuardSql(calCasGuard))
      .bind(
        poolId,
        windowType,
        cycleStartIso,
        pointAt,
        est.cap_usd,
        est.rel_sd,
        pNowPct,
        dpPostPct,
        uPostSettled,
        syncingPct,
        preTrustGapPct,
        alertActive ? 1 : 0,
        ready.not_joined_count,
        groupId,
        ...calCasBinds,
      ),
  );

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
             WHERE group_id = ? AND pool_id = ? AND window_type = ? AND cycle_start_at = ?
               AND finalized_at IS NOT NULL
           )`,
      )
      .bind(
        serializeCalV3State(nextCalState),
        nowIso,
        groupId,
        kvKey,
        prevRev,
        groupId,
        poolId,
        windowType,
        cycleStartIso,
      ),
  );

  const batchRes = await db.batch(stmts);
  d1Calls += stmts.length;
  const kvChanged = (batchRes[kvUpdateIdx]?.meta?.changes ?? 0) > 0;
  if (!kvChanged) {
    return { settled: false, capUpdated: false, trustStartChanged: false, calState, d1Calls };
  }
  const winChanged = winUpdateIdx >= 0 && (batchRes[winUpdateIdx]?.meta?.changes ?? 0) > 0;

  return {
    settled: learnedFromPostTrust,
    capUpdated: winChanged,
    trustStartChanged,
    reverted,
    d1Calls,
    calState: nextCalState,
    capUsd: est.cap_usd,
    capRelSd: est.rel_sd,
  };
}

interface PendingClosedCycleCandidate {
  poolId: PoolId;
  windowType: WindowType;
  entryIndex: number;
  entry: Recorded7dCycle | Recorded5hCycle;
  isExpiredActive: boolean;
}

function isLegacyPreV3EndedEntry(entry: Recorded7dCycle | Recorded5hCycle): boolean {
  return (
    entry.ended_at !== null &&
    entry.cal_finalized === undefined &&
    !entry.cal_cycle_start_at &&
    !entry.trust_start_at &&
    !entry.first_observed_at &&
    !entry.last_observed_at
  );
}

function findEligibleCyclesInLedger(
  windowType: WindowType,
  pools: Record<PoolId, Array<Recorded7dCycle | Recorded5hCycle>>,
  nowMs: number,
): PendingClosedCycleCandidate[] {
  const out: PendingClosedCycleCandidate[] = [];
  for (const poolId of POOLS) {
    const entries = pools[poolId] ?? [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.cal_finalized === true) continue;
      if (isLegacyPreV3EndedEntry(entry)) continue;
      if (entry.ended_at !== null) {
        const endMs = parseUtcMs(entry.ended_at);
        if (Number.isFinite(endMs) && endMs <= nowMs) {
          out.push({
            poolId,
            windowType,
            entryIndex: i,
            entry,
            isExpiredActive: false,
          });
        }
      } else {
        const schedMs = parseUtcMs(entry.scheduled_end_at);
        if (Number.isFinite(schedMs) && schedMs <= nowMs) {
          out.push({
            poolId,
            windowType,
            entryIndex: i,
            entry,
            isExpiredActive: true,
          });
        }
      }
    }
  }
  return out;
}

/**
 * Return true if the group's 5h or 7d cycle ledgers contain any ended/expired v3 cycle
 * still awaiting finalization.
 */
export function hasPendingFinalizeCyclesInLedgers(
  ledger7dJson: string | null | undefined,
  ledger5hJson: string | null | undefined,
  nowMs: number,
): boolean {
  const l7 = parsePool7dCycleLedger(ledger7dJson);
  if (findEligibleCyclesInLedger('7d', l7.pools, nowMs).length > 0) return true;
  const l5 = parsePool5hCycleLedger(ledger5hJson);
  return findEligibleCyclesInLedger('5h', l5.pools, nowMs).length > 0;
}

export interface FinalizeGroupCyclesResult {
  finalizedCount: number;
  closedCount?: number;
  d1Calls: number;
  updatedCalStates?: Map<string, CalV3State>;
  updatedWindows?: Map<string, QuotaWindowRecord>;
  updatedLedgers?: { ledger7d: Pool7dCycleLedger; ledger5h: Pool5hCycleLedger };
  health?: GroupDeviceHealthSnapshot;
}

/**
 * Scheme B immediate finalization of closed (rolled-over) or expired v3 cycles:
 * - Zero waiting for device watermarks and zero 24h grace period.
 * - Primary path: when the closing cycle already has a live `cap_cycles` row (`finalized_at IS NULL`)
 *   that either learned from post-trust usage (`p_post_pct >= MIN_DP_POST_PCT && u_post_usd > 0`) or
 *   carried a `prev_cycle` prior, directly stamp `finalized_at = nowIso` with 0 extra usage queries.
 * - Fallback path: if a cycle rolled over/expired before any live settle wrote a learned row,
 *   perform a one-shot usage query up to its non-saturated closing anchor (`<= now - 2m`) when
 *   valid v3 trust data exists; leave legacy pre-v3 cycles untouched and never fabricate preset rows.
 * - Immediately propagates the finalized cap as `prev_final_cap_usd` and updates `quota_windows`
 *   (widened via `cyclePrior`) whenever the following active cycle has not yet learned.
 */
export async function finalizePendingClosedCyclesForGroup(
  db: D1Database,
  groupId: string,
  nowMs: number,
  opts?: {
    maxCycles?: number;
    maxD1Calls?: number;
    prefetchedLedgers?: { ledger7dJson?: string | null; ledger5hJson?: string | null };
    health?: GroupDeviceHealthSnapshot;
    planTier?: PlanTier;
    skipStateVersionBump?: boolean;
  },
): Promise<FinalizeGroupCyclesResult> {
  const nowIso = toUtcIso(nowMs);
  const maxCycles = opts?.maxCycles ?? 4;
  const maxD1Calls = opts?.maxD1Calls ?? 30;
  let d1Calls = 0;

  let ledger7dJson = opts?.prefetchedLedgers?.ledger7dJson;
  let ledger5hJson = opts?.prefetchedLedgers?.ledger5hJson;

  if (ledger7dJson === undefined && ledger5hJson === undefined) {
    if (d1Calls + 2 > maxD1Calls) return { finalizedCount: 0, d1Calls };
    const [r7, r5] = await db.batch([
      db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, CYCLE_HISTORY_7D_KEY),
      db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, CYCLE_HISTORY_5H_KEY),
    ]);
    d1Calls += 2;
    ledger7dJson = (r7?.results?.[0] as { value_json?: string } | undefined)?.value_json ?? null;
    ledger5hJson = (r5?.results?.[0] as { value_json?: string } | undefined)?.value_json ?? null;
  }

  let ledger7d = parsePool7dCycleLedger(ledger7dJson);
  let ledger5h = parsePool5hCycleLedger(ledger5hJson);

  const candidates = [
    ...findEligibleCyclesInLedger('5h', ledger5h.pools, nowMs),
    ...findEligibleCyclesInLedger('7d', ledger7d.pools, nowMs),
  ].slice(0, maxCycles);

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
    db.prepare(SQL_CONFIG_KV_CAL3_RANGE).bind(groupId),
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

  const calMap = new Map<string, CalV3State>();
  const hadCalRow = new Map<string, boolean>();
  for (const poolId of POOLS) {
    for (const winType of WINDOWS) {
      const key = cal3KvKey(poolId, winType);
      const raw = calRawMap.get(key);
      hadCalRow.set(key, raw !== undefined);
      calMap.set(key, deserializeCalV3State(raw, winType));
    }
  }

  let finalizedCount = 0;
  let closedCount = 0;
  const staleLedgerKeys = new Set<string>();
  const bumpReserve = opts?.skipStateVersionBump ? 0 : 2;
  const cycleBudgetLimit = maxD1Calls - bumpReserve;
  const settleHorizonMs = computeSettleHorizonMs(nowMs);

  for (const cand of candidates) {
    const { poolId, windowType, entryIndex, isExpiredActive } = cand;
    const ledgerKey = windowType === '7d' ? CYCLE_HISTORY_7D_KEY : CYCLE_HISTORY_5H_KEY;
    if (staleLedgerKeys.has(ledgerKey)) continue;

    // Primary path per cycle needs: 1 (existing cap_cycles lookup) + up to 4 (atomic writes) = 5 calls.
    if (d1Calls + 5 > cycleBudgetLimit) break;

    const winKey = `${poolId}:${windowType}`;
    const kvKey = cal3KvKey(poolId, windowType);
    const winRow = winMap.get(winKey);
    const calState = calMap.get(kvKey);
    if (!winRow || !calState) continue;

    const poolLedger = windowType === '7d' ? ledger7d.pools[poolId] : ledger5h.pools[poolId];
    const entry = poolLedger[entryIndex];
    if (!entry || entry.cal_finalized === true) continue;

    const nextEntry: Recorded7dCycle = { ...entry };
    const cycleStartIso =
      nextEntry.cal_cycle_start_at ??
      (isExpiredActive ? calState.cycle_start_at : null) ??
      nextEntry.accounting_start_at ??
      nextEntry.start_at;
    const cycleEndIso = nextEntry.ended_at ?? nextEntry.scheduled_end_at;
    const cycleStartMs = parseUtcMs(cycleStartIso);
    const cycleEndMs = parseUtcMs(cycleEndIso);
    if (!Number.isFinite(cycleStartMs) || !Number.isFinite(cycleEndMs)) continue;

    const presetCapUsd = TIER_PRESETS[planTier][poolId][windowType];

    // Fetch existing cap_cycles row for this cycle (1 call)
    const existingCycleRow =
      (await db
        .prepare(SQL_CAP_CYCLES_SINGLE)
        .bind(groupId, poolId, windowType, cycleStartIso)
        .first<CapCycleDbRow>()) ?? undefined;
    d1Calls += 1;

    const isAlreadyFinalized =
      existingCycleRow !== undefined && existingCycleRow.finalized_at !== null;
    const isPrimaryPath =
      existingCycleRow !== undefined &&
      existingCycleRow.finalized_at === null &&
      ((existingCycleRow.p_post_pct >= MIN_DP_POST_PCT && existingCycleRow.u_post_usd > 0) ||
        existingCycleRow.prior_source === 'prev_cycle');

    let clearRingAndCycle = false;
    let stampExistingCapCycle = false;
    let upsertFinalCapCycle = false;
    let hasFinalizedCap = false;
    let finalCapUsd = presetCapUsd;

    // Fallback-only fields for full cap_cycles upsert
    let fallbackTrustStartIso: string | null = null;
    let fallbackPTrustPct: number | null = null;
    let fallbackPriorCapUsd = presetCapUsd;
    let fallbackPriorRelSd = PRIOR_PRESET_REL_SD;
    let fallbackPriorSource: CalibrationPriorSource = 'preset';
    let fallbackFinalRelSd = PRIOR_PRESET_REL_SD;
    let fallbackUPostUsd = 0;
    let fallbackDpPostPct = 0;
    let fallbackPreTrustGapPct: number | null = null;
    let fallbackDeviationPct: number | null = null;

    if (isAlreadyFinalized) {
      finalCapUsd = existingCycleRow.cap_usd;
      hasFinalizedCap = Number.isFinite(finalCapUsd) && finalCapUsd > 0;
      if (isExpiredActive) {
        nextEntry.ended_at = nextEntry.scheduled_end_at;
        nextEntry.end_reason = 'expired';
        nextEntry.cal_cycle_start_at = cycleStartIso;
        clearRingAndCycle = true;
      }
      nextEntry.cal_finalized = true;
    } else if (isPrimaryPath) {
      // Primary path (99.9% of rollovers): stamp finalized_at directly on the existing live row
      // with 0 extra usage queries, freezing the exact last live estimate the admin saw.
      finalCapUsd = existingCycleRow.cap_usd;
      stampExistingCapCycle = true;
      hasFinalizedCap = true;
      if (isExpiredActive) {
        nextEntry.ended_at = nextEntry.scheduled_end_at;
        nextEntry.end_reason = 'expired';
        nextEntry.cal_cycle_start_at = cycleStartIso;
        if (existingCycleRow.trust_start_at !== null && existingCycleRow.p_trust_pct !== null) {
          nextEntry.trust_start_at = existingCycleRow.trust_start_at;
          nextEntry.p_trust_pct = existingCycleRow.p_trust_pct;
        }
        clearRingAndCycle = true;
      }
      nextEntry.cal_finalized = true;
    } else {
      // Fallback path: rolled over / expired before any live settle wrote a learned cap_cycles row.
      // Needs at least 1 (prev cap lookup) + 4 (atomic writes) = 5 calls.
      if (d1Calls + 5 > cycleBudgetLimit) break;

      const prevLedgerEntry = findImmediatePrevLedgerEntry(poolLedger, cycleStartIso);
      const prevLookupStmt = prevLedgerEntry
        ? db
            .prepare(SQL_CAP_CYCLES_SINGLE)
            .bind(groupId, poolId, windowType, getCycleEntryStartKey(prevLedgerEntry))
        : db.prepare(SQL_CAP_CYCLES_LATEST_BEFORE).bind(groupId, poolId, windowType, cycleStartIso);

      const prevFinalRow =
        (await prevLookupStmt.first<{ cap_usd?: number; finalized_at?: string | null }>()) ??
        undefined;
      d1Calls += 1;

      const prevFinalCapUsd =
        prevFinalRow &&
        prevFinalRow.finalized_at !== null &&
        prevFinalRow.finalized_at !== undefined &&
        typeof prevFinalRow.cap_usd === 'number' &&
        prevFinalRow.cap_usd > 0
          ? prevFinalRow.cap_usd
          : null;
      const prior = cyclePrior(prevFinalCapUsd, presetCapUsd, windowType);
      const priorSource: CalibrationPriorSource =
        prevFinalCapUsd !== null ? 'prev_cycle' : 'preset';

      let trustStartIso: string | null =
        nextEntry.trust_start_at ??
        existingCycleRow?.trust_start_at ??
        (isExpiredActive ? calState.trust_start_at : null) ??
        null;
      let pTrustPct: number | null =
        nextEntry.p_trust_pct ??
        existingCycleRow?.p_trust_pct ??
        (isExpiredActive ? calState.p_trust_pct : null) ??
        null;
      let lastObsIso: string | null = nextEntry.last_observed_at ?? null;
      let lastRemPct: number | null = nextEntry.last_remaining_pct ?? null;

      const membersAtCycleEnd = health.members.filter(
        (m) => m.status === 'active' && (!m.joined_at || m.joined_at <= cycleEndIso),
      );
      const devicesAtCycleEnd = toDeviceEnrollRefs(health.devices);
      const readyAtEnd = computeGroupReadyAt(
        membersAtCycleEnd.length > 0 ? membersAtCycleEnd : health.members,
        devicesAtCycleEnd,
      );

      if (isExpiredActive) {
        if (trustStartIso === null || pTrustPct === null) {
          const pickedTrust = selectTrustStart(
            calState.ring,
            cycleStartMs,
            readyAtEnd.group_ready_at_ms,
            settleHorizonMs,
            { manualResetAtMs: calState.manual_reset_at_ms },
          );
          if (pickedTrust) {
            trustStartIso = toUtcIso(pickedTrust.observed_at_ms);
            pTrustPct = pickedTrust.p_trust_pct;
          }
        }
        const trustMs = trustStartIso !== null ? parseUtcMs(trustStartIso) : undefined;
        const fallbackWin =
          trustMs === undefined &&
          winRow.observed_at &&
          winRow.observed_at >= nextEntry.start_at &&
          winRow.observed_at <= nextEntry.scheduled_end_at &&
          (!winRow.accounting_started_at || winRow.observed_at >= winRow.accounting_started_at)
            ? winRow
            : null;
        const pickedFinal = selectFinalNonSaturatedAnchor(
          calState.ring,
          fallbackWin,
          trustMs,
          settleHorizonMs,
        );
        if (pickedFinal) {
          lastObsIso = pickedFinal.observedAtIso;
          lastRemPct = pickedFinal.remainingPct;
        }
        nextEntry.ended_at = nextEntry.scheduled_end_at;
        nextEntry.end_reason = 'expired';
        nextEntry.cal_cycle_start_at = cycleStartIso;
        if (trustStartIso !== null && pTrustPct !== null) {
          nextEntry.trust_start_at = trustStartIso;
          nextEntry.p_trust_pct = pTrustPct;
        }
        if (lastObsIso !== null && lastRemPct !== null) {
          nextEntry.last_observed_at = lastObsIso;
          nextEntry.last_remaining_pct = lastRemPct;
        }
        clearRingAndCycle = true;
      } else if (
        (trustStartIso === null || pTrustPct === null) &&
        nextEntry.first_observed_at &&
        typeof nextEntry.first_remaining_pct === 'number' &&
        readyAtEnd.group_ready_at_ms !== null
      ) {
        const firstMs = parseUtcMs(nextEntry.first_observed_at);
        let floorMs = Math.max(cycleStartMs, readyAtEnd.group_ready_at_ms);
        if (
          typeof nextEntry.manual_reset_at_ms === 'number' &&
          Number.isFinite(nextEntry.manual_reset_at_ms)
        ) {
          floorMs = Math.max(floorMs, nextEntry.manual_reset_at_ms);
        }
        if (Number.isFinite(firstMs) && firstMs >= floorMs && firstMs <= settleHorizonMs) {
          trustStartIso = nextEntry.first_observed_at;
          pTrustPct = Math.max(0, Math.min(100, 100 - nextEntry.first_remaining_pct));
        }
      }

      // Only write cap_cycles for cycles that actually went through v3 calibration.
      // Legacy pre-v3 cycles stay in the ledger untouched for usage history and never pollute cap_cycles.
      const hasV3CalibrationData =
        (existingCycleRow !== undefined &&
          (existingCycleRow.trust_start_at !== null ||
            existingCycleRow.prior_source === 'prev_cycle')) ||
        (trustStartIso !== null && pTrustPct !== null);

      if (!hasV3CalibrationData) {
        if (
          entry.cal_finalized === undefined &&
          existingCycleRow === undefined &&
          (!isExpiredActive || hadCalRow.get(kvKey) !== true)
        ) {
          continue;
        }
      }

      let finalEst = prior;
      let uPostUsd = 0;
      let dpPostPct = 0;
      let preTrustGapPct: number | null = null;
      let learnedFromCycle = false;

      const lastObsMsForEst = lastObsIso !== null ? parseUtcMs(lastObsIso) : Number.NaN;
      const lastObsCoveredByHorizon =
        Number.isFinite(lastObsMsForEst) && lastObsMsForEst <= settleHorizonMs;

      if (
        hasV3CalibrationData &&
        trustStartIso !== null &&
        pTrustPct !== null &&
        lastObsIso !== null &&
        lastObsCoveredByHorizon &&
        typeof lastRemPct === 'number' &&
        Number.isFinite(lastRemPct) &&
        lastRemPct > SATURATED_REMAINING_PCT &&
        lastObsIso > trustStartIso
      ) {
        // Defer this candidate if the usage query + atomic writes won't fit in the remaining budget,
        // rather than marking cal_finalized=true and permanently skipping the available usage data.
        if (d1Calls + 6 > cycleBudgetLimit) {
          continue;
        }
        dpPostPct = Math.max(0, 100 - lastRemPct - pTrustPct);
        const usage = await queryCalibrationWindowUsage(db, groupId, poolId, {
          cycleStartIso,
          trustStartIso,
          settledIso: lastObsIso,
          receivedEndIso: lastObsIso,
        });
        d1Calls += usage.d1_calls;
        uPostUsd = usage.u_post_settled_usd;

        finalEst = estimateCycle(prior, {
          u_post_usd: uPostUsd,
          dp_post_pct: dpPostPct,
          delta_pp: calState.delta.est_pp,
        });
        learnedFromCycle = dpPostPct >= MIN_DP_POST_PCT && uPostUsd > 0;

        const gap = computeGapBreakdown({
          p_trust_pct: pTrustPct,
          u_pre_usd: usage.u_pre_usd,
          dp_now_pct: dpPostPct,
          u_post_received_usd: uPostUsd,
          cap_usd: finalEst.cap_usd,
        });
        preTrustGapPct = gap.pre_trust_gap_pct;
      }

      const devEval = evaluateDeviation(finalEst, prevFinalCapUsd, dpPostPct);
      upsertFinalCapCycle =
        hasV3CalibrationData && (learnedFromCycle || priorSource === 'prev_cycle');
      hasFinalizedCap = upsertFinalCapCycle;
      finalCapUsd = finalEst.cap_usd;

      fallbackTrustStartIso = trustStartIso;
      fallbackPTrustPct = pTrustPct;
      fallbackPriorCapUsd = prior.cap_usd;
      fallbackPriorRelSd = prior.rel_sd;
      fallbackPriorSource = priorSource;
      fallbackFinalRelSd = finalEst.rel_sd;
      fallbackUPostUsd = uPostUsd;
      fallbackDpPostPct = dpPostPct;
      fallbackPreTrustGapPct = preTrustGapPct;
      fallbackDeviationPct = devEval.deviation_pct;

      nextEntry.cal_finalized = true;
    }

    let prevLedgerRev: number;
    let nextLedger7d: Pool7dCycleLedger | null = null;
    let nextLedger5h: Pool5hCycleLedger | null = null;
    let nextLedgerJson: string;
    let updatedPoolLedger: Recorded7dCycle[];
    if (windowType === '7d') {
      prevLedgerRev = ledger7d.rev ?? 0;
      updatedPoolLedger = ledger7d.pools[poolId].map((item, idx) =>
        idx === entryIndex ? nextEntry : item,
      );
      nextLedger7d = {
        version: 1,
        rev: prevLedgerRev + 1,
        pools: {
          ...ledger7d.pools,
          [poolId]: updatedPoolLedger,
        },
      };
      nextLedgerJson = JSON.stringify(nextLedger7d);
    } else {
      prevLedgerRev = ledger5h.rev ?? 0;
      updatedPoolLedger = ledger5h.pools[poolId].map((item, idx) =>
        idx === entryIndex ? nextEntry : item,
      );
      nextLedger5h = {
        version: 1,
        rev: prevLedgerRev + 1,
        pools: {
          ...ledger5h.pools,
          [poolId]: updatedPoolLedger,
        },
      };
      nextLedgerJson = JSON.stringify(nextLedger5h);
    }

    const prevRev = calState.rev;
    const finToken = randomTokenHex(12);
    const isImmediatePrevForCurrentActiveCycle =
      clearRingAndCycle || calState.cycle_start_at === null
        ? entryIndex === updatedPoolLedger.length - 1
        : (() => {
            const prevOfActive = findImmediatePrevLedgerEntry(
              updatedPoolLedger,
              calState.cycle_start_at,
            );
            return prevOfActive !== null && getCycleEntryStartKey(prevOfActive) === cycleStartIso;
          })();

    const nextCalState: CalV3State = {
      ...calState,
      rev: prevRev + 1,
      cycle_start_at: clearRingAndCycle ? null : calState.cycle_start_at,
      cycle_end_at: clearRingAndCycle ? null : calState.cycle_end_at,
      trust_start_at: clearRingAndCycle ? null : calState.trust_start_at,
      p_trust_pct: clearRingAndCycle ? null : calState.p_trust_pct,
      manual_reset_at_ms: clearRingAndCycle ? null : calState.manual_reset_at_ms,
      prev_final_cap_usd: isImmediatePrevForCurrentActiveCycle
        ? hasFinalizedCap
          ? finalCapUsd
          : null
        : calState.prev_final_cap_usd,
      last_settled_at_ms: clearRingAndCycle ? null : calState.last_settled_at_ms,
      last_settled_obs_ms: clearRingAndCycle ? null : calState.last_settled_obs_ms,
      ring: clearRingAndCycle ? [] : calState.ring,
      fin_token: finToken,
    };

    // Update quota_windows immediately when this cycle just expired (no newer cycle yet) OR when
    // it is the immediate predecessor of the active cycle and the active cycle has not learned yet,
    // so the new cycle inherits the finalized cap on millisecond 1 with zero flash back to preset.
    const activeCycleNotYetLearned =
      !clearRingAndCycle &&
      isImmediatePrevForCurrentActiveCycle &&
      calState.last_settled_obs_ms === null;
    const shouldUpdateWindow = hasFinalizedCap && (clearRingAndCycle || activeCycleNotYetLearned);
    const nextPriorForFollowingCycle = hasFinalizedCap
      ? cyclePrior(finalCapUsd, presetCapUsd, windowType)
      : cyclePrior(null, presetCapUsd, windowType);
    const nextCapSource: CapSource = hasFinalizedCap ? 'auto_median' : 'preset';
    const nextWinCapUsd = nextPriorForFollowingCycle.cap_usd;
    const nextWinRelSd = nextPriorForFollowingCycle.rel_sd;
    const winNeedsUpdate =
      shouldUpdateWindow &&
      (Math.abs(nextWinCapUsd - winRow.cap_usd) > 1e-6 ||
        Math.abs(nextWinRelSd - resolveWindowCapRelSd(winRow)) > 1e-4 ||
        nextCapSource !== winRow.cap_source);

    const writeStmts: D1PreparedStatement[] = [];
    const kvExists = hadCalRow.get(kvKey) === true;

    const ledgerCasGuard = ` AND EXISTS (
      SELECT 1 FROM config_kv
      WHERE group_id = ? AND key = ?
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

    if (winNeedsUpdate) {
      writeStmts.push(
        db
          .prepare(
            `UPDATE quota_windows
             SET cap_usd = ?, cap_rel_sd = ?, cap_source = ?, updated_at = ?
             WHERE group_id = ? AND pool_id = ? AND window_type = ?${ledgerCasGuard}${calCasGuard}`,
          )
          .bind(
            nextWinCapUsd,
            nextWinRelSd,
            nextCapSource,
            nowIso,
            groupId,
            poolId,
            windowType,
            groupId,
            ledgerKey,
            prevLedgerRev,
            ...calCasBinds,
          ),
      );
    }

    if (kvExists) {
      writeStmts.push(
        db
          .prepare(
            `UPDATE config_kv
             SET value_json = ?, updated_at = ?
             WHERE group_id = ? AND key = ?
               AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?${ledgerCasGuard}`,
          )
          .bind(
            serializeCalV3State(nextCalState),
            nowIso,
            groupId,
            kvKey,
            prevRev,
            groupId,
            ledgerKey,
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
               WHERE group_id = ? AND key = ?
                 AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
             )
             ON CONFLICT(group_id, key) DO NOTHING`,
          )
          .bind(
            groupId,
            kvKey,
            serializeCalV3State(nextCalState),
            nowIso,
            groupId,
            ledgerKey,
            prevLedgerRev,
          ),
      );
    }

    // Guard cap_cycles & ledger updates on THIS exact finalization's cal3 write (rev + unique fin_token)
    const calUpdatedGuard = ` AND EXISTS (
      SELECT 1 FROM config_kv
      WHERE group_id = ? AND key = ?
        AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
        AND json_extract(value_json, '$.fin_token') = ?
    )`;

    if (stampExistingCapCycle) {
      writeStmts.push(
        db
          .prepare(buildCapCycleStampFinalizedWithGuardSql(`${ledgerCasGuard}${calUpdatedGuard}`))
          .bind(
            cycleEndIso,
            nowIso,
            nowIso,
            groupId,
            poolId,
            windowType,
            cycleStartIso,
            groupId,
            ledgerKey,
            prevLedgerRev,
            groupId,
            kvKey,
            nextCalState.rev,
            finToken,
          ),
      );
    } else if (upsertFinalCapCycle) {
      writeStmts.push(
        db
          .prepare(buildCapCycleUpsertWithGuardSql(`${ledgerCasGuard}${calUpdatedGuard}`))
          .bind(
            poolId,
            windowType,
            cycleStartIso,
            cycleEndIso,
            fallbackTrustStartIso,
            fallbackPTrustPct,
            fallbackPriorCapUsd,
            fallbackPriorRelSd,
            fallbackPriorSource,
            finalCapUsd,
            fallbackFinalRelSd,
            fallbackUPostUsd,
            fallbackDpPostPct,
            fallbackPreTrustGapPct,
            fallbackDeviationPct,
            nowIso,
            nowIso,
            groupId,
            groupId,
            ledgerKey,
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
        .prepare(
          `UPDATE config_kv
           SET value_json = ?, updated_at = ?
           WHERE group_id = ? AND key = ?
             AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?${calUpdatedGuard}`,
        )
        .bind(
          nextLedgerJson,
          nowIso,
          groupId,
          ledgerKey,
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
      if (nextLedger7d) ledger7d = nextLedger7d;
      if (nextLedger5h) ledger5h = nextLedger5h;
      hadCalRow.set(kvKey, true);
      calMap.set(kvKey, nextCalState);
      if (winNeedsUpdate) {
        winMap.set(winKey, {
          ...winRow,
          cap_usd: nextWinCapUsd,
          cap_rel_sd: nextWinRelSd,
          cap_source: nextCapSource,
        });
      }
      closedCount += 1;
      if (stampExistingCapCycle || upsertFinalCapCycle) {
        finalizedCount += 1;
      }
    } else {
      staleLedgerKeys.add(ledgerKey);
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
    updatedLedgers: { ledger7d, ledger5h },
    health,
  };
}

/**
 * Cron-level closed/expired-cycle finalization across all active groups within a strict D1 call
 * budget. Uses indexed `idx_config_kv_key` queries and rotates across groups via a persisted
 * `global_kv` cursor so no group is ever starved.
 */
export async function finalizePendingClosedCyclesCron(
  db: D1Database,
  activeGroupIds: ReadonlySet<string>,
  nowMs: number,
  maxD1Calls: number,
  planTierByGroup?: ReadonlyMap<string, PlanTier>,
): Promise<{ finalizedCount: number; d1Calls: number }> {
  if (activeGroupIds.size === 0 || maxD1Calls < 2) {
    return { finalizedCount: 0, d1Calls: 0 };
  }

  const nowIso = toUtcIso(nowMs);
  const ledgerRowsRes = await db.prepare(SQL_CRON_CYCLE_HISTORIES).all<{
    group_id: string;
    key: string;
    value_json: string;
  }>();
  let d1Calls = 1;

  const byGroup = new Map<string, { ledger7dJson: string | null; ledger5hJson: string | null }>();
  for (const row of ledgerRowsRes.results ?? []) {
    if (!activeGroupIds.has(row.group_id)) continue;
    const entry = byGroup.get(row.group_id) ?? { ledger7dJson: null, ledger5hJson: null };
    if (row.key === CYCLE_HISTORY_7D_KEY) entry.ledger7dJson = row.value_json;
    else if (row.key === CYCLE_HISTORY_5H_KEY) entry.ledger5hJson = row.value_json;
    byGroup.set(row.group_id, entry);
  }

  const pendingGroups: Array<{
    groupId: string;
    ledgers: { ledger7dJson: string | null; ledger5hJson: string | null };
  }> = [];
  for (const [groupId, ledgers] of byGroup.entries()) {
    const l7 = parsePool7dCycleLedger(ledgers.ledger7dJson);
    const l5 = parsePool5hCycleLedger(ledgers.ledger5hJson);
    if (
      findEligibleCyclesInLedger('5h', l5.pools, nowMs).length > 0 ||
      findEligibleCyclesInLedger('7d', l7.pools, nowMs).length > 0
    ) {
      pendingGroups.push({ groupId, ledgers });
    }
  }

  if (pendingGroups.length === 0) {
    return { finalizedCount: 0, d1Calls };
  }

  pendingGroups.sort((a, b) => (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0));

  let queue = pendingGroups;
  if (pendingGroups.length > 1 && d1Calls + 1 < maxD1Calls) {
    const cursorRow = await db
      .prepare(SQL_GLOBAL_KV_GET)
      .bind(CRON_CAL_FINALIZE_CURSOR_KEY)
      .first<{ value_json: string }>();
    d1Calls += 1;
    let lastGroupId: string | null = null;
    if (cursorRow?.value_json) {
      try {
        const parsed = JSON.parse(cursorRow.value_json) as { last_group_id?: unknown };
        if (typeof parsed.last_group_id === 'string' && parsed.last_group_id.length > 0) {
          lastGroupId = parsed.last_group_id;
        }
      } catch {
        lastGroupId = null;
      }
    }
    if (lastGroupId !== null) {
      const startIdx = pendingGroups.findIndex((g) => g.groupId > lastGroupId!);
      if (startIdx > 0) {
        queue = [...pendingGroups.slice(startIdx), ...pendingGroups.slice(0, startIdx)];
      }
    }
  }

  const reserveForCursor = pendingGroups.length > 1 ? 1 : 0;
  const effectiveBudget = maxD1Calls - reserveForCursor;

  let finalizedCount = 0;
  let lastProcessedGroupId: string | null = null;
  for (const { groupId, ledgers } of queue) {
    const remaining = effectiveBudget - d1Calls;
    // Minimum for 1 primary-path cycle: setup(4 or 5) + lookup(1) + writes(4) + state_bump(2) = 11-12
    const minNeeded = planTierByGroup?.has(groupId) ? 11 : 12;
    if (remaining < minNeeded) break;

    const res = await finalizePendingClosedCyclesForGroup(db, groupId, nowMs, {
      maxCycles: 4,
      maxD1Calls: remaining,
      prefetchedLedgers: ledgers,
      planTier: planTierByGroup?.get(groupId),
    });
    d1Calls += res.d1Calls;
    finalizedCount += res.finalizedCount;
    lastProcessedGroupId = groupId;
  }

  if (reserveForCursor > 0 && lastProcessedGroupId !== null && d1Calls < maxD1Calls) {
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
 * Build the D10 admin calibration payload from formal tables (`quota_windows`, `cap_cycles`,
 * `cap_points`, `members`, `devices`) + internal `cal3:*` estimator metadata (`delta`, `ring`
 * granularity check). All queries are 0-SCAN PK lookups/ranges.
 */
export async function getAdminCalibrationResponse(
  db: D1Database,
  groupId: string,
  nowMs: number,
): Promise<AdminCalibrationResponse | null> {
  const nowIso = toUtcIso(nowMs);

  const [groupRow, windowsRes, membersRes, devicesRes, cal3Res, ledgersRes, cyclesBatchRes] =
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
      db.prepare(SQL_CONFIG_KV_CAL3_RANGE).bind(groupId).all<{ key: string; value_json: string }>(),
      db
        .prepare(SQL_CONFIG_KV_CYCLE_HISTORIES)
        .bind(groupId)
        .all<{ key: string; value_json: string }>(),
      db.batch([
        db.prepare(SQL_CAP_CYCLES_RECENT).bind(groupId, 'gemini', '5h'),
        db.prepare(SQL_CAP_CYCLES_RECENT).bind(groupId, 'gemini', '7d'),
        db.prepare(SQL_CAP_CYCLES_RECENT).bind(groupId, '3p', '5h'),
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
  for (const r of cal3Res.results ?? []) {
    calRawMap.set(r.key, r.value_json);
  }
  let ledger7dRaw: string | null = null;
  let ledger5hRaw: string | null = null;
  for (const r of ledgersRes.results ?? []) {
    if (r.key === CYCLE_HISTORY_7D_KEY) ledger7dRaw = r.value_json;
    else if (r.key === CYCLE_HISTORY_5H_KEY) ledger5hRaw = r.value_json;
  }
  const ledger7d = parsePool7dCycleLedger(ledger7dRaw);
  const ledger5h = parsePool5hCycleLedger(ledger5hRaw);

  const ready = computeGroupReadyAt(
    membersRes.results ?? [],
    toDeviceEnrollRefs(devicesRes.results ?? []),
  );

  const slots: Array<{ poolId: PoolId; windowType: WindowType; batchIdx: number }> = [
    { poolId: 'gemini', windowType: '5h', batchIdx: 0 },
    { poolId: 'gemini', windowType: '7d', batchIdx: 1 },
    { poolId: '3p', windowType: '5h', batchIdx: 2 },
    { poolId: '3p', windowType: '7d', batchIdx: 3 },
  ];

  // Extract live row + finalized cycles per (pool, window) and batch-load cap_points for active cycles
  const slotMeta = slots.map(({ poolId, windowType, batchIdx }) => {
    const win = winMap.get(`${poolId}:${windowType}`);
    const calState = deserializeCalV3State(
      calRawMap.get(cal3KvKey(poolId, windowType)),
      windowType,
    );
    const allCycleRows = (cyclesBatchRes[batchIdx]?.results ?? []) as CapCycleDbRow[];
    const finalizedRows = allCycleRows.filter((r) => r.finalized_at !== null).slice(0, 12);

    const activeWindow =
      win?.reset_at !== null && win?.reset_at !== undefined && parseUtcMs(win.reset_at) > nowMs;
    const activeCycleStartAt = activeWindow
      ? (calState.cycle_start_at ?? win?.accounting_started_at ?? null)
      : null;
    const activeCycleEndAt = activeWindow ? (win?.reset_at ?? calState.cycle_end_at ?? null) : null;
    const liveRow =
      activeWindow && activeCycleStartAt !== null
        ? (allCycleRows.find(
            (r) => r.finalized_at === null && r.cycle_start_at === activeCycleStartAt,
          ) ?? null)
        : null;

    return {
      poolId,
      windowType,
      win,
      calState,
      allCycleRows,
      liveRow,
      finalizedRows,
      activeWindow,
      activeCycleStartAt,
      activeCycleEndAt,
    };
  });

  const pointStmts: D1PreparedStatement[] = [];
  const pointSlotIndices: number[] = [];
  for (let i = 0; i < slotMeta.length; i++) {
    const s = slotMeta[i]!;
    if (s.activeCycleStartAt) {
      pointSlotIndices.push(i);
      pointStmts.push(
        db
          .prepare(SQL_CAP_POINTS_FOR_CYCLE)
          .bind(groupId, s.poolId, s.windowType, s.activeCycleStartAt),
      );
    }
  }
  const pointResults = pointStmts.length > 0 ? await db.batch(pointStmts) : [];
  const pointsBySlot = new Map<number, CapPointDbRow[]>();
  for (let j = 0; j < pointSlotIndices.length; j++) {
    pointsBySlot.set(pointSlotIndices[j]!, (pointResults[j]?.results ?? []) as CapPointDbRow[]);
  }

  const detailsByKey = new Map<string, CalibrationWindowDetail>();

  for (let i = 0; i < slotMeta.length; i++) {
    const s = slotMeta[i]!;
    const {
      poolId,
      windowType,
      win,
      calState,
      allCycleRows,
      liveRow,
      finalizedRows,
      activeWindow,
    } = s;
    const presetCapUsd = preset[poolId][windowType];

    // Resolve immediately previous finalized cycle strictly via ledger (never skip an unfinalized cycle).
    const poolLedgerEntries = windowType === '7d' ? ledger7d.pools[poolId] : ledger5h.pools[poolId];
    let prevFinalRow: CapCycleDbRow | undefined;
    if (s.activeCycleStartAt !== null) {
      const prevLedgerEntry = findImmediatePrevLedgerEntry(poolLedgerEntries, s.activeCycleStartAt);
      if (prevLedgerEntry) {
        const prevStartKey = getCycleEntryStartKey(prevLedgerEntry);
        prevFinalRow = finalizedRows.find((r) => r.cycle_start_at === prevStartKey);
      } else {
        const latestBefore = allCycleRows.find((r) => r.cycle_start_at < s.activeCycleStartAt!);
        prevFinalRow = latestBefore?.finalized_at !== null ? latestBefore : undefined;
      }
    } else if (poolLedgerEntries.length > 0) {
      const lastEntry = poolLedgerEntries[poolLedgerEntries.length - 1]!;
      const lastStartKey = getCycleEntryStartKey(lastEntry);
      prevFinalRow = finalizedRows.find((r) => r.cycle_start_at === lastStartKey);
      if (!prevFinalRow) {
        const isLastExpired =
          lastEntry.ended_at !== null ||
          (Number.isFinite(parseUtcMs(lastEntry.scheduled_end_at)) &&
            parseUtcMs(lastEntry.scheduled_end_at) <= nowMs);
        if (isLastExpired) {
          const liveExpiredRow = allCycleRows.find(
            (r) =>
              r.cycle_start_at === lastStartKey &&
              r.finalized_at === null &&
              ((r.p_post_pct >= MIN_DP_POST_PCT && r.u_post_usd > 0) ||
                r.prior_source === 'prev_cycle'),
          );
          if (liveExpiredRow) {
            prevFinalRow = liveExpiredRow;
          }
        }
      }
    } else {
      const latest = allCycleRows[0];
      prevFinalRow = latest?.finalized_at !== null ? latest : undefined;
    }

    const prevFinalCapUsd = prevFinalRow ? prevFinalRow.cap_usd : null;
    const defaultPrior = cyclePrior(prevFinalCapUsd, presetCapUsd, windowType);
    const defaultPriorSource: CalibrationPriorSource =
      prevFinalCapUsd !== null ? 'prev_cycle' : 'preset';

    const capUsd = liveRow?.cap_usd ?? win?.cap_usd ?? defaultPrior.cap_usd;
    const relSd =
      liveRow?.rel_sd ??
      (win ? resolveWindowCapRelSd({ ...win, window_type: windowType }) : defaultPrior.rel_sd);
    const priorCapUsd = liveRow?.prior_cap_usd ?? defaultPrior.cap_usd;
    const priorRelSd = liveRow?.prior_rel_sd ?? defaultPrior.rel_sd;
    const priorSource: CalibrationPriorSource = liveRow?.prior_source ?? defaultPriorSource;

    const trustStartAt = liveRow?.trust_start_at ?? null;
    const pTrustPct = liveRow?.p_trust_pct ?? null;
    const pNowPct =
      activeWindow && win && win.remaining_pct !== null
        ? Math.max(0, Math.min(100, 100 - win.remaining_pct))
        : null;
    const uPostUsd = liveRow?.u_post_usd ?? 0;
    const pPostPct = liveRow?.p_post_pct ?? 0;
    const observationValid =
      ready.not_joined_count === 0 &&
      trustStartAt !== null &&
      pTrustPct !== null &&
      pPostPct >= MIN_DP_POST_PCT &&
      uPostUsd > 0;

    let uPreUsd = 0;
    let uPostReceivedUsd = uPostUsd;
    let preTrustGapPct: number | null = liveRow?.pre_trust_gap_pct ?? null;
    let syncingPct: number | null = null;

    if (
      ready.not_joined_count === 0 &&
      trustStartAt !== null &&
      pTrustPct !== null &&
      s.activeCycleStartAt !== null
    ) {
      const liveUsage = await queryCalibrationWindowUsage(db, groupId, poolId, {
        cycleStartIso: s.activeCycleStartAt,
        trustStartIso: trustStartAt,
        settledIso: null,
        receivedEndIso: nowIso,
      });
      uPreUsd = liveUsage.u_pre_usd;
      uPostReceivedUsd = liveUsage.u_post_received_usd;
      const dpNowPct = pNowPct !== null ? Math.max(0, pNowPct - pTrustPct) : pPostPct;
      const gap = computeGapBreakdown({
        p_trust_pct: pTrustPct,
        u_pre_usd: uPreUsd,
        dp_now_pct: dpNowPct,
        u_post_received_usd: uPostReceivedUsd,
        cap_usd: capUsd,
      });
      preTrustGapPct = round2(gap.pre_trust_gap_pct);
      syncingPct = round2(gap.syncing_pct);
    } else if (ready.not_joined_count > 0 || trustStartAt === null) {
      preTrustGapPct = null;
      syncingPct = null;
    }

    const alertEval = evaluateDeviation(capUsd, prevFinalCapUsd, pPostPct);
    const gran = checkGranularity(calState.ring.map((pt) => pt.remaining_pct));

    const points: CalibrationPoint[] = (pointsBySlot.get(i) ?? []).map((pt) => ({
      point_at: pt.point_at,
      cap_usd: roundPositiveCapUsd(pt.cap_usd),
      rel_sd: round4(pt.rel_sd),
      p_used_pct: round2(pt.p_used_pct),
      p_post_pct: round2(pt.p_post_pct),
      u_post_usd: round2(pt.u_post_usd),
      syncing_pct: pt.syncing_pct !== null ? round2(pt.syncing_pct) : null,
      pre_trust_gap_pct: pt.pre_trust_gap_pct !== null ? round2(pt.pre_trust_gap_pct) : null,
      alert: pt.alert === 1,
      not_joined_count: pt.not_joined_count,
    }));

    const cycles: CalibrationCycleRecord[] = finalizedRows.map((c) => ({
      cycle_start_at: c.cycle_start_at,
      cycle_end_at: c.cycle_end_at,
      trust_start_at: c.trust_start_at,
      p_trust_pct: c.p_trust_pct !== null ? round2(c.p_trust_pct) : null,
      prior_cap_usd: roundPositiveCapUsd(c.prior_cap_usd),
      prior_rel_sd: round4(c.prior_rel_sd),
      prior_source: c.prior_source,
      cap_usd: roundPositiveCapUsd(c.cap_usd),
      rel_sd: round4(c.rel_sd),
      u_post_usd: round2(c.u_post_usd),
      p_post_pct: round2(c.p_post_pct),
      pre_trust_gap_pct: c.pre_trust_gap_pct !== null ? round2(c.pre_trust_gap_pct) : null,
      deviation_pct: c.deviation_pct !== null ? round2(c.deviation_pct) : null,
      finalized_at: c.finalized_at!,
    }));

    detailsByKey.set(`${poolId}:${windowType}`, {
      pool_id: poolId,
      window_type: windowType,
      current: {
        cap_usd: roundPositiveCapUsd(capUsd),
        rel_sd: round4(relSd),
        prior_cap_usd: roundPositiveCapUsd(priorCapUsd),
        prior_rel_sd: round4(priorRelSd),
        prior_source: priorSource,
        trust_start_at: trustStartAt,
        p_trust_pct: pTrustPct !== null ? round2(pTrustPct) : null,
        p_now_pct: pNowPct !== null ? round2(pNowPct) : null,
        u_pre_usd: round2(uPreUsd),
        u_post_usd: round2(uPostUsd),
        u_post_received_usd: round2(uPostReceivedUsd),
        p_post_pct: round2(pPostPct),
        observation_valid: observationValid,
        delta_pp: round4(calState.delta.est_pp),
        cycle_start_at: s.activeCycleStartAt,
        cycle_end_at: s.activeCycleEndAt,
        coarse_granularity_warning: gran.coarse_warning,
        inferred_step_pp: gran.inferred_step_pp,
      },
      gaps: {
        pre_trust_gap_pct: preTrustGapPct,
        syncing_pct: syncingPct,
        not_joined_count: ready.not_joined_count,
      },
      alert: {
        active: alertEval.active,
        deviation_pct: alertEval.deviation_pct !== null ? round2(alertEval.deviation_pct) : null,
        prev_cap_usd: prevFinalCapUsd !== null ? roundPositiveCapUsd(prevFinalCapUsd) : null,
      },
      points,
      cycles,
    });
  }

  return {
    group_id: groupId,
    server_time_utc: nowIso,
    pools: {
      gemini: {
        w5h: detailsByKey.get('gemini:5h')!,
        w7d: detailsByKey.get('gemini:7d')!,
      },
      '3p': {
        w5h: detailsByKey.get('3p:5h')!,
        w7d: detailsByKey.get('3p:7d')!,
      },
    },
  };
}
