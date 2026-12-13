import {
  CAL_DEVICE_SPREAD_WARN_PP,
  CAL_DROP_CONFIRM_THRESHOLD_PCT,
  CAL_MILESTONE_STEP_PCT,
  CAL_QUIET_GAP_MINUTES,
  WINDOW_5H_TO_7D_RATIO,
} from '@agy-fairshare/shared';
import { parseUtcMs, roundPositiveCapUsd, toUtcIso } from './defaults.js';
import type { CalibrationQuietStatus, CapSource, PoolId, WindowType } from './types.js';

/** Schema version for serialized `cal4:{pool}:{window}` internal calibration state. */
export const CAL_STATE_VERSION = 4;

/** Maximum per-device latest anchors retained per window. */
export const MAX_DEVICE_ANCHORS = 16;

/** Maximum recent cross-device median snapshots retained per cycle. */
export const MAX_MEDIAN_RING_POINTS = 16;

/** 7D calibration milestone step size in percentage points (15, 30, 45, 60, 75, 90). */
export const MILESTONE_STEP_PCT = CAL_MILESTONE_STEP_PCT;

/** Maximum milestone step index (6 => 90%). */
export const MAX_MILESTONE_STEP = 6;

/** Skip calibration when official remaining percentage is at/below 1.0% (saturated wall). */
export const SATURATED_REMAINING_PCT = 1.0;

/** Required group quiet period (ms) since last pool usage before trusting a settled reading. */
export const QUIET_GAP_MS = CAL_QUIET_GAP_MINUTES * 60 * 1000;

/** Rolling window width (ms) for quiet-period median aggregation (absorbs Google replica jitter). */
export const QUIET_WINDOW_MS = 30 * 60 * 1000;

/** Minimum quiet-period median samples required before calibrating. */
export const MIN_QUIET_SAMPLES = 2;

/** Maximum upward remaining_pct jump (pp) between consecutive quiet samples before deferring. */
export const MAX_REBOUND_JUMP_PP = 1.0;

/** Freshness horizon (ms) for including a device's reading in the cross-device median. */
export const DEVICE_FRESH_WINDOW_MS = 60 * 60 * 1000;

/** Recency horizon (ms) to consider a device currently online when checking flush watermarks. */
export const DEVICE_ONLINE_WINDOW_MS = 30 * 60 * 1000;

/** Grace window (ms) after cycle start within which a ready group counts as a full 0%-start cycle. */
export const FULL_CYCLE_READY_GRACE_MS = 10 * 60 * 1000;

/** Alternative full-cycle indicator: earliest post-ready used% is <= 1.0%. */
export const FULL_CYCLE_INITIAL_USED_PCT = 1.0;

/** Downward deviation threshold (ratio) beyond which auto-calibration holds cap and alerts admin. */
export const DROP_CONFIRM_THRESHOLD_RATIO = CAL_DROP_CONFIRM_THRESHOLD_PCT / 100;

/** Skip quota_windows cap write when relative change is smaller than 0.5%. */
export const WRITE_NOOP_EPS_RATIO = 0.005;

/** Emergency physical floor rescue trigger: u_total >= 95% of current cap while remaining > 15%. */
export const FLOOR_RESCUE_USAGE_RATIO = 0.95;
export const FLOOR_RESCUE_MIN_REM_PCT = 15.0;

/** Never auto-set cap below u_total while official remaining exceeds 5%. */
export const ANTI_LOCKOUT_MIN_REM_PCT = 5.0;

/** Cross-device discrepancy warning threshold (pp). */
export const DEVICE_SPREAD_WARN_PP = CAL_DEVICE_SPREAD_WARN_PP;

/** Bucket width for 7D `cap_points`: 1 hour. */
export const CAP_POINT_BUCKET_MS_7D = 60 * 60 * 1000;

/** Positive sentinel stored in legacy `cap_cycles.rel_sd` / `cap_points.rel_sd` CHECK (> 0) columns. */
export const LEGACY_REL_SD_SENTINEL = 0.01;

export interface DeviceAnchorSnapshot {
  remaining_pct: number;
  reset_at: string | null;
  observed_at_ms: number;
  source: string;
}

export interface MedianSample {
  observed_at_ms: number;
  remaining_pct: number;
}

export interface CalLastSample {
  measured_at: string;
  p_used_pct: number;
  u_usd: number;
  implied_cap_usd: number;
  milestone_pct: number;
  is_diff_mode: boolean;
}

export interface CalDropAlertState {
  measured_cap_usd: number;
  deviation_pct: number;
  measured_at: string;
  p_used_pct: number;
  u_usd: number;
}

