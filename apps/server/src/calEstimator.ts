import { toUtcIso } from './defaults.js';
import type { PoolId, WindowType } from './types.js';

/** Schema version for serialized `cal3:{pool}:{window}` internal estimator state. */
export const CAL_V3_STATE_VERSION = 3;

/** Maximum number of anchor samples retained in the fixed-size same-cycle ring buffer. */
export const MAX_RING_POINTS = 16;

/** Cold-start default boundary / in-flight error (pp) for 7d windows. */
export const DEFAULT_INFLIGHT_PP_7D = 0.5;

/** Cold-start default boundary / in-flight error (pp) for 5h windows. */
export const DEFAULT_INFLIGHT_PP_5H = 1.5;

/** Minimum floor (pp) for the online-learned boundary error delta. */
export const DELTA_FLOOR_PP = 0.1;

/** Upper sanity bound (pp) for the online-learned boundary error delta. */
export const DELTA_CEIL_PP = 15.0;

/** Safety floor on observation relative std dev to prevent degenerate zero-variance updates. */
export const MIN_OBS_REL_SD = 0.005;

/** Minimum upward rebound (pp) after an anchor to classify that anchor as a pre-deduct dip. */
export const REBOUND_FILTER_TOLERANCE_PP = 0.05;

/** Minimum distinct remaining_pct values needed before raising a coarse-granularity warning. */
export const GRANULARITY_MIN_DISTINCT_VALUES = 3;

/**
 * Inflated relative std dev for a 7d cycle prior derived from the previous cycle's finalized cap.
 * At delta = 0.5pp, live data reaches 50% weight at ΔP = 2.5pp and 80% weight at ΔP = 5pp, so each
 * week relearns within a few hours of usage while staying smooth at cycle open.
 */
export const PRIOR_CYCLE_REL_SD_7D = 0.2;

/**
 * Inflated relative std dev for a 5h cycle prior derived from the previous cycle's finalized cap.
 * Chosen via multi-cycle 5h simulation (see `calibration-sim.test.ts` Scenario g):
 * - 5h windows roll over ~33x more often than 7d, experience ~3x larger boundary jitter in pp
 *   (`DEFAULT_INFLIGHT_PP_5H = 1.5pp`), and frequently close with light usage (6-18pp).
 * - Compared to 0.20, 0.12 cuts steady-state false deviation alerts roughly in half (~1.3% vs ~2.3%
 *   at 0.3pp jitter; ~4.6% vs ~9.1% at 0.45pp jitter) and limits random walk across quiet 5h cycles
 *   (RMS ~1.8-2.4%), while still tracking a 15-25% official cap cut to within 10% in 30-40 min
 *   (learned delta) or <2h (cold delta) with <1.8% end-of-cycle error.
 */
export const PRIOR_CYCLE_REL_SD_5H = 0.12;

/**
 * Relative std dev for a cold-start plan preset prior when no previous finalized cycle exists.
 */
export const PRIOR_PRESET_REL_SD = 0.5;

/**
 * Minimum post-trust official usage delta ΔP_post (percentage points) required before fusing
 * a live/closed observation into the cycle estimate. Below 2pp, denominator jitter and single
 * in-flight requests dominate `100 * U_post / ΔP_post`, so `estimateCycle` keeps the prior.
 * Set below `DEVIATION_MIN_DP_PP` (5pp) so the estimate smoothly tracks data before alerts gate on.
 */
export const MIN_DP_POST_PCT = 2.0;

/** Minimum post-trust official usage delta ΔP_post (pp) required for a D6 deviation alert. */
export const DEVIATION_MIN_DP_PP = 5.0;

/** Relative deviation threshold (8%) for a D6 deviation alert: `|C_live - C_prev| / C_prev > 0.08`. */
export const DEVIATION_THRESHOLD = 0.08;

/** Skip official anchors at/below 0.5% remaining: post-exhaustion cumulative ratios are biased. */
export const SATURATED_REMAINING_PCT = 0.5;

/** Bucket width for `cap_points`: 7d -> 1 hour, 5h -> 10 minutes. */
export const CAP_POINT_BUCKET_MS_7D = 60 * 60 * 1000;
export const CAP_POINT_BUCKET_MS_5H = 10 * 60 * 1000;

const SQRT_HALF_PI = Math.sqrt(Math.PI / 2);
const DELTA_EMA_ALPHA = 0.12;
const DELTA_PRIOR_DECAY_N = 4.0;
const DELTA_CLIP_SIGMA = 4.0;
const DELTA_CLIP_FLOOR_PP = 2.0;
const GRANULARITY_COARSE_STEPS = [20, 10, 5, 1] as const;
const GRANULARITY_GRID_EPS = 1e-4;

/** Fixed-size ring buffer entry for a same-cycle official quota anchor. */
export interface RingAnchorSample {
  observed_at_ms: number;
  remaining_pct: number;
}

/** Diagnostic result of the coarse-granularity self-check on observed remaining_pct values. */
export interface GranularityCheckResult {
  coarse_warning: boolean;
  inferred_step_pp: number | null;
  distinct_count: number;
}