export interface CalV4State {
  version: number;
  rev: number;
  cycle_start_at: string | null;
  cycle_end_at: string | null;
  is_full_cycle: boolean;
  trust_start_at: string | null;
  p_trust_pct: number | null;
  /** Per-device baseline remaining_pct captured at trust_start_at for mid-week same-device diff. */
  trust_start_by_device: Record<string, number>;
  /** Per-device latest anchor in the current cycle. */
  device_anchors: Record<string, DeviceAnchorSnapshot>;
  /** Bounded ring of recent cross-device median snapshots for quiet-window median & rollover fallback. */
  median_ring: MedianSample[];
  /** Highest completed 15% milestone step (0..6 => none, 15, 30, 45, 60, 75, 90). */
  last_calibrated_step: number;
  /** Latest clean quiet-settled U/P measurement in this cycle. */
  last_sample: CalLastSample | null;
  /** Active >15% downward drop alert awaiting admin confirmation (auto-clears on recovery). */
  drop_alert: CalDropAlertState | null;
  /** Cached immediately previous finalized 7D cap. */
  prev_final_cap_usd: number | null;
  /** Timestamp (ms) of last calibration evaluation (write throttle). */
  last_eval_at_ms: number | null;
  /** Unique per-attempt token written by closed-cycle finalization to guard ledger CAS. */
  fin_token?: string | null;
}

export interface ActiveMemberRef {
  user_id: string;
  status?: string;
}

export interface DeviceEnrollRef {
  device_id?: string;
  user_id: string;
  status: string;
  agent_version?: string;
  enrolled_at_ms: number;
  last_seen_at_ms?: number;
  logs_flushed_until_ms?: number;
}

export interface GroupReadyResult {
  group_ready_at_ms: number | null;
  not_joined_count: number;
  active_member_count: number;
}

export interface DeviceAnchorAggregate {
  medianRemainingPct: number | null;
  spreadPp: number | null;
  count: number;
  freshDeviceIds: string[];
}

export interface QuietWindowEval {
  status: 'ready' | 'active_usage' | 'waiting_samples' | 'waiting_rebound';
  medianRemainingPct: number | null;
  settledAtMs: number | null;
  sampleCount: number;
}

export interface SameDeviceDeltaResult {
  deltaPct: number;
  overlappingCount: number;
  usedSameDevice: boolean;
}

export interface GapBreakdownInput {
  p_trust_pct: number;
  u_pre_usd: number;
  dp_now_pct: number;
  u_post_received_usd: number;
  cap_usd: number;
}

export interface GapBreakdown {
  pre_trust_gap_pct: number;
  syncing_pct: number;
}

export interface MilestoneCapDecisionInput {
  currentCapUsd: number;
  currentCapSource: CapSource;
  manualLocked: boolean;
  uTotalUsd: number;
  uMeasuredUsd: number;
  pMeasuredPct: number;
  quietMedianRemainingPct: number;
  isFullCycle: boolean;
  lastCalibratedStep: number;
  hasActiveDropAlert: boolean;
  settledAtIso: string;
}

export interface MilestoneCapDecision {
  status: CalibrationQuietStatus;
  shouldUpdateCap: boolean;
  nextCapUsd: number;
  nextCapSource: CapSource;
  floorRescued: boolean;
  nextCalibratedStep: number;
  sample: CalLastSample | null;
  dropAlert: CalDropAlertState | null;
  dropBlocked: boolean;
  recordPoint: boolean;
}

/** Canonical `config_kv` key for calibration v4 state. */
export function calKvKey(poolId: PoolId, windowType: WindowType): string {
  return `cal4:${poolId}:${windowType}`;
}

/** Derive linked 5H cap from 7D cap using the pool's fixed ratio (Gemini 1/4, 3P 1/2). */
export function derive5hCapFrom7d(poolId: PoolId, cap7dUsd: number): number {
  const ratio = WINDOW_5H_TO_7D_RATIO[poolId] ?? 0.25;
  return roundPositiveCapUsd(cap7dUsd * ratio);
}

/** Compute the exact median of a non-empty numeric array. */
export function medianNumber(values: readonly number[]): number | null {
  const valid = values.filter((v) => Number.isFinite(v));
  if (valid.length === 0) return null;
  valid.sort((a, b) => a - b);
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) {
    return valid[mid]!;
  }
  return (valid[mid - 1]! + valid[mid]!) / 2;
}

/** Bucket a UTC timestamp (ms) into a 1-hour `cap_points.point_at` UTC ISO string. */
export function bucketCapPointAt(ms: number): string {
  const bucketed = Math.floor(ms / CAP_POINT_BUCKET_MS_7D) * CAP_POINT_BUCKET_MS_7D;
  return toUtcIso(bucketed);
}

/**
 * Return true when an agent version includes the v0.1.0-beta.2+ idle watermark heartbeat.
 * Legacy v0.1.0-beta.1 devices only advance `logs_flushed_until` on usage uploads.
 */
export function hasIdleHeartbeatSupport(agentVersion: string | null | undefined): boolean {
  if (!agentVersion) return false;
  const trimmed = agentVersion.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(trimmed);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const pre = match[4] ?? null;

  if (major > 0) return true;
  if (minor > 1) return true;
  if (minor < 1) return false;
  if (patch > 0) return true;
  if (pre === null) return true;
  const betaMatch = /^beta\.(\d+)$/i.exec(pre);
  if (betaMatch) {
    return Number(betaMatch[1]) >= 2;
  }
  if (/^rc\./i.test(pre)) return true;
  return false;
}

/**
 * Compute `group_ready_at_ms` and `not_joined_count`:
 * - Evaluates every active member (regardless of share weight).
 * - When all active members have >= 1 active device, returns max of each member's earliest enroll ts.
 */
export function computeGroupReadyAt(
  activeMembers: readonly (string | ActiveMemberRef)[],
  devices: readonly DeviceEnrollRef[],
): GroupReadyResult {
  const activeIds = new Set<string>();
  for (const m of activeMembers) {
    if (typeof m === 'string') {
      if (m.length > 0) activeIds.add(m);
    } else if (
      m &&
      typeof m.user_id === 'string' &&
      m.user_id.length > 0 &&
      (m.status === undefined || m.status === 'active')
    ) {
      activeIds.add(m.user_id);
    }
  }

  if (activeIds.size === 0) {
    return {
      group_ready_at_ms: null,
      not_joined_count: 0,
      active_member_count: 0,
    };
  }

  const earliestByUser = new Map<string, number>();
  for (const d of devices) {
    if (
      !d ||
      d.status !== 'active' ||
      !activeIds.has(d.user_id) ||
      !Number.isFinite(d.enrolled_at_ms) ||
      d.enrolled_at_ms < 0
    ) {
      continue;
    }
    const prev = earliestByUser.get(d.user_id);
    if (prev === undefined || d.enrolled_at_ms < prev) {
      earliestByUser.set(d.user_id, d.enrolled_at_ms);
    }
  }

  let notJoined = 0;
  let maxEarliest = -Infinity;
  for (const uid of activeIds) {
    const earliest = earliestByUser.get(uid);
    if (earliest === undefined) {
      notJoined += 1;
    } else if (earliest > maxEarliest) {
      maxEarliest = earliest;
    }
  }

  return {
    group_ready_at_ms: notJoined === 0 && Number.isFinite(maxEarliest) ? maxEarliest : null,
    not_joined_count: notJoined,
    active_member_count: activeIds.size,
  };
}

/**
 * Verify that every recently online active device capable of idle heartbeats (`>= 0.1.0-beta.2`)
 * has flushed its local log watermark past `lastUsageMs + 60s` (or within the last 25m when idle).
 * Offline devices (>30m unseen) and legacy beta.1 devices never deadlock calibration.
 */
export function areOnlineDevicesFlushed(
  activeMembers: readonly ActiveMemberRef[],
  devices: readonly DeviceEnrollRef[],
  lastUsageMs: number | null,
  nowMs: number,
): boolean {
  const activeIds = new Set<string>();
  for (const m of activeMembers) {
    if (m.status === undefined || m.status === 'active') {
      activeIds.add(m.user_id);
    }
  }
  const onlineFloorMs = nowMs - DEVICE_ONLINE_WINDOW_MS;
  const requiredFlushMs = lastUsageMs !== null ? lastUsageMs + 60_000 : nowMs - 25 * 60_000;

  for (const dev of devices) {
    if (dev.status !== 'active' || !activeIds.has(dev.user_id)) continue;
    if (!hasIdleHeartbeatSupport(dev.agent_version)) continue;
    if (dev.last_seen_at_ms === undefined || !Number.isFinite(dev.last_seen_at_ms)) continue;
    if (dev.last_seen_at_ms < onlineFloorMs) continue;
    if (
      dev.logs_flushed_until_ms === undefined ||
      !Number.isFinite(dev.logs_flushed_until_ms) ||
      dev.logs_flushed_until_ms < requiredFlushMs
    ) {
      return false;
    }
  }
  return true;
}

/** Upsert a device's anchor snapshot into the bounded per-device map (strictly monotonic per device). */
export function upsertDeviceAnchor(
  existing: Record<string, DeviceAnchorSnapshot>,
  deviceId: string,
  snap: DeviceAnchorSnapshot,
): { next: Record<string, DeviceAnchorSnapshot>; accepted: boolean } {
  const prev = existing[deviceId];
  if (prev && snap.observed_at_ms <= prev.observed_at_ms) {
    return { next: existing, accepted: false };
  }
  const next: Record<string, DeviceAnchorSnapshot> = { ...existing, [deviceId]: snap };
  const keys = Object.keys(next);
  if (keys.length > MAX_DEVICE_ANCHORS) {
    keys.sort((a, b) => next[b]!.observed_at_ms - next[a]!.observed_at_ms);
    const trimmed: Record<string, DeviceAnchorSnapshot> = {};
    for (const k of keys.slice(0, MAX_DEVICE_ANCHORS)) {
      trimmed[k] = next[k]!;
    }
    return { next: trimmed, accepted: true };
  }
  return { next, accepted: true };
}

function resetMatchesCycle(
  anchorResetAt: string | null,
  cycleEndIso: string | null,
  windowType: WindowType,
): boolean {
  if (cycleEndIso === null) return anchorResetAt === null;
  if (anchorResetAt === null) return false;
  const aMs = parseUtcMs(anchorResetAt);
  const cMs = parseUtcMs(cycleEndIso);
  if (!Number.isFinite(aMs) || !Number.isFinite(cMs)) return false;
  const tolMs = windowType === '7d' ? 3600_000 : 120_000;
  return Math.abs(aMs - cMs) <= tolMs;
}