/**
 * Online estimator state for boundary error delta (pp), learned from residual dispersion
 * of consecutive same-cycle post-trust observations.
 */
export interface DeltaState {
  /** Current effective boundary error estimate (pp), clamped to [DELTA_FLOOR_PP, DELTA_CEIL_PP]. */
  est_pp: number;
  /** Number of consecutive same-cycle residual pairs ingested. */
  n: number;
  /** Exponential moving average of clipped |residual| in pp, or null before first pair. */
  ema_abs_pp: number | null;
  /** Cycle + trust-start identifier of the last observation used for consecutive pairing. */
  prev_cycle_id: string | null;
  /** Post-trust ΔP of the last observation in prev_cycle_id. */
  prev_used_pct: number | null;
  /** Post-trust cumulative reported USD of the last observation in prev_cycle_id. */
  prev_cum_usd: number | null;
  /** Optional anchor timestamp (ms) of the last observation to skip duplicate polls. */
  prev_observed_at_ms: number | null;
}

export interface DeltaUpdateInput {
  cycleId: string;
  usedPct: number;
  cumulativeUsd: number;
  observedAtMs?: number;
}

export interface DeltaDiagnostics {
  est_pp: number;
  n: number;
  learned: boolean;
}

export interface ActiveMemberRef {
  user_id: string;
  /** Optional status filter; omitted or `'active'` is treated as an active member. */
  status?: string;
}

export interface DeviceEnrollRef {
  user_id: string;
  status: string;
  /** Device enrollment timestamp in Unix milliseconds (UTC). */
  enrolled_at_ms: number;
}

export interface GroupReadyResult {
  /**
   * Max over active members of each member's earliest active-device `enrolled_at_ms`.
   * `null` if there are zero active members OR if any active member has no active device.
   */
  group_ready_at_ms: number | null;
  /** Count of active members currently lacking any valid active device. */
  not_joined_count: number;
  /** Total distinct active members evaluated (includes weight-0 active members). */
  active_member_count: number;
}

export interface TrustStartAnchor {
  observed_at_ms: number;
  remaining_pct: number;
  /** Official used percentage at trust start: `100 - remaining_pct`, in `[0, 100]`. */
  p_trust_pct: number;
}

export interface SelectTrustStartOptions {
  /**
   * Optional manual "Relearn" timestamp (D8) in Unix ms. When provided, trust start is pushed
   * to the first valid settled anchor at/after `max(cycleStartMs, groupReadyAtMs, manualResetAtMs)`.
   */
  manualResetAtMs?: number | null;
  /** Skip anchors with `remaining_pct <= saturatedRemainingPct` (defaults to `SATURATED_REMAINING_PCT`). */
  saturatedRemainingPct?: number;
  /** Rebound tolerance (pp) for pre-deduct dip filtering (defaults to `REBOUND_FILTER_TOLERANCE_PP`). */
  reboundTolerancePp?: number;
}

/** Pure Calibration v3 cap estimate `{ cap_usd, rel_sd }`. */
export interface CycleEstimate {
  cap_usd: number;
  rel_sd: number;
}

/** Cumulative post-trust observation for a single settlement within a cycle. */
export interface CycleObservation {
  /** Deduplicated reported usage USD for events in `(trust_start_at, settled_at]`. */
  u_post_usd: number;
  /** Official used percentage delta since trust start: `P_settled - P_trust` (in pp). */
  dp_post_pct: number;
  /** Current learned (or cold-start) boundary error estimate δ (in pp). */
  delta_pp: number;
}

export interface EstimateCycleOptions {
  /** Override minimum ΔP_post threshold (pp). Defaults to `MIN_DP_POST_PCT` (2.0pp). */
  minDpPostPct?: number;
}

/** Real-time D6 deviation alert evaluation result. */
export interface DeviationAlert {
  /** True iff prev final exists, `dpPostPct >= DEVIATION_MIN_DP_PP`, and `|dev| > DEVIATION_THRESHOLD`. */
  active: boolean;
  /** Signed percentage deviation `((C_live - C_prev) / C_prev) * 100`, or `null` if no valid prev/live cap. */
  deviation_pct: number | null;
}

/** Inputs to compute the D7 ledger gap breakdown after trust start. */
export interface GapBreakdownInput {
  /** Official used percentage at trust start (`100 - remaining_pct_at_trust_start`), in `[0, 100]`. */
  p_trust_pct: number;
  /** Reported usage USD attributed before trust start (backfill + pre-trust live). */
  u_pre_usd: number;
  /** Official used percentage delta from trust start to latest reading: `max(0, P_now - P_trust)`. */
  dp_now_pct: number;
  /** Reported usage USD received by server for post-trust events so far. */
  u_post_received_usd: number;
  /** Current cap estimate `C` in USD. */
  cap_usd: number;
}