/**
 * Aggregate per-device latest anchors into a single cross-device median remaining percentage
 * plus cross-device spread (max - min) to detect persistent single-device offset anomalies.
 */
export function aggregateDeviceAnchors(
  deviceAnchors: Record<string, DeviceAnchorSnapshot>,
  nowMs: number,
  cycleEndIso: string | null,
  windowType: WindowType,
): DeviceAnchorAggregate {
  const sameCycleEntries: Array<[string, DeviceAnchorSnapshot]> = [];
  for (const [devId, snap] of Object.entries(deviceAnchors)) {
    if (!Number.isFinite(snap.remaining_pct) || !Number.isFinite(snap.observed_at_ms)) continue;
    if (!resetMatchesCycle(snap.reset_at, cycleEndIso, windowType)) continue;
    sameCycleEntries.push([devId, snap]);
  }
  if (sameCycleEntries.length === 0) {
    return { medianRemainingPct: null, spreadPp: null, count: 0, freshDeviceIds: [] };
  }

  const freshFloorMs = nowMs - DEVICE_FRESH_WINDOW_MS;
  const fresh = sameCycleEntries.filter(([, s]) => s.observed_at_ms >= freshFloorMs);
  const active = fresh.length > 0 ? fresh : sameCycleEntries;

  const pcts = active.map(([, s]) => s.remaining_pct);
  const median = medianNumber(pcts);
  const minVal = Math.min(...pcts);
  const maxVal = Math.max(...pcts);
  return {
    medianRemainingPct: median,
    spreadPp: active.length >= 2 ? maxVal - minVal : 0,
    count: active.length,
    freshDeviceIds: active.map(([id]) => id).sort(),
  };
}

/** Append a median snapshot to the bounded chronological ring (deduping identical timestamps). */
export function appendMedianSample(
  ring: readonly MedianSample[],
  sample: MedianSample,
): MedianSample[] {
  if (!Number.isFinite(sample.observed_at_ms) || !Number.isFinite(sample.remaining_pct)) {
    return [...ring];
  }
  const copy = ring.map((pt) => ({ ...pt }));
  const existingIdx = copy.findIndex((pt) => pt.observed_at_ms === sample.observed_at_ms);
  if (existingIdx >= 0) {
    copy[existingIdx] = { ...sample };
  } else {
    copy.push({ ...sample });
    copy.sort((a, b) => a.observed_at_ms - b.observed_at_ms);
  }
  return copy.length > MAX_MEDIAN_RING_POINTS
    ? copy.slice(copy.length - MAX_MEDIAN_RING_POINTS)
    : copy;
}

/**
 * Evaluate whether the pool has entered a clean quiet-settled plateau:
 * 1. At least `QUIET_GAP_MS` (30m) elapsed since `lastUsageMs`.
 * 2. At least `MIN_QUIET_SAMPLES` (2) median samples observed after `lastUsageMs + QUIET_GAP_MS`
 *    (within a 30m window of the latest sample).
 * 3. Latest sample did not jump upward by > `MAX_REBOUND_JUMP_PP` (1.0pp) vs the immediately
 *    preceding quiet sample (guards against active large pre-deduct refund bursts while staying
 *    completely immune to Google's normal 0.4-0.5pp replica oscillation).
 * 4. Returns the median of quiet-window samples as `medianRemainingPct`.
 */
export function evaluateQuietWindow(
  medianRing: readonly MedianSample[],
  lastUsageMs: number | null,
  nowMs: number,
): QuietWindowEval {
  if (lastUsageMs !== null && Number.isFinite(lastUsageMs) && nowMs - lastUsageMs < QUIET_GAP_MS) {
    return {
      status: 'active_usage',
      medianRemainingPct: null,
      settledAtMs: null,
      sampleCount: 0,
    };
  }

  const quietStartMs =
    lastUsageMs !== null && Number.isFinite(lastUsageMs) ? lastUsageMs + QUIET_GAP_MS : 0;
  const quietAll = medianRing.filter((pt) => pt.observed_at_ms >= quietStartMs);
  if (quietAll.length < MIN_QUIET_SAMPLES) {
    return {
      status: 'waiting_samples',
      medianRemainingPct: null,
      settledAtMs: null,
      sampleCount: quietAll.length,
    };
  }

  const latest = quietAll[quietAll.length - 1]!;
  const prev = quietAll[quietAll.length - 2]!;
  if (latest.remaining_pct - prev.remaining_pct > MAX_REBOUND_JUMP_PP) {
    return {
      status: 'waiting_rebound',
      medianRemainingPct: null,
      settledAtMs: null,
      sampleCount: quietAll.length,
    };
  }

  const windowFloorMs = latest.observed_at_ms - QUIET_WINDOW_MS;
  const windowSamples = quietAll.filter((pt) => pt.observed_at_ms >= windowFloorMs);
  const chosen = windowSamples.length >= MIN_QUIET_SAMPLES ? windowSamples : quietAll.slice(-6);
  const medianRem = medianNumber(chosen.map((pt) => pt.remaining_pct));
  if (medianRem === null) {
    return {
      status: 'waiting_samples',
      medianRemainingPct: null,
      settledAtMs: null,
      sampleCount: 0,
    };
  }

  return {
    status: 'ready',
    medianRemainingPct: medianRem,
    settledAtMs: latest.observed_at_ms,
    sampleCount: chosen.length,
  };
}