/** D7 gap breakdown (percentage points, always >= 0). */
export interface GapBreakdown {
  /** Unaccounted pre-trust official usage: `max(0, P_trust - 100 * U_pre / C)`. */
  pre_trust_gap_pct: number;
  /** Post-trust in-flight / syncing lag: `max(0, ΔP_now - 100 * U_post_received / C)`. */
  syncing_pct: number;
}

/**
 * Fixed-size serializable internal Calibration v3 estimator state stored in `config_kv`
 * under `cal3:{pool}:{window}` (D9: UI-facing cycle history and curve points live in
 * `cap_cycles` and `cap_points`, not KV).
 */
export interface CalV3State {
  version: number;
  rev: number;
  delta: DeltaState;
  cycle_start_at: string | null;
  cycle_end_at: string | null;
  trust_start_at: string | null;
  p_trust_pct: number | null;
  manual_reset_at_ms: number | null;
  prev_final_cap_usd: number | null;
  last_settled_at_ms: number | null;
  last_settled_obs_ms: number | null;
  ring: RingAnchorSample[];
  /** Unique per-attempt token written by closed-cycle finalization to guard ledger CAS. */
  fin_token?: string | null;
}

/** Canonical `config_kv` key for internal Calibration v3 estimator state. */
export function cal3KvKey(poolId: PoolId, windowType: WindowType): string {
  return `cal3:${poolId}:${windowType}`;
}

/** Cold-start default boundary / in-flight error (pp) by window type. */
export function defaultDeltaPp(windowType: WindowType): number {
  return windowType === '5h' ? DEFAULT_INFLIGHT_PP_5H : DEFAULT_INFLIGHT_PP_7D;
}

/** Bucket a UTC timestamp (ms) into the `cap_points.point_at` bucket (7d -> 1h, 5h -> 10m). */
export function bucketCapPointAtMs(ms: number, windowType: WindowType): number {
  const stepMs = windowType === '5h' ? CAP_POINT_BUCKET_MS_5H : CAP_POINT_BUCKET_MS_7D;
  return Math.floor(ms / stepMs) * stepMs;
}

/** Bucket a UTC timestamp (ms) into a UTC ISO string for `cap_points.point_at`. */
export function bucketCapPointAt(ms: number, windowType: WindowType): string {
  return toUtcIso(bucketCapPointAtMs(ms, windowType));
}

/**
 * Granularity self-check for official remaining_pct observations (full float expected).
 * Does NOT apply coarse crossing-interval estimation; only returns a warning flag if observed
 * values unexpectedly appear quantized to coarse steps (1pp, 5pp, 10pp, 20pp).
 */
export function checkGranularity(values: readonly number[]): GranularityCheckResult {
  const valid = values.filter((v) => Number.isFinite(v) && v >= 0 && v <= 100);
  const distinct = new Set<number>();
  const nonBoundaryDistinct = new Set<number>();

  for (const v of valid) {
    const key = Math.round(v * 10_000);
    distinct.add(key);
    if (v > GRANULARITY_GRID_EPS && v < 100 - GRANULARITY_GRID_EPS) {
      nonBoundaryDistinct.add(key);
    }
  }

  if (distinct.size < GRANULARITY_MIN_DISTINCT_VALUES || nonBoundaryDistinct.size < 2) {
    return {
      coarse_warning: false,
      inferred_step_pp: null,
      distinct_count: distinct.size,
    };
  }

  for (const step of GRANULARITY_COARSE_STEPS) {
    const allAligned = valid.every((v) => {
      const ratio = v / step;
      return Math.abs(ratio - Math.round(ratio)) <= GRANULARITY_GRID_EPS;
    });
    if (allAligned) {
      return {
        coarse_warning: true,
        inferred_step_pp: step,
        distinct_count: distinct.size,
      };
    }
  }

  return {
    coarse_warning: false,
    inferred_step_pp: null,
    distinct_count: distinct.size,
  };
}

/** Initialize online delta learner state at the cold-start window constant. */
export function initDeltaState(windowType: WindowType): DeltaState {
  return {
    est_pp: Math.max(DELTA_FLOOR_PP, defaultDeltaPp(windowType)),
    n: 0,
    ema_abs_pp: null,
    prev_cycle_id: null,
    prev_used_pct: null,
    prev_cum_usd: null,
    prev_observed_at_ms: null,
  };
}

/**
 * Update the online boundary error estimate `delta` (pp) from consecutive same-cycle
 * post-trust observations.
 *
 * Uses the C-invariant normalized residual between consecutive observations (U1, P1) and (U2, P2):
 *   lambda = U1 / U2
 *   e = (P1 - lambda * P2) / sqrt(1 + lambda^2)
 * Because C cancels out identically, E[e] = 0 and Var(e) = delta^2 even while C is uncalibrated.
 * Dispersion is tracked via a clipped exponential moving average of |e| scaled by sqrt(pi/2),
 * smoothly blended from the cold-start default and floored at DELTA_FLOOR_PP (0.1pp).
 */