/**
 * Fallback median for a 24/7 non-stop group whose 7D cycle rolled over without ever pausing 30m:
 * computes the median of the last 30m slice of `median_ring` (excluding saturated <= 1% points).
 */
export function computeRolloverFallbackRemaining(
  medianRing: readonly MedianSample[],
): { medianRemainingPct: number; observedAtMs: number } | null {
  const nonSat = medianRing.filter(
    (pt) =>
      Number.isFinite(pt.observed_at_ms) &&
      Number.isFinite(pt.remaining_pct) &&
      pt.remaining_pct > SATURATED_REMAINING_PCT,
  );
  if (nonSat.length === 0) return null;
  const latest = nonSat[nonSat.length - 1]!;
  const floorMs = latest.observed_at_ms - QUIET_WINDOW_MS;
  const slice = nonSat.filter((pt) => pt.observed_at_ms >= floorMs);
  const medianRem = medianNumber(slice.map((pt) => pt.remaining_pct));
  if (medianRem === null || medianRem <= SATURATED_REMAINING_PCT) return null;
  return { medianRemainingPct: medianRem, observedAtMs: latest.observed_at_ms };
}

/**
 * Compute post-trust percentage delta for mid-week partial cycles strictly via same-device
 * subtraction `start(dev) - current(dev)` across overlapping devices (cancelling fixed device
 * offsets 100%), falling back to median subtraction only if no device overlaps.
 */
export function computeSameDeviceDeltaPct(
  startByDevice: Record<string, number>,
  currentDeviceAnchors: Record<string, DeviceAnchorSnapshot>,
  nowMs: number,
  cycleEndIso: string | null,
  fallbackPTrustPct: number | null,
  currentMedianRemPct: number,
): SameDeviceDeltaResult {
  const freshFloorMs = nowMs - DEVICE_FRESH_WINDOW_MS;
  const allOverlap: number[] = [];
  const freshOverlap: number[] = [];

  for (const [devId, startRem] of Object.entries(startByDevice)) {
    const cur = currentDeviceAnchors[devId];
    if (!cur || !Number.isFinite(startRem) || !Number.isFinite(cur.remaining_pct)) continue;
    if (!resetMatchesCycle(cur.reset_at, cycleEndIso, '7d')) continue;
    const delta = Math.max(0, startRem - cur.remaining_pct);
    allOverlap.push(delta);
    if (cur.observed_at_ms >= freshFloorMs) {
      freshOverlap.push(delta);
    }
  }

  const chosen = freshOverlap.length > 0 ? freshOverlap : allOverlap;
  if (chosen.length > 0) {
    const med = medianNumber(chosen) ?? 0;
    return { deltaPct: med, overlappingCount: chosen.length, usedSameDevice: true };
  }

  const pNow = Math.max(0, Math.min(100, 100 - currentMedianRemPct));
  const fallbackDelta = fallbackPTrustPct !== null ? Math.max(0, pNow - fallbackPTrustPct) : 0;
  return { deltaPct: fallbackDelta, overlappingCount: 0, usedSameDevice: false };
}

/** Map a measured used% into its 15%-milestone step index (0 for <15%, 1..6 for 15..90%). */
export function milestoneStepForPct(pMeasuredPct: number): number {
  if (!Number.isFinite(pMeasuredPct) || pMeasuredPct < MILESTONE_STEP_PCT) return 0;
  return Math.min(MAX_MILESTONE_STEP, Math.floor(pMeasuredPct / MILESTONE_STEP_PCT));
}

/** Return the next unreached milestone percentage (15..90), or null once 90% is reached. */
export function nextMilestonePct(lastCalibratedStep: number): number | null {
  const nextStep = Math.max(0, Math.trunc(lastCalibratedStep)) + 1;
  return nextStep <= MAX_MILESTONE_STEP ? nextStep * MILESTONE_STEP_PCT : null;
}

/** Compute member/admin gap breakdown (pre-trust gap + post-trust syncing gap), clamped >= 0. */
export function computeGapBreakdown(input: GapBreakdownInput): GapBreakdown {
  if (!input || !Number.isFinite(input.cap_usd) || input.cap_usd <= 0) {
    return { pre_trust_gap_pct: 0, syncing_pct: 0 };
  }
  let preTrustGapPct = 0;
  if (Number.isFinite(input.p_trust_pct) && Number.isFinite(input.u_pre_usd)) {
    const pTrust = Math.max(0, Math.min(100, input.p_trust_pct));
    const uPre = Math.max(0, input.u_pre_usd);
    preTrustGapPct = Math.max(0, pTrust - (100 * uPre) / input.cap_usd);
  }
  let syncingPct = 0;
  if (Number.isFinite(input.dp_now_pct) && Number.isFinite(input.u_post_received_usd)) {
    const dpNow = Math.max(0, Math.min(100, input.dp_now_pct));
    const uPost = Math.max(0, input.u_post_received_usd);
    syncingPct = Math.max(0, dpNow - (100 * uPost) / input.cap_usd);
  }
  return {
    pre_trust_gap_pct: preTrustGapPct,
    syncing_pct: syncingPct,
  };
}

/**
 * Pure 7D cap decision engine combining:
 * 1. Physical emergency floor rescue (prevents total spend >= 95% cap while official pool > 15%).
 * 2. 15% milestone cadence (`15 -> 30 -> 45 -> 60 -> 75 -> 90%`) with direct `U / P` division.
 * 3. >15% downward plunge confirmation guard (holds active cap and raises `dropAlert`).
 * 4. Anti-lockout floor (`cap >= uTotal` while official remaining > 5%).
 * 5. Strict respect for `manualLocked` (`cap_source === 'admin_override'`).
 */
export function evaluateMilestoneCapDecision(
  input: MilestoneCapDecisionInput,
): MilestoneCapDecision {
  const {
    currentCapUsd,
    currentCapSource,
    manualLocked,
    uTotalUsd,
    uMeasuredUsd,
    pMeasuredPct,
    quietMedianRemainingPct,
    isFullCycle,
    lastCalibratedStep,
    hasActiveDropAlert,
    settledAtIso,
  } = input;

  const pTotalUsedPct = Math.max(0, Math.min(100, 100 - quietMedianRemainingPct));

  // 1. Emergency physical floor rescue (only when not manually locked)
  let workingCapUsd = currentCapUsd;
  let workingCapSource: CapSource = currentCapSource;
  let floorRescued = false;

  if (
    !manualLocked &&
    quietMedianRemainingPct > FLOOR_RESCUE_MIN_REM_PCT &&
    pTotalUsedPct > 1.0 &&
    uTotalUsd >= FLOOR_RESCUE_USAGE_RATIO * workingCapUsd
  ) {
    const floorCap = roundPositiveCapUsd((100 * uTotalUsd) / pTotalUsedPct);
    if (floorCap > workingCapUsd * (1 + WRITE_NOOP_EPS_RATIO)) {
      workingCapUsd = floorCap;
      workingCapSource = 'auto_median';
      floorRescued = true;
    }
  }

  // 2. Check saturation & 15% milestone step
  if (quietMedianRemainingPct <= SATURATED_REMAINING_PCT) {
    return {
      status: 'ready',
      shouldUpdateCap: floorRescued,
      nextCapUsd: workingCapUsd,
      nextCapSource: workingCapSource,
      floorRescued,
      nextCalibratedStep: lastCalibratedStep,
      sample: null,
      dropAlert: null,
      dropBlocked: false,
      recordPoint: floorRescued,
    };
  }

  const currentStep = milestoneStepForPct(pMeasuredPct);
  if (currentStep === 0 || uMeasuredUsd <= 0) {
    return {
      status: 'below_threshold',
      shouldUpdateCap: floorRescued,
      nextCapUsd: workingCapUsd,
      nextCapSource: workingCapSource,
      floorRescued,
      nextCalibratedStep: lastCalibratedStep,
      sample: null,
      dropAlert: null,
      dropBlocked: false,
      recordPoint: floorRescued,
    };
  }

  const crossedNewMilestone = currentStep > lastCalibratedStep;
  const recheckingDropAlert = hasActiveDropAlert && currentStep >= lastCalibratedStep;
  if (!crossedNewMilestone && !recheckingDropAlert) {
    return {
      status: 'ready',
      shouldUpdateCap: floorRescued,
      nextCapUsd: workingCapUsd,
      nextCapSource: workingCapSource,
      floorRescued,
      nextCalibratedStep: lastCalibratedStep,
      sample: null,
      dropAlert: null,
      dropBlocked: false,
      recordPoint: floorRescued,
    };
  }

  const rawImpliedCap = roundPositiveCapUsd((100 * uMeasuredUsd) / pMeasuredPct);
  if (!Number.isFinite(rawImpliedCap) || rawImpliedCap <= 0) {
    return {
      status: 'below_threshold',
      shouldUpdateCap: floorRescued,
      nextCapUsd: workingCapUsd,
      nextCapSource: workingCapSource,
      floorRescued,
      nextCalibratedStep: lastCalibratedStep,
      sample: null,
      dropAlert: null,
      dropBlocked: false,
      recordPoint: floorRescued,
    };
  }

  const sample: CalLastSample = {
    measured_at: settledAtIso,
    p_used_pct: pMeasuredPct,
    u_usd: uMeasuredUsd,
    implied_cap_usd: rawImpliedCap,
    milestone_pct: currentStep * MILESTONE_STEP_PCT,
    is_diff_mode: !isFullCycle,
  };

  const ratioDelta = (rawImpliedCap - workingCapUsd) / workingCapUsd;
  const deviationPct = ratioDelta * 100;

  // 3. Manual lock mode: never auto-change cap, still record sample and raise drop alert if >15% lower
  if (manualLocked) {
    const dropAlert: CalDropAlertState | null =
      ratioDelta < -DROP_CONFIRM_THRESHOLD_RATIO
        ? {
            measured_cap_usd: rawImpliedCap,
            deviation_pct: deviationPct,
            measured_at: settledAtIso,
            p_used_pct: pMeasuredPct,
            u_usd: uMeasuredUsd,
          }
        : null;
    return {
      status: 'ready',
      shouldUpdateCap: false,
      nextCapUsd: workingCapUsd,
      nextCapSource: workingCapSource,
      floorRescued: false,
      nextCalibratedStep: Math.max(lastCalibratedStep, currentStep),
      sample,
      dropAlert,
      dropBlocked: false,
      recordPoint: true,
    };
  }

  // 4. >15% downward plunge guard: hold cap and ask admin to verify missing collectors vs official cut
  if (ratioDelta < -DROP_CONFIRM_THRESHOLD_RATIO) {
    return {
      status: 'ready',
      shouldUpdateCap: floorRescued,
      nextCapUsd: workingCapUsd,
      nextCapSource: workingCapSource,
      floorRescued,
      nextCalibratedStep: lastCalibratedStep,
      sample,
      dropAlert: {
        measured_cap_usd: rawImpliedCap,
        deviation_pct: deviationPct,
        measured_at: settledAtIso,
        p_used_pct: pMeasuredPct,
        u_usd: uMeasuredUsd,
      },
      dropBlocked: true,
      recordPoint: true,
    };
  }

  // 5. Safe automatic update (upward or within -15%), with anti-lockout floor >= uTotal
  let candidateCap = rawImpliedCap;
  if (quietMedianRemainingPct > ANTI_LOCKOUT_MIN_REM_PCT && candidateCap < uTotalUsd) {
    candidateCap = roundPositiveCapUsd(uTotalUsd);
  }

  const significantChange =
    floorRescued ||
    workingCapSource !== 'auto_median' ||
    Math.abs(candidateCap - workingCapUsd) / workingCapUsd >= WRITE_NOOP_EPS_RATIO;

  return {
    status: 'ready',
    shouldUpdateCap: significantChange,
    nextCapUsd: significantChange ? candidateCap : workingCapUsd,
    nextCapSource: 'auto_median',
    floorRescued,
    nextCalibratedStep: Math.max(lastCalibratedStep, currentStep),
    sample,
    dropAlert: null,
    dropBlocked: false,
    recordPoint: true,
  };
}