export function updateDelta(
  state: DeltaState,
  input: DeltaUpdateInput,
  windowType: WindowType,
): DeltaState {
  const defaultPp = Math.max(DELTA_FLOOR_PP, defaultDeltaPp(windowType));

  if (
    !input.cycleId ||
    !Number.isFinite(input.usedPct) ||
    !Number.isFinite(input.cumulativeUsd) ||
    input.usedPct <= 0 ||
    input.usedPct > 100 ||
    input.cumulativeUsd <= 0
  ) {
    return {
      ...state,
      prev_cycle_id: null,
      prev_used_pct: null,
      prev_cum_usd: null,
      prev_observed_at_ms: null,
    };
  }

  const obsAtMs =
    input.observedAtMs !== undefined && Number.isFinite(input.observedAtMs)
      ? input.observedAtMs
      : null;

  // Skip exact duplicate anchor polls so idle re-settlements never crush delta to the floor.
  if (
    state.prev_cycle_id === input.cycleId &&
    ((obsAtMs !== null && state.prev_observed_at_ms === obsAtMs) ||
      (state.prev_cum_usd !== null &&
        state.prev_used_pct !== null &&
        Math.abs(input.cumulativeUsd - state.prev_cum_usd) < 1e-9 &&
        Math.abs(input.usedPct - state.prev_used_pct) < 1e-9))
  ) {
    return { ...state };
  }

  let nNext = state.n;
  let emaAbsNext = state.ema_abs_pp;
  let estNext = state.est_pp;

  if (
    state.prev_cycle_id === input.cycleId &&
    state.prev_used_pct !== null &&
    state.prev_cum_usd !== null &&
    state.prev_cum_usd > 0 &&
    input.cumulativeUsd >= state.prev_cum_usd
  ) {
    const lambda = state.prev_cum_usd / input.cumulativeUsd;
    const rawResidual = state.prev_used_pct - lambda * input.usedPct;
    const normResidual = rawResidual / Math.sqrt(1 + lambda * lambda);

    const clipLimit = Math.max(DELTA_CLIP_SIGMA * state.est_pp, DELTA_CLIP_FLOOR_PP);
    const absE = Math.min(Math.abs(normResidual), clipLimit);

    nNext = state.n + 1;
    if (emaAbsNext === null) {
      emaAbsNext = absE;
    } else {
      const alpha = Math.max(DELTA_EMA_ALPHA, 1 / nNext);
      emaAbsNext = (1 - alpha) * emaAbsNext + alpha * absE;
    }

    const sampleDelta = SQRT_HALF_PI * emaAbsNext;
    const priorWeight = Math.exp(-nNext / DELTA_PRIOR_DECAY_N);
    const blended = priorWeight * defaultPp + (1 - priorWeight) * sampleDelta;
    estNext = Math.min(DELTA_CEIL_PP, Math.max(DELTA_FLOOR_PP, blended));
  }

  return {
    est_pp: estNext,
    n: nNext,
    ema_abs_pp: emaAbsNext,
    prev_cycle_id: input.cycleId,
    prev_used_pct: input.usedPct,
    prev_cum_usd: input.cumulativeUsd,
    prev_observed_at_ms: obsAtMs,
  };
}

/** Return diagnostics for the online delta learner. */
export function getDeltaDiagnostics(state: DeltaState): DeltaDiagnostics {
  return {
    est_pp: state.est_pp,
    n: state.n,
    learned: state.n > 0,
  };
}

/**
 * Append an official anchor sample to a fixed-size monotonic same-cycle ring buffer (<= 16 points).
 * Rejects invalid or out-of-order (<= latest timestamp) samples without mutating the input array.
 */