/** Initialize a fresh `CalV4State`. */
export function initCalV4State(): CalV4State {
  return {
    version: CAL_STATE_VERSION,
    rev: 0,
    cycle_start_at: null,
    cycle_end_at: null,
    is_full_cycle: false,
    trust_start_at: null,
    p_trust_pct: null,
    trust_start_by_device: {},
    device_anchors: {},
    median_ring: [],
    last_calibrated_step: 0,
    last_sample: null,
    drop_alert: null,
    prev_final_cap_usd: null,
    last_eval_at_ms: null,
  };
}

/** Serialize `CalV4State` to JSON with bounded arrays/maps. */
export function serializeCalV4State(state: CalV4State): string {
  const normalized: CalV4State = {
    version: CAL_STATE_VERSION,
    rev: Number.isFinite(state.rev) && state.rev >= 0 ? Math.trunc(state.rev) : 0,
    cycle_start_at: state.cycle_start_at,
    cycle_end_at: state.cycle_end_at,
    is_full_cycle: Boolean(state.is_full_cycle),
    trust_start_at: state.trust_start_at,
    p_trust_pct: state.p_trust_pct,
    trust_start_by_device: { ...state.trust_start_by_device },
    device_anchors: { ...state.device_anchors },
    median_ring: state.median_ring.slice(-MAX_MEDIAN_RING_POINTS).map((pt) => ({
      observed_at_ms: pt.observed_at_ms,
      remaining_pct: pt.remaining_pct,
    })),
    last_calibrated_step: Math.max(
      0,
      Math.min(MAX_MILESTONE_STEP, Math.trunc(state.last_calibrated_step || 0)),
    ),
    last_sample: state.last_sample ? { ...state.last_sample } : null,
    drop_alert: state.drop_alert ? { ...state.drop_alert } : null,
    prev_final_cap_usd: state.prev_final_cap_usd,
    last_eval_at_ms: state.last_eval_at_ms,
  };
  if (typeof state.fin_token === 'string' && state.fin_token.length > 0) {
    normalized.fin_token = state.fin_token;
  }
  return JSON.stringify(normalized);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function finiteNumberOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function nonEmptyStringOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function parseDeviceAnchors(raw: unknown): Record<string, DeviceAnchorSnapshot> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, DeviceAnchorSnapshot> = {};
  for (const [devId, item] of Object.entries(raw)) {
    if (!devId || !isPlainObject(item)) continue;
    const rem = finiteNumberOrNull(item.remaining_pct);
    const obs = finiteNumberOrNull(item.observed_at_ms);
    if (rem === null || rem < 0 || rem > 100 || obs === null) continue;
    out[devId] = {
      remaining_pct: rem,
      reset_at: nonEmptyStringOrNull(item.reset_at),
      observed_at_ms: obs,
      source: nonEmptyStringOrNull(item.source) ?? 't3_cache',
    };
  }
  return out;
}