export function appendRingSample(
  ring: readonly RingAnchorSample[],
  sample: RingAnchorSample,
  maxSize = MAX_RING_POINTS,
): RingAnchorSample[] {
  const cap = Math.max(1, Math.min(MAX_RING_POINTS, Math.trunc(maxSize)));
  if (
    !Number.isFinite(sample.observed_at_ms) ||
    !Number.isFinite(sample.remaining_pct) ||
    sample.remaining_pct < 0 ||
    sample.remaining_pct > 100
  ) {
    return ring.slice(-cap);
  }

  const last = ring.length > 0 ? ring[ring.length - 1] : null;
  if (last && sample.observed_at_ms <= last.observed_at_ms) {
    return ring.slice(-cap);
  }

  const next = [
    ...ring,
    { observed_at_ms: sample.observed_at_ms, remaining_pct: sample.remaining_pct },
  ];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/**
 * Select the latest settled anchor from a same-cycle ring buffer with observed_at_ms <= settleHorizonMs,
 * skipping anchors that were visibly pre-deduct dips (a later anchor in the same cycle rebounded higher).
 */
export function selectSettledAnchor(
  ring: readonly RingAnchorSample[],
  settleHorizonMs: number,
): RingAnchorSample | null {
  if (ring.length === 0 || !Number.isFinite(settleHorizonMs)) return null;

  const suffixMaxAfter = Array.from<number>({ length: ring.length }).fill(-Infinity);
  let runningMax = -Infinity;
  for (let i = ring.length - 1; i >= 0; i--) {
    suffixMaxAfter[i] = runningMax;
    if (ring[i].remaining_pct > runningMax) {
      runningMax = ring[i].remaining_pct;
    }
  }

  for (let i = ring.length - 1; i >= 0; i--) {
    const pt = ring[i];
    if (pt.observed_at_ms > settleHorizonMs) continue;
    const reboundedLater = suffixMaxAfter[i] > pt.remaining_pct + REBOUND_FILTER_TOLERANCE_PP;
    if (!reboundedLater) {
      return pt;
    }
  }

  return null;
}

/**
 * Compute `group_ready_at_ms` and `not_joined_count` per D2 & D7:
 * - Evaluates every distinct active member (`status` omitted or `'active'`, regardless of weight).
 * - For each active member, finds the earliest valid `enrolled_at_ms` among their `'active'` devices.
 * - If every active member has >= 1 active device, `group_ready_at_ms` is the max of those earliest
 *   timestamps and `not_joined_count = 0`. Otherwise `group_ready_at_ms = null`.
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
 * Filter a same-cycle anchor buffer to valid samples sorted ascending by `observed_at_ms`,
 * excluding non-finite/out-of-range points, saturated anchors (`remaining_pct <= 0.5%`),
 * and visible pre-deduct dips (where a later anchor in the same cycle rebounded higher).
 */
export function filterValidAnchors(
  ring: readonly RingAnchorSample[],
  options?: { saturatedRemainingPct?: number; reboundTolerancePp?: number },
): RingAnchorSample[] {
  if (ring.length === 0) return [];

  const satPct =
    options?.saturatedRemainingPct !== undefined && Number.isFinite(options.saturatedRemainingPct)
      ? options.saturatedRemainingPct
      : SATURATED_REMAINING_PCT;
  const reboundTol =
    options?.reboundTolerancePp !== undefined && Number.isFinite(options.reboundTolerancePp)
      ? Math.max(0, options.reboundTolerancePp)
      : REBOUND_FILTER_TOLERANCE_PP;

  const validRaw: RingAnchorSample[] = [];
  for (const pt of ring) {
    if (
      !pt ||
      !Number.isFinite(pt.observed_at_ms) ||
      !Number.isFinite(pt.remaining_pct) ||
      pt.remaining_pct < 0 ||
      pt.remaining_pct > 100
    ) {
      continue;
    }
    validRaw.push(pt);
  }
  if (validRaw.length === 0) return [];

  let isSorted = true;
  for (let i = 1; i < validRaw.length; i++) {
    if (validRaw[i].observed_at_ms < validRaw[i - 1].observed_at_ms) {
      isSorted = false;
      break;
    }
  }
  const ordered = isSorted
    ? validRaw
    : [...validRaw].sort((a, b) => a.observed_at_ms - b.observed_at_ms);

  const suffixMaxAfter = Array.from<number>({ length: ordered.length }).fill(-Infinity);
  let runningMax = -Infinity;
  for (let i = ordered.length - 1; i >= 0; i--) {
    suffixMaxAfter[i] = runningMax;
    if (ordered[i].remaining_pct > runningMax) {
      runningMax = ordered[i].remaining_pct;
    }
  }

  const out: RingAnchorSample[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const pt = ordered[i];
    if (pt.remaining_pct <= satPct) continue;
    const reboundedLater = suffixMaxAfter[i] > pt.remaining_pct + reboundTol;
    if (!reboundedLater) {
      out.push(pt);
    }
  }
  return out;
}

/**
 * Select the per-cycle trust start anchor per D2 & D8:
 * the first valid (non-rebounded, non-saturated) settled official anchor with
 *   `max(cycleStartMs, groupReadyAtMs, manualResetAtMs?) <= observed_at_ms <= settleHorizonMs`.
 *
 * Returns `null` if the group is not ready (`groupReadyAtMs === null`), any timestamp guard is
 * invalid, or no settled valid anchor exists yet at/after the floor.
 */
export function selectTrustStart(
  ring: readonly RingAnchorSample[],
  cycleStartMs: number,
  groupReadyAtMs: number | null,
  settleHorizonMs: number,
  options?: SelectTrustStartOptions,
): TrustStartAnchor | null {
  if (
    ring.length === 0 ||
    groupReadyAtMs === null ||
    !Number.isFinite(cycleStartMs) ||
    !Number.isFinite(groupReadyAtMs) ||
    Number.isNaN(settleHorizonMs) ||
    settleHorizonMs === Number.NEGATIVE_INFINITY
  ) {
    return null;
  }

  let floorMs = Math.max(cycleStartMs, groupReadyAtMs);
  if (options?.manualResetAtMs !== undefined && options.manualResetAtMs !== null) {
    if (!Number.isFinite(options.manualResetAtMs)) {
      return null;
    }
    floorMs = Math.max(floorMs, options.manualResetAtMs);
  }

  if (settleHorizonMs < floorMs) {
    return null;
  }

  const valid = filterValidAnchors(ring, {
    saturatedRemainingPct: options?.saturatedRemainingPct,
    reboundTolerancePp: options?.reboundTolerancePp,
  });

  for (const pt of valid) {
    if (pt.observed_at_ms < floorMs) continue;
    if (pt.observed_at_ms > settleHorizonMs) break;
    return {
      observed_at_ms: pt.observed_at_ms,
      remaining_pct: pt.remaining_pct,
      p_trust_pct: Math.max(0, Math.min(100, 100 - pt.remaining_pct)),
    };
  }

  return null;
}

/**
 * Select the latest valid (non-rebounded, non-saturated) settled anchor with
 * `observed_at_ms <= settleHorizonMs` and optionally strictly after `afterObservedAtMs`.
 */
export function selectLatestSettledAnchor(
  ring: readonly RingAnchorSample[],
  settleHorizonMs: number,
  options?: {
    afterObservedAtMs?: number;
    saturatedRemainingPct?: number;
    reboundTolerancePp?: number;
  },
): RingAnchorSample | null {
  if (
    ring.length === 0 ||
    Number.isNaN(settleHorizonMs) ||
    settleHorizonMs === Number.NEGATIVE_INFINITY
  ) {
    return null;
  }
  const afterMs = options?.afterObservedAtMs;
  if (afterMs !== undefined && !Number.isFinite(afterMs)) {
    return null;
  }

  const valid = filterValidAnchors(ring, {
    saturatedRemainingPct: options?.saturatedRemainingPct,
    reboundTolerancePp: options?.reboundTolerancePp,
  });

  for (let i = valid.length - 1; i >= 0; i--) {
    const pt = valid[i];
    if (pt.observed_at_ms > settleHorizonMs) continue;
    if (afterMs !== undefined && pt.observed_at_ms <= afterMs) return null;
    return pt;
  }

  return null;
}

/**
 * Build the start-of-cycle prior per D3:
 * - When `prevFinalCapUsd` is a finite positive number, uses it with relative std dev inflated to
 *   `PRIOR_CYCLE_REL_SD_7D` (0.20) or `PRIOR_CYCLE_REL_SD_5H` (0.12) so every cycle relearns cleanly.
 * - Otherwise (first cycle / missing prior), falls back to `presetCapUsd` with `PRIOR_PRESET_REL_SD` (0.50).
 */
export function cyclePrior(
  prevFinalCapUsd: number | null,
  presetCapUsd: number,
  windowType: WindowType,
): CycleEstimate {
  if (prevFinalCapUsd !== null && Number.isFinite(prevFinalCapUsd) && prevFinalCapUsd > 0) {
    return {
      cap_usd: prevFinalCapUsd,
      rel_sd: windowType === '5h' ? PRIOR_CYCLE_REL_SD_5H : PRIOR_CYCLE_REL_SD_7D,
    };
  }

  if (!Number.isFinite(presetCapUsd) || presetCapUsd <= 0) {
    throw new RangeError(`presetCapUsd must be a finite positive number, got ${presetCapUsd}`);
  }

  return {
    cap_usd: presetCapUsd,
    rel_sd: PRIOR_PRESET_REL_SD,
  };
}

/**
 * Compute the current cycle cap estimate via log-space precision-weighted fusion of `prior`
 * and the latest post-trust cumulative observation `obs` (recomputed from scratch at every settle):
 *   c_obs   = 100 * u_post_usd / dp_post_pct
 *   s_obs   = max(MIN_OBS_REL_SD, clamp(delta_pp, DELTA_FLOOR_PP, DELTA_CEIL_PP) / dp_post_pct)
 *   tau_0   = 1 / prior.rel_sd^2
 *   tau_obs = 1 / s_obs^2
 *   ln(C)   = (tau_0 * ln(prior.cap_usd) + tau_obs * ln(c_obs)) / (tau_0 + tau_obs)
 *   rel_sd  = 1 / sqrt(tau_0 + tau_obs)
 *
 * Ignores `obs` and returns `prior` unchanged whenever `obs` is null/undefined, `u_post_usd <= 0`,
 * `dp_post_pct < minDpPostPct` (default `MIN_DP_POST_PCT = 2.0pp`), `dp_post_pct > 100`,
 * `delta_pp < 0`, or any field is non-finite.
 */
export function estimateCycle(
  prior: CycleEstimate,
  obs: CycleObservation | null | undefined,
  options?: EstimateCycleOptions,
): CycleEstimate {
  if (
    !prior ||
    !Number.isFinite(prior.cap_usd) ||
    prior.cap_usd <= 0 ||
    !Number.isFinite(prior.rel_sd) ||
    prior.rel_sd <= 0
  ) {
    throw new RangeError(
      `prior must have finite positive cap_usd and rel_sd, got (${prior?.cap_usd}, ${prior?.rel_sd})`,
    );
  }

  const fallback: CycleEstimate = { cap_usd: prior.cap_usd, rel_sd: prior.rel_sd };
  if (!obs) return fallback;

  const minDp =
    options?.minDpPostPct !== undefined &&
    Number.isFinite(options.minDpPostPct) &&
    options.minDpPostPct > 0
      ? options.minDpPostPct
      : MIN_DP_POST_PCT;

  if (
    !Number.isFinite(obs.u_post_usd) ||
    obs.u_post_usd <= 0 ||
    !Number.isFinite(obs.dp_post_pct) ||
    obs.dp_post_pct < minDp ||
    obs.dp_post_pct > 100 ||
    !Number.isFinite(obs.delta_pp) ||
    obs.delta_pp < 0
  ) {
    return fallback;
  }

  const cObs = (100 * obs.u_post_usd) / obs.dp_post_pct;
  if (!Number.isFinite(cObs) || cObs <= 0) {
    return fallback;
  }

  const effectiveDeltaPp = Math.min(DELTA_CEIL_PP, Math.max(DELTA_FLOOR_PP, obs.delta_pp));
  const obsRelSd = Math.max(MIN_OBS_REL_SD, effectiveDeltaPp / obs.dp_post_pct);

  const priorPrec = 1 / (prior.rel_sd * prior.rel_sd);
  const obsPrec = 1 / (obsRelSd * obsRelSd);
  const totalPrec = priorPrec + obsPrec;

  const muPost = (priorPrec * Math.log(prior.cap_usd) + obsPrec * Math.log(cObs)) / totalPrec;
  const capPost = Math.exp(muPost);
  const relSdPost = 1 / Math.sqrt(totalPrec);

  if (!Number.isFinite(capPost) || capPost <= 0 || !Number.isFinite(relSdPost)) {
    return fallback;
  }

  return {
    cap_usd: capPost,
    rel_sd: relSdPost,
  };
}

/**
 * Evaluate the real-time D6 deviation alert state (stateless, auto-clearing):
 * active iff `prevFinalCapUsd` is valid, `dpPostPct >= DEVIATION_MIN_DP_PP` (5pp),
 * and `|C_live - C_prev| / C_prev > DEVIATION_THRESHOLD` (8%).
 *
 * Returns `deviation_pct` as signed percentage points (e.g. `-12.5` for 12.5% below previous cycle),
 * or `null` when either `live` or `prevFinalCapUsd` is missing/invalid.
 */
export function evaluateDeviation(
  live: CycleEstimate | { cap_usd: number } | number | null,
  prevFinalCapUsd: number | null,
  dpPostPct: number,
): DeviationAlert {
  const liveCapUsd = typeof live === 'number' ? live : (live?.cap_usd ?? null);

  if (
    liveCapUsd === null ||
    !Number.isFinite(liveCapUsd) ||
    liveCapUsd <= 0 ||
    prevFinalCapUsd === null ||
    !Number.isFinite(prevFinalCapUsd) ||
    prevFinalCapUsd <= 0
  ) {
    return { active: false, deviation_pct: null };
  }

  const ratio = (liveCapUsd - prevFinalCapUsd) / prevFinalCapUsd;
  const deviationPct = ratio * 100;
  const active =
    Number.isFinite(dpPostPct) &&
    dpPostPct >= DEVIATION_MIN_DP_PP &&
    Math.abs(ratio) > DEVIATION_THRESHOLD;

  return {
    active,
    deviation_pct: deviationPct,
  };
}

/**
 * Compute the D7 gap breakdown after trust start (all outputs clamped to >= 0):
 * - `pre_trust_gap_pct = max(0, p_trust_pct - 100 * u_pre_usd / cap_usd)`
 * - `syncing_pct       = max(0, dp_now_pct - 100 * u_post_received_usd / cap_usd)`
 *
 * Returns `{ pre_trust_gap_pct: 0, syncing_pct: 0 }` when `cap_usd` is non-positive/non-finite;
 * guards each component independently against NaN/Infinity inputs.
 */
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

/** Initialize a fresh fixed-size serializable `CalV3State`. */
export function initCalV3State(windowType: WindowType): CalV3State {
  return {
    version: CAL_V3_STATE_VERSION,
    rev: 0,
    delta: initDeltaState(windowType),
    cycle_start_at: null,
    cycle_end_at: null,
    trust_start_at: null,
    p_trust_pct: null,
    manual_reset_at_ms: null,
    prev_final_cap_usd: null,
    last_settled_at_ms: null,
    last_settled_obs_ms: null,
    ring: [],
  };
}

/** Serialize `CalV3State` to JSON (enforcing fixed-size ring <= MAX_RING_POINTS). */
export function serializeCalV3State(state: CalV3State): string {
  const normalized: CalV3State = {
    version: CAL_V3_STATE_VERSION,
    rev: Number.isFinite(state.rev) && state.rev >= 0 ? Math.trunc(state.rev) : 0,
    delta: { ...state.delta },
    cycle_start_at: state.cycle_start_at,
    cycle_end_at: state.cycle_end_at,
    trust_start_at: state.trust_start_at,
    p_trust_pct: state.p_trust_pct,
    manual_reset_at_ms: state.manual_reset_at_ms,
    prev_final_cap_usd: state.prev_final_cap_usd,
    last_settled_at_ms: state.last_settled_at_ms,
    last_settled_obs_ms: state.last_settled_obs_ms,
    ring: state.ring.slice(-MAX_RING_POINTS).map((pt) => ({
      observed_at_ms: pt.observed_at_ms,
      remaining_pct: pt.remaining_pct,
    })),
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

function nonNegIntOrDefault(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : fallback;
}

function nonEmptyStringOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function parseDeltaState(raw: unknown, windowType: WindowType): DeltaState {
  const fallback = initDeltaState(windowType);
  if (!isPlainObject(raw)) return fallback;
  const estPp = finiteNumberOrNull(raw.est_pp);
  if (estPp === null || estPp < DELTA_FLOOR_PP || estPp > DELTA_CEIL_PP) {
    return fallback;
  }
  const n = nonNegIntOrDefault(raw.n, 0);
  const emaAbs = finiteNumberOrNull(raw.ema_abs_pp);
  const prevCycleId = nonEmptyStringOrNull(raw.prev_cycle_id);
  const prevUsedPct = finiteNumberOrNull(raw.prev_used_pct);
  const prevCumUsd = finiteNumberOrNull(raw.prev_cum_usd);
  const prevObsAt = finiteNumberOrNull(raw.prev_observed_at_ms);

  const hasValidPrev =
    prevCycleId !== null &&
    prevUsedPct !== null &&
    prevUsedPct > 0 &&
    prevUsedPct <= 100 &&
    prevCumUsd !== null &&
    prevCumUsd > 0;

  return {
    est_pp: estPp,
    n,
    ema_abs_pp: emaAbs !== null && emaAbs >= 0 ? emaAbs : null,
    prev_cycle_id: hasValidPrev ? prevCycleId : null,
    prev_used_pct: hasValidPrev ? prevUsedPct : null,
    prev_cum_usd: hasValidPrev ? prevCumUsd : null,
    prev_observed_at_ms: hasValidPrev ? prevObsAt : null,
  };
}

function parseRing(raw: unknown): RingAnchorSample[] {
  if (!Array.isArray(raw)) return [];
  const valid: RingAnchorSample[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const obsAt = finiteNumberOrNull(item.observed_at_ms);
    const remPct = finiteNumberOrNull(item.remaining_pct);
    if (obsAt === null || remPct === null || remPct < 0 || remPct > 100) continue;
    valid.push({ observed_at_ms: obsAt, remaining_pct: remPct });
  }
  valid.sort((a, b) => a.observed_at_ms - b.observed_at_ms);

  const deduped: RingAnchorSample[] = [];
  for (const pt of valid) {
    if (deduped.length > 0 && deduped[deduped.length - 1].observed_at_ms === pt.observed_at_ms) {
      deduped[deduped.length - 1] = pt;
    } else {
      deduped.push(pt);
    }
  }
  return deduped.length > MAX_RING_POINTS
    ? deduped.slice(deduped.length - MAX_RING_POINTS)
    : deduped;
}

/**
 * Tolerant deserializer for `cal3:{pool}:{window}` JSON state.
 * Never throws on malformed, partial, legacy v1/v2, or corrupted KV payloads; falls back cleanly
 * to a fresh `CalV3State`.
 */
export function deserializeCalV3State(
  rawJson: string | null | undefined,
  windowType: WindowType,
): CalV3State {
  const fallback = initCalV3State(windowType);
  if (!rawJson || typeof rawJson !== 'string') {
    return fallback;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return fallback;
  }

  if (!isPlainObject(parsed) || parsed.version !== CAL_V3_STATE_VERSION) {
    return fallback;
  }

  const trustStartAt = nonEmptyStringOrNull(parsed.trust_start_at);
  const rawPTrust = finiteNumberOrNull(parsed.p_trust_pct);
  const hasTrust =
    trustStartAt !== null && rawPTrust !== null && rawPTrust >= 0 && rawPTrust <= 100;
  const rawPrevFinal = finiteNumberOrNull(parsed.prev_final_cap_usd);
  const finToken = nonEmptyStringOrNull(parsed.fin_token);

  return {
    version: CAL_V3_STATE_VERSION,
    rev: nonNegIntOrDefault(parsed.rev, 0),
    delta: parseDeltaState(parsed.delta, windowType),
    cycle_start_at: nonEmptyStringOrNull(parsed.cycle_start_at),
    cycle_end_at: nonEmptyStringOrNull(parsed.cycle_end_at),
    trust_start_at: hasTrust ? trustStartAt : null,
    p_trust_pct: hasTrust ? rawPTrust : null,
    manual_reset_at_ms: finiteNumberOrNull(parsed.manual_reset_at_ms),
    prev_final_cap_usd: rawPrevFinal !== null && rawPrevFinal > 0 ? rawPrevFinal : null,
    last_settled_at_ms: finiteNumberOrNull(parsed.last_settled_at_ms),
    last_settled_obs_ms: finiteNumberOrNull(parsed.last_settled_obs_ms),
    ring: parseRing(parsed.ring),
    ...(finToken !== null ? { fin_token: finToken } : {}),
  };
}