function parseTrustByDevice(raw: unknown): Record<string, number> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, number> = {};
  for (const [devId, val] of Object.entries(raw)) {
    const n = finiteNumberOrNull(val);
    if (devId && n !== null && n >= 0 && n <= 100) {
      out[devId] = n;
    }
  }
  return out;
}

function parseMedianRing(raw: unknown): MedianSample[] {
  if (!Array.isArray(raw)) return [];
  const valid: MedianSample[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const obs = finiteNumberOrNull(item.observed_at_ms);
    const rem = finiteNumberOrNull(item.remaining_pct);
    if (obs === null || rem === null || rem < 0 || rem > 100) continue;
    valid.push({ observed_at_ms: obs, remaining_pct: rem });
  }
  valid.sort((a, b) => a.observed_at_ms - b.observed_at_ms);
  return valid.slice(-MAX_MEDIAN_RING_POINTS);
}

function parseLastSample(raw: unknown): CalLastSample | null {
  if (!isPlainObject(raw)) return null;
  const measuredAt = nonEmptyStringOrNull(raw.measured_at);
  const pUsed = finiteNumberOrNull(raw.p_used_pct);
  const uUsd = finiteNumberOrNull(raw.u_usd);
  const cap = finiteNumberOrNull(raw.implied_cap_usd);
  const milestone = finiteNumberOrNull(raw.milestone_pct);
  if (
    !measuredAt ||
    pUsed === null ||
    pUsed < 0 ||
    pUsed > 100 ||
    uUsd === null ||
    uUsd < 0 ||
    cap === null ||
    cap <= 0 ||
    milestone === null
  ) {
    return null;
  }
  return {
    measured_at: measuredAt,
    p_used_pct: pUsed,
    u_usd: uUsd,
    implied_cap_usd: cap,
    milestone_pct: Math.max(0, Math.min(100, Math.trunc(milestone))),
    is_diff_mode: Boolean(raw.is_diff_mode),
  };
}

function parseDropAlert(raw: unknown): CalDropAlertState | null {
  if (!isPlainObject(raw)) return null;
  const cap = finiteNumberOrNull(raw.measured_cap_usd);
  const dev = finiteNumberOrNull(raw.deviation_pct);
  const measuredAt = nonEmptyStringOrNull(raw.measured_at);
  const pUsed = finiteNumberOrNull(raw.p_used_pct);
  const uUsd = finiteNumberOrNull(raw.u_usd);
  if (cap === null || cap <= 0 || dev === null || !measuredAt || pUsed === null || uUsd === null) {
    return null;
  }
  return {
    measured_cap_usd: cap,
    deviation_pct: dev,
    measured_at: measuredAt,
    p_used_pct: pUsed,
    u_usd: uUsd,
  };
}

/** Tolerant deserializer for `cal4:{pool}:{window}` JSON state. */
export function deserializeCalV4State(rawJson: string | null | undefined): CalV4State {
  const fallback = initCalV4State();
  if (!rawJson || typeof rawJson !== 'string') return fallback;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return fallback;
  }

  if (!isPlainObject(parsed) || parsed.version !== CAL_STATE_VERSION) {
    return fallback;
  }

  const trustStartAt = nonEmptyStringOrNull(parsed.trust_start_at);
  const rawPTrust = finiteNumberOrNull(parsed.p_trust_pct);
  const hasTrust =
    trustStartAt !== null && rawPTrust !== null && rawPTrust >= 0 && rawPTrust <= 100;
  const rawPrevFinal = finiteNumberOrNull(parsed.prev_final_cap_usd);
  const rev = finiteNumberOrNull(parsed.rev);
  const step = finiteNumberOrNull(parsed.last_calibrated_step);
  const finToken = nonEmptyStringOrNull(parsed.fin_token);

  return {
    version: CAL_STATE_VERSION,
    rev: rev !== null && rev >= 0 ? Math.trunc(rev) : 0,
    cycle_start_at: nonEmptyStringOrNull(parsed.cycle_start_at),
    cycle_end_at: nonEmptyStringOrNull(parsed.cycle_end_at),
    is_full_cycle: Boolean(parsed.is_full_cycle),
    trust_start_at: hasTrust ? trustStartAt : null,
    p_trust_pct: hasTrust ? rawPTrust : null,
    trust_start_by_device: hasTrust ? parseTrustByDevice(parsed.trust_start_by_device) : {},
    device_anchors: parseDeviceAnchors(parsed.device_anchors),
    median_ring: parseMedianRing(parsed.median_ring),
    last_calibrated_step:
      step !== null ? Math.max(0, Math.min(MAX_MILESTONE_STEP, Math.trunc(step))) : 0,
    last_sample: parseLastSample(parsed.last_sample),
    drop_alert: parseDropAlert(parsed.drop_alert),
    prev_final_cap_usd: rawPrevFinal !== null && rawPrevFinal > 0 ? rawPrevFinal : null,
    last_eval_at_ms: finiteNumberOrNull(parsed.last_eval_at_ms),
    ...(finToken !== null ? { fin_token: finToken } : {}),
  };
}
