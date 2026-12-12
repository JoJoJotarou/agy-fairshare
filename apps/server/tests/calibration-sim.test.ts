import { describe, expect, it } from 'vitest';
import {
  appendRingSample,
  bucketCapPointAt,
  CAL_V3_STATE_VERSION,
  cal3KvKey,
  checkGranularity,
  computeGapBreakdown,
  computeGroupReadyAt,
  cyclePrior,
  DEFAULT_INFLIGHT_PP_5H,
  DEFAULT_INFLIGHT_PP_7D,
  DELTA_FLOOR_PP,
  deserializeCalV3State,
  estimateCycle,
  evaluateDeviation,
  getDeltaDiagnostics,
  initCalV3State,
  initDeltaState,
  MAX_RING_POINTS,
  PRIOR_CYCLE_REL_SD_5H,
  selectLatestSettledAnchor,
  selectSettledAnchor,
  selectTrustStart,
  serializeCalV3State,
  updateDelta,
  type CalV3State,
  type CycleEstimate,
  type DeltaState,
  type DeviceEnrollRef,
  type RingAnchorSample,
  type TrustStartAnchor,
} from '../src/calEstimator.js';
import type { WindowType } from '../src/types.js';

// ---------------------------------------------------------------------------
// Deterministic PRNG (Mulberry32) + Gaussian Box-Muller
// ---------------------------------------------------------------------------

function createRng(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = (mean = 0, sd = 1): number => {
    const u1 = Math.max(1e-12, next());
    const u2 = next();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return mean + sd * z;
  };
  const uniform = (min: number, max: number): number => min + (max - min) * next();
  return { next, normal, uniform };
}

// ---------------------------------------------------------------------------
// Calibration v3 Offline Discrete-Event Simulation Harness
// ---------------------------------------------------------------------------

interface SimMemberV3 {
  id: string;
  /** Time (sec from cycle start) when member becomes status='active'. Can be negative (pre-existing). */
  joinedActiveAtSec: number;
  /** Time (sec from cycle start) when member's earliest active device enrolls. null = never enrolls. */
  deviceEnrolledAtSec: number | null;
  /** Upload flush lag in seconds (logs_flushed_until = now - uploadDelaySec). */
  uploadDelaySec: number;
}

interface SimRequest {
  memberId: string;
  startSec: number;
  endSec: number;
  quotaUsd: number;
  /** Extra pre-deduct USD held during [startSec, reboundEndSec] and refunded afterward. */
  preDeductExtraUsd: number;
  reboundEndSec: number;
}

interface SimAnchorPoint {
  tSec: number;
  remainingPct: number;
  trueUsedPct: number;
}

interface SimOutage {
  memberId: string;
  startSec: number;
  endSec: number;
  /** Time (sec) when the forgotten device finishes backfilling all outage events. */
  backfillAtSec: number;
}

interface SimV3Config {
  name: string;
  windowType: WindowType;
  cycleId?: string;
  seed: number;
  trueCapUsd: number;
  prevFinalCapUsd: number | null;
  presetCapUsd: number;
  /** Optional override for prior rel_sd (used in Scenario g parameter sweep). */
  priorRelSdOverride?: number;
  /** Optional mid-cycle official cap change at driftAtSec -> driftNewCapUsd. */
  driftAtSec?: number;
  driftNewCapUsd?: number;
  /** false = incremental burn-rate change (realistic); true = immediate remaining% rescale. */
  driftRescaleRemaining?: boolean;
  durationSec: number;
  anchorIntervalSec: number;
  members: SimMemberV3[];
  officialJitterPp: number;
  requests: SimRequest[];
  /** Multiplicative bias on pre-trust backfill U_pre (1.0 = exact, 0.85 = -15%, 1.15 = +15%). */
  preTrustBackfillFactor?: number;
  /** Optional forgotten-collector outage + later backfill for one member. */
  outage?: SimOutage;
  /** Optional carried-over delta learner state across cycles. */
  initialDelta?: DeltaState;
  /** Optional settle throttle override (defaults to 600s = 10 min). */
  settleThrottleSec?: number;
}

interface SimV3Metrics {
  name: string;
  /** Elapsed sec from trust start until |C - target| / target <= 10%. */
  timeTo10PctFromTrustSec: number | null;
  /** Elapsed sec from trust start until |C - target| / target <= 3%. */
  timeTo3PctFromTrustSec: number | null;
  /** Elapsed sec from cycle start until |C - target| / target <= 10%. */
  timeTo10PctFromStartSec: number | null;
  finalCapUsd: number;
  finalRelSd: number;
  /** Signed relative error vs targetCap (`driftNewCapUsd ?? trueCapUsd`). */
  finalError: number;
  minCapUsd: number;
  maxCapUsd: number;
  trustStartSec: number | null;
  pTrustPct: number | null;
  maxUsedPct: number;
  maxDpPostPct: number;
  maxNotJoinedCount: number;
  alertEverActive: boolean;
  alertCheckCount: number;
  alertActiveCount: number;
  finalAlertActive: boolean;
  finalDeviationPct: number | null;
  finalPreTrustGapPct: number;
  maxSyncingPct: number;
  finalSyncingPct: number;
  /** Number of settlements after outage.backfillAtSec until |C - truth|/truth <= 3% and alert clears. */
  settlesToRecoverAfterBackfill: number | null;
  /** True if C ever departed from prior while trustStart was null. */
  changedBeforeTrustStart: boolean;
  /** True if C stayed equal to prior whenever notJoinedCount > 0. */
  heldPriorWhileNotJoined: boolean;
  deltaState: DeltaState;
}

const CYCLE_EPOCH_SEC = 1_796_000_000; // realistic UTC epoch seconds (~2026-12)
const SETTLE_THROTTLE_SEC = 600; // 10 min
const FLUSH_SAFETY_MARGIN_SEC = 120; // 2 min

function buildAnchorsV3(cfg: SimV3Config): {
  anchors: SimAnchorPoint[];
  executedRequests: SimRequest[];
} {
  const rng = createRng(cfg.seed ^ 0x9e3779b9);

  const executedRequests: SimRequest[] = [];
  let permanentUsedPct = 0;
  let preDriftUsd = 0;
  let rescaledApplied = false;

  for (const req of cfg.requests) {
    const isPostDrift = cfg.driftAtSec !== undefined && req.startSec >= cfg.driftAtSec;
    if (
      isPostDrift &&
      !rescaledApplied &&
      cfg.driftNewCapUsd &&
      (cfg.driftRescaleRemaining ?? false)
    ) {
      permanentUsedPct = (100 * preDriftUsd) / cfg.driftNewCapUsd;
      rescaledApplied = true;
    }
    const reqCap = isPostDrift && cfg.driftNewCapUsd ? cfg.driftNewCapUsd : cfg.trueCapUsd;
    const nextUsed = permanentUsedPct + (100 * req.quotaUsd) / reqCap;
    if (nextUsed >= 95.0) break;
    executedRequests.push(req);
    permanentUsedPct = nextUsed;
    if (!isPostDrift) preDriftUsd += req.quotaUsd;
  }

  const anchors: SimAnchorPoint[] = [];
  for (let t = cfg.anchorIntervalSec; t <= cfg.durationSec; t += cfg.anchorIntervalSec) {
    let usedPct = 0;
    const isPostDrift = cfg.driftAtSec !== undefined && t >= cfg.driftAtSec;
    const capNow = isPostDrift && cfg.driftNewCapUsd ? cfg.driftNewCapUsd : cfg.trueCapUsd;

    for (const req of executedRequests) {
      if (req.startSec > t) continue;
      let reqCap = cfg.trueCapUsd;
      if (isPostDrift && cfg.driftNewCapUsd) {
        if (cfg.driftRescaleRemaining ?? false) {
          reqCap = capNow;
        } else {
          reqCap = req.startSec >= cfg.driftAtSec! ? cfg.driftNewCapUsd : cfg.trueCapUsd;
        }
      }

      if (req.endSec <= t) {
        usedPct += (100 * req.quotaUsd) / reqCap;
        if (req.preDeductExtraUsd > 0 && t < req.reboundEndSec) {
          usedPct += (100 * req.preDeductExtraUsd) / reqCap;
        }
      } else {
        const frac = Math.min(
          1,
          Math.max(0.25, (t - req.startSec) / Math.max(1, req.endSec - req.startSec)),
        );
        usedPct += (100 * (req.quotaUsd * frac + req.preDeductExtraUsd)) / reqCap;
      }
    }

    const jitter = cfg.officialJitterPp > 0 ? rng.normal(0, cfg.officialJitterPp) : 0;
    const observedUsedPct = Math.min(99.5, Math.max(0, usedPct + jitter));
    const remainingPct = Math.max(0, Math.min(100, 100 - observedUsedPct));
    anchors.push({ tSec: t, remainingPct, trueUsedPct: usedPct });
  }

  return { anchors, executedRequests };
}

function runV3Cycle(cfg: SimV3Config): SimV3Metrics {
  const { anchors, executedRequests } = buildAnchorsV3(cfg);
  const memberById = new Map(cfg.members.map((m) => [m.id, m]));
  const basePrior = cyclePrior(cfg.prevFinalCapUsd, cfg.presetCapUsd, cfg.windowType);
  const prior: CycleEstimate =
    cfg.priorRelSdOverride !== undefined
      ? { cap_usd: basePrior.cap_usd, rel_sd: cfg.priorRelSdOverride }
      : basePrior;

  let deltaState: DeltaState = cfg.initialDelta ?? initDeltaState(cfg.windowType);
  let ring: RingAnchorSample[] = [];
  let trustStart: TrustStartAnchor | null = null;
  let currentEst: CycleEstimate = { ...prior };
  let lastSettledAtSec = -Infinity;

  const targetCap = cfg.driftNewCapUsd ?? cfg.trueCapUsd;
  const throttleSec = cfg.settleThrottleSec ?? SETTLE_THROTTLE_SEC;
  const backfillFactor = cfg.preTrustBackfillFactor ?? 1.0;

  let timeTo10PctFromTrustSec: number | null = null;
  let timeTo3PctFromTrustSec: number | null = null;
  let timeTo10PctFromStartSec: number | null = null;
  let minCapUsd = currentEst.cap_usd;
  let maxCapUsd = currentEst.cap_usd;
  let maxDpPostPct = 0;
  let maxNotJoinedCount = 0;
  let alertEverActive = false;
  let alertCheckCount = 0;
  let alertActiveCount = 0;
  let finalAlertActive = false;
  let finalDeviationPct: number | null = null;
  let finalPreTrustGapPct = 0;
  let maxSyncingPct = 0;
  let finalSyncingPct = 0;
  let changedBeforeTrustStart = false;
  let heldPriorWhileNotJoined = true;
  let settlesSinceBackfill = 0;
  let settlesToRecoverAfterBackfill: number | null = null;

  const isRequestReceivedByServer = (req: SimRequest, nowSec: number): boolean => {
    const member = memberById.get(req.memberId);
    if (!member) return false;
    // Member must have enrolled a device by nowSec (pre-trust events are backfilled upon enrollment)
    if (member.deviceEnrolledAtSec === null || member.deviceEnrolledAtSec > nowSec) {
      return false;
    }
    // Temporary forgotten-collector outage until backfillAtSec
    if (
      cfg.outage &&
      req.memberId === cfg.outage.memberId &&
      req.endSec >= cfg.outage.startSec &&
      req.endSec <= cfg.outage.endSec &&
      nowSec < cfg.outage.backfillAtSec
    ) {
      return false;
    }
    // Normal upload lag: server receives event at endSec + uploadDelaySec
    return req.endSec + member.uploadDelaySec <= nowSec;
  };

  const cycleStartMs = CYCLE_EPOCH_SEC * 1000;
  for (const pt of anchors) {
    const nowSec = pt.tSec;
    const nowMs = cycleStartMs + nowSec * 1000;
    ring = appendRingSample(ring, {
      observed_at_ms: nowMs,
      remaining_pct: pt.remainingPct,
    });

    // Active members & enrolled devices at nowSec
    const activeMembers = cfg.members
      .filter((m) => m.joinedActiveAtSec <= nowSec)
      .map((m) => ({ user_id: m.id, status: 'active' as const }));
    const activeDevices: DeviceEnrollRef[] = cfg.members
      .filter((m) => m.deviceEnrolledAtSec !== null && m.deviceEnrolledAtSec <= nowSec)
      .map((m) => ({
        user_id: m.id,
        status: 'active',
        enrolled_at_ms: cycleStartMs + m.deviceEnrolledAtSec! * 1000,
      }));

    const ready = computeGroupReadyAt(activeMembers, activeDevices);
    maxNotJoinedCount = Math.max(maxNotJoinedCount, ready.not_joined_count);

    // Compute settle horizon across currently active members' active devices
    const activeDeviceMembers = cfg.members.filter(
      (m) =>
        m.joinedActiveAtSec <= nowSec &&
        m.deviceEnrolledAtSec !== null &&
        m.deviceEnrolledAtSec <= nowSec,
    );

    if (ready.group_ready_at_ms === null) {
      // Group not ready (at least one active member has no device) -> reset trust start, hold prior
      trustStart = null;
      currentEst = { ...prior };
      if (
        Math.abs(currentEst.cap_usd - prior.cap_usd) > 1e-9 ||
        Math.abs(currentEst.rel_sd - prior.rel_sd) > 1e-9
      ) {
        heldPriorWhileNotJoined = false;
      }
      continue;
    }

    const minFlushedSec = Math.min(...activeDeviceMembers.map((m) => nowSec - m.uploadDelaySec));
    const settleHorizonMs = cycleStartMs + (minFlushedSec - FLUSH_SAFETY_MARGIN_SEC) * 1000;

    // Establish (or re-establish if group_ready_at moved later after a new member joined) trust start
    const floorMs = Math.max(cycleStartMs, ready.group_ready_at_ms);
    if (trustStart === null || trustStart.observed_at_ms < floorMs) {
      trustStart = selectTrustStart(ring, cycleStartMs, ready.group_ready_at_ms, settleHorizonMs);
      if (trustStart === null) {
        currentEst = { ...prior };
      }
    }

    if (trustStart === null) {
      if (Math.abs(currentEst.cap_usd - prior.cap_usd) > 1e-9) {
        changedBeforeTrustStart = true;
      }
      continue;
    }

    const trustStartSec = (trustStart.observed_at_ms - cycleStartMs) / 1000;

    // Throttled live settlement (<= every 10 minutes), recomputed from scratch
    if (nowSec - lastSettledAtSec >= throttleSec) {
      const settled = selectLatestSettledAnchor(ring, settleHorizonMs, {
        afterObservedAtMs: trustStart.observed_at_ms,
      });

      if (settled) {
        lastSettledAtSec = nowSec;
        const settledSec = (settled.observed_at_ms - cycleStartMs) / 1000;
        const dpPostPct = trustStart.remaining_pct - settled.remaining_pct;

        let uPostSettled = 0;
        for (const req of executedRequests) {
          if (
            req.endSec > trustStartSec &&
            req.endSec <= settledSec &&
            isRequestReceivedByServer(req, nowSec)
          ) {
            uPostSettled += req.quotaUsd;
          }
        }

        if (dpPostPct > 0 && uPostSettled > 0) {
          maxDpPostPct = Math.max(maxDpPostPct, dpPostPct);
          deltaState = updateDelta(
            deltaState,
            {
              cycleId: cfg.cycleId ?? `${cfg.name}:${trustStart.observed_at_ms}`,
              usedPct: dpPostPct,
              cumulativeUsd: uPostSettled,
              observedAtMs: settled.observed_at_ms,
            },
            cfg.windowType,
          );
        }

        currentEst = estimateCycle(prior, {
          u_post_usd: uPostSettled,
          dp_post_pct: dpPostPct,
          delta_pp: deltaState.est_pp,
        });

        const alert = evaluateDeviation(currentEst, cfg.prevFinalCapUsd, dpPostPct);
        if (dpPostPct >= 5 && cfg.prevFinalCapUsd !== null) {
          alertCheckCount += 1;
          if (alert.active) alertActiveCount += 1;
        }
        if (alert.active) alertEverActive = true;
        finalAlertActive = alert.active;
        finalDeviationPct = alert.deviation_pct;

        if (cfg.outage && nowSec >= cfg.outage.backfillAtSec) {
          settlesSinceBackfill += 1;
          if (
            settlesToRecoverAfterBackfill === null &&
            Math.abs(currentEst.cap_usd - cfg.trueCapUsd) / cfg.trueCapUsd <= 0.03 &&
            !alert.active
          ) {
            settlesToRecoverAfterBackfill = settlesSinceBackfill;
          }
        }
      }
    }

    // Real-time D7 gap breakdown at `nowSec`
    let uPreUsd = 0;
    let uPostReceivedUsd = 0;
    for (const req of executedRequests) {
      if (req.endSec <= trustStartSec) {
        if (isRequestReceivedByServer(req, nowSec)) {
          uPreUsd += req.quotaUsd * backfillFactor;
        }
      } else if (req.endSec <= nowSec && isRequestReceivedByServer(req, nowSec)) {
        uPostReceivedUsd += req.quotaUsd;
      }
    }
    const pNowPct = 100 - pt.remainingPct;
    const dpNowPct = Math.max(0, pNowPct - trustStart.p_trust_pct);
    const gap = computeGapBreakdown({
      p_trust_pct: trustStart.p_trust_pct,
      u_pre_usd: uPreUsd,
      dp_now_pct: dpNowPct,
      u_post_received_usd: uPostReceivedUsd,
      cap_usd: currentEst.cap_usd,
    });
    finalPreTrustGapPct = gap.pre_trust_gap_pct;
    maxSyncingPct = Math.max(maxSyncingPct, gap.syncing_pct);
    finalSyncingPct = gap.syncing_pct;

    minCapUsd = Math.min(minCapUsd, currentEst.cap_usd);
    maxCapUsd = Math.max(maxCapUsd, currentEst.cap_usd);

    const relErr = Math.abs(currentEst.cap_usd - targetCap) / targetCap;
    if (relErr <= 0.1) {
      if (timeTo10PctFromStartSec === null) {
        timeTo10PctFromStartSec = nowSec;
      }
      if (timeTo10PctFromTrustSec === null && nowSec >= trustStartSec) {
        timeTo10PctFromTrustSec = nowSec - trustStartSec;
      }
    }
    if (relErr <= 0.03 && timeTo3PctFromTrustSec === null && nowSec >= trustStartSec) {
      timeTo3PctFromTrustSec = nowSec - trustStartSec;
    }
  }

  const maxUsedPct = anchors.reduce((m, a) => Math.max(m, 100 - a.remainingPct), 0);

  return {
    name: cfg.name,
    timeTo10PctFromTrustSec,
    timeTo3PctFromTrustSec,
    timeTo10PctFromStartSec,
    finalCapUsd: currentEst.cap_usd,
    finalRelSd: currentEst.rel_sd,
    finalError: (currentEst.cap_usd - targetCap) / targetCap,
    minCapUsd,
    maxCapUsd,
    trustStartSec: trustStart ? (trustStart.observed_at_ms - cycleStartMs) / 1000 : null,
    pTrustPct: trustStart ? trustStart.p_trust_pct : null,
    maxUsedPct,
    maxDpPostPct,
    maxNotJoinedCount,
    alertEverActive,
    alertCheckCount,
    alertActiveCount,
    finalAlertActive,
    finalDeviationPct,
    finalPreTrustGapPct,
    maxSyncingPct,
    finalSyncingPct,
    settlesToRecoverAfterBackfill,
    changedBeforeTrustStart,
    heldPriorWhileNotJoined,
    deltaState,
  };
}

function fmtDuration(sec: number | null): string {
  if (sec === null) return 'n/a';
  if (sec < 3600) return `${(sec / 60).toFixed(0)}m`;
  return `${(sec / 3600).toFixed(1)}h`;
}

function printMetricLine(m: SimV3Metrics, extra = ''): void {
  const errPct = `${m.finalError >= 0 ? '+' : ''}${(m.finalError * 100).toFixed(2)}%`;
  const alertStr = m.alertEverActive
    ? `fired(${m.finalAlertActive ? 'active' : 'cleared'})`
    : 'none';
  console.log(
    `[cal-v3 sim] ${m.name} | t<=10%=${fmtDuration(m.timeTo10PctFromTrustSec)} | final=$${m.finalCapUsd.toFixed(1)} (${errPct}, ±${(m.finalRelSd * 100).toFixed(1)}%) | alert=${alertStr}${extra ? ` | ${extra}` : ''}`,
  );
}

// ---------------------------------------------------------------------------
// Deterministic Request Stream Generators
// ---------------------------------------------------------------------------

function makeReadyMembers(
  uploadDelays?: Partial<Record<string, number>>,
  enrolledAtSec = -3600,
): SimMemberV3[] {
  return ['alice', 'bob', 'carol', 'dave'].map((id) => ({
    id,
    joinedActiveAtSec: -86_400,
    deviceEnrolledAtSec: enrolledAtSec,
    uploadDelaySec: uploadDelays?.[id] ?? 30,
  }));
}

function generateSporadic7dRequests(
  seed: number,
  durationSec: number,
  memberIds: string[],
  costScale = 1.0,
  tailQuietSec = 600,
): SimRequest[] {
  const rng = createRng(seed);
  const reqs: SimRequest[] = [];
  let t = 600;
  while (t < durationSec - tailQuietSec) {
    const burstCount = Math.floor(rng.uniform(4, 11));
    for (let i = 0; i < burstCount && t < durationSec - tailQuietSec; i++) {
      const dur = Math.round(rng.uniform(10, 45));
      const cost = rng.uniform(0.6, 2.0) * costScale;
      const memberId = memberIds[Math.floor(rng.next() * memberIds.length)];
      reqs.push({
        memberId,
        startSec: t,
        endSec: t + dur,
        quotaUsd: cost,
        preDeductExtraUsd: rng.uniform(0, 0.4) * costScale,
        reboundEndSec: t + dur + 15,
      });
      t += Math.round(rng.uniform(40, 140));
    }
    t += Math.round(rng.uniform(1800, 7200));
  }
  return reqs;
}

function generate5hRequests(
  seed: number,
  durationSec: number,
  memberIds: string[],
  targetSpendUsd: number,
): SimRequest[] {
  const rng = createRng(seed);
  const reqs: SimRequest[] = [];
  const count = Math.max(12, Math.round(targetSpendUsd / 1.2));
  const spacing = (durationSec - 900) / count;
  let t = 300;
  for (let i = 0; i < count && t < durationSec - 420; i++) {
    const dur = Math.round(rng.uniform(10, 35));
    const cost = (targetSpendUsd / count) * rng.uniform(0.7, 1.3);
    const memberId = memberIds[Math.floor(rng.next() * memberIds.length)];
    reqs.push({
      memberId,
      startSec: Math.round(t),
      endSec: Math.round(t) + dur,
      quotaUsd: cost,
      preDeductExtraUsd: rng.uniform(0, 0.25),
      reboundEndSec: Math.round(t) + dur + 15,
    });
    t += spacing * rng.uniform(0.5, 1.5);
  }
  return reqs;
}

// ---------------------------------------------------------------------------
// 1. Calibration v3 Simulation Scenarios (a - g)
// ---------------------------------------------------------------------------

describe('Calibration v3 simulation scenarios (a-g)', () => {
  it('Scenario a: normal sporadic use, full cycle set up before cycle start', () => {
    const members = makeReadyMembers();
    const durationSec = 7 * 86_400;
    const requests = generateSporadic7dRequests(
      101,
      durationSec,
      members.map((m) => m.id),
      1.6,
    );

    // Cold start (no prev final; preset $1500 vs true $2400)
    const cold = runV3Cycle({
      name: 'a-normal-cold-start',
      windowType: '7d',
      seed: 101,
      trueCapUsd: 2_400,
      prevFinalCapUsd: null,
      presetCapUsd: 1_500,
      durationSec,
      anchorIntervalSec: 300,
      members,
      officialJitterPp: 0.08,
      requests,
    });
    printMetricLine(
      cold,
      `trustAt=${fmtDuration(cold.trustStartSec)} preGap=${cold.finalPreTrustGapPct.toFixed(2)}pp`,
    );

    expect(cold.trustStartSec).not.toBeNull();
    expect(cold.trustStartSec!).toBeLessThanOrEqual(600);
    expect(cold.timeTo10PctFromTrustSec).not.toBeNull();
    expect(cold.timeTo10PctFromTrustSec!).toBeLessThan(12 * 3600);
    expect(Math.abs(cold.finalError)).toBeLessThan(0.02);
    expect(cold.finalPreTrustGapPct).toBeLessThan(0.2);
    expect(cold.alertEverActive).toBe(false);

    // Week 2 steady state (prevFinal from Week 1, no cap change)
    const week2 = runV3Cycle({
      name: 'a-normal-week2-steady',
      windowType: '7d',
      seed: 102,
      trueCapUsd: 2_400,
      prevFinalCapUsd: cold.finalCapUsd,
      presetCapUsd: 1_500,
      durationSec,
      anchorIntervalSec: 300,
      members,
      officialJitterPp: 0.08,
      requests: generateSporadic7dRequests(
        102,
        durationSec,
        members.map((m) => m.id),
        1.6,
      ),
      initialDelta: cold.deltaState,
    });
    printMetricLine(week2, `preGap=${week2.finalPreTrustGapPct.toFixed(2)}pp`);

    expect(Math.abs(week2.finalError)).toBeLessThan(0.02);
    expect(week2.alertEverActive).toBe(false);
    expect(week2.finalPreTrustGapPct).toBeLessThan(0.2);
  });

  it('Scenario b: mid-week setup (day ~3.5) with ±15% backfill error — C unaffected, pre_trust_gap_pct accurate', () => {
    const durationSec = 7 * 86_400;
    const readyAtSec = Math.round(3.5 * 86_400);
    const members: SimMemberV3[] = [
      {
        id: 'alice',
        joinedActiveAtSec: -86_400,
        deviceEnrolledAtSec: 3.0 * 86_400,
        uploadDelaySec: 30,
      },
      {
        id: 'bob',
        joinedActiveAtSec: -86_400,
        deviceEnrolledAtSec: 3.2 * 86_400,
        uploadDelaySec: 30,
      },
      {
        id: 'carol',
        joinedActiveAtSec: -86_400,
        deviceEnrolledAtSec: 3.3 * 86_400,
        uploadDelaySec: 30,
      },
      {
        id: 'dave',
        joinedActiveAtSec: -86_400,
        deviceEnrolledAtSec: readyAtSec,
        uploadDelaySec: 30,
      },
    ];
    const requests = generateSporadic7dRequests(
      202,
      durationSec,
      members.map((m) => m.id),
      1.7,
    );

    const underBackfill = runV3Cycle({
      name: 'b-midweek-backfill-low15',
      windowType: '7d',
      seed: 202,
      trueCapUsd: 2_400,
      prevFinalCapUsd: null,
      presetCapUsd: 2_000,
      durationSec,
      anchorIntervalSec: 300,
      members,
      officialJitterPp: 0.08,
      requests,
      preTrustBackfillFactor: 0.85,
    });

    const overBackfill = runV3Cycle({
      name: 'b-midweek-backfill-high15',
      windowType: '7d',
      seed: 202,
      trueCapUsd: 2_400,
      prevFinalCapUsd: null,
      presetCapUsd: 2_000,
      durationSec,
      anchorIntervalSec: 300,
      members,
      officialJitterPp: 0.08,
      requests,
      preTrustBackfillFactor: 1.15,
    });

    printMetricLine(
      underBackfill,
      `pTrust=${underBackfill.pTrustPct?.toFixed(1)}% preGap=${underBackfill.finalPreTrustGapPct.toFixed(2)}pp`,
    );
    printMetricLine(
      overBackfill,
      `pTrust=${overBackfill.pTrustPct?.toFixed(1)}% preGap=${overBackfill.finalPreTrustGapPct.toFixed(2)}pp`,
    );

    // Trust start locks at day ~3.5; no learning before trust start
    expect(underBackfill.trustStartSec).not.toBeNull();
    expect(underBackfill.trustStartSec!).toBeGreaterThanOrEqual(readyAtSec);
    expect(underBackfill.trustStartSec!).toBeLessThan(readyAtSec + 900);
    expect(underBackfill.changedBeforeTrustStart).toBe(false);
    expect(underBackfill.maxNotJoinedCount).toBe(4);

    // C is completely unaffected by ±15% pre-trust backfill bias
    expect(underBackfill.finalCapUsd).toBeCloseTo(overBackfill.finalCapUsd, 10);
    expect(underBackfill.finalRelSd).toBeCloseTo(overBackfill.finalRelSd, 10);
    expect(underBackfill.timeTo10PctFromTrustSec).toBe(overBackfill.timeTo10PctFromTrustSec);
    expect(Math.abs(underBackfill.finalError)).toBeLessThan(0.03);

    // Under-backfill shows ~15% * p_trust_pct gap; over-backfill clamps cleanly to 0
    const expectedUnderGap = 0.15 * underBackfill.pTrustPct!;
    expect(Math.abs(underBackfill.finalPreTrustGapPct - expectedUnderGap)).toBeLessThan(1.2);
    expect(overBackfill.finalPreTrustGapPct).toBe(0);
  });

  it('Scenario c: device forgot collector for 2 days after trust start, then backfills — dips, alerts, recovers in 1 settle', () => {
    const durationSec = 7 * 86_400;
    const members = makeReadyMembers();
    const requests = generateSporadic7dRequests(
      303,
      durationSec,
      members.map((m) => m.id),
      1.6,
    );

    const res = runV3Cycle({
      name: 'c-forgot-2d-then-backfill',
      windowType: '7d',
      seed: 303,
      trueCapUsd: 2_400,
      prevFinalCapUsd: 2_400,
      presetCapUsd: 2_000,
      durationSec,
      anchorIntervalSec: 300,
      members,
      officialJitterPp: 0.08,
      requests,
      outage: {
        memberId: 'dave',
        startSec: 1.0 * 86_400,
        endSec: 3.0 * 86_400,
        backfillAtSec: 3.0 * 86_400 + 300,
      },
    });
    printMetricLine(
      res,
      `minCap=$${res.minCapUsd.toFixed(1)} recoverSettles=${res.settlesToRecoverAfterBackfill}`,
    );

    // During the 2-day outage, C dips > 8% below prevFinal ($2400) and deviation alert fires
    expect(res.minCapUsd).toBeLessThan(2_400 * 0.92);
    expect(res.alertEverActive).toBe(true);
    // Within 1 settle after backfill completes, C returns to truth and alert auto-clears
    expect(res.settlesToRecoverAfterBackfill).toBe(1);
    expect(res.finalAlertActive).toBe(false);
    expect(Math.abs(res.finalError)).toBeLessThan(0.02);
  });

  it('Scenario d: official cuts cap 15% mid-week — partial tracking + alert in week 1, next cycle learns new cap in hours', () => {
    const durationSec = 7 * 86_400;
    const members = makeReadyMembers();
    const oldCap = 2_400;
    const newCap = 2_040; // -15%

    // Week 1: official cuts cap -15% incrementally at day 2.5
    const week1 = runV3Cycle({
      name: 'd-midweek-cut15-week1',
      windowType: '7d',
      seed: 404,
      trueCapUsd: oldCap,
      prevFinalCapUsd: oldCap,
      presetCapUsd: 2_000,
      driftAtSec: 2.5 * 86_400,
      driftNewCapUsd: newCap,
      driftRescaleRemaining: false,
      durationSec,
      anchorIntervalSec: 300,
      members,
      officialJitterPp: 0.08,
      requests: generateSporadic7dRequests(
        404,
        durationSec,
        members.map((m) => m.id),
        1.5,
      ),
    });
    printMetricLine(week1, `vsOld=${week1.finalDeviationPct?.toFixed(1)}% (blended week1 cap)`);

    // Week 1 partially tracks between newCap ($2040) and oldCap ($2400), and alert fires (> 8% below $2400)
    expect(week1.finalCapUsd).toBeLessThan(oldCap * 0.92);
    expect(week1.finalCapUsd).toBeGreaterThan(newCap);
    expect(week1.alertEverActive).toBe(true);
    expect(week1.finalAlertActive).toBe(true);

    // Week 2: starts from Week 1's finalized blended cap and relearns newCap ($2040) within hours
    const week2 = runV3Cycle({
      name: 'd-midweek-cut15-week2',
      windowType: '7d',
      seed: 405,
      trueCapUsd: newCap,
      prevFinalCapUsd: week1.finalCapUsd,
      presetCapUsd: 2_000,
      durationSec,
      anchorIntervalSec: 300,
      members,
      officialJitterPp: 0.08,
      requests: generateSporadic7dRequests(
        405,
        durationSec,
        members.map((m) => m.id),
        1.5,
      ),
      initialDelta: week1.deltaState,
    });
    printMetricLine(
      week2,
      `prevFinal=$${week1.finalCapUsd.toFixed(1)} t<=3%=${fmtDuration(week2.timeTo3PctFromTrustSec)}`,
    );

    expect(week2.timeTo10PctFromTrustSec).not.toBeNull();
    expect(week2.timeTo3PctFromTrustSec).not.toBeNull();
    expect(week2.timeTo3PctFromTrustSec!).toBeLessThan(12 * 3600);
    expect(Math.abs(week2.finalError)).toBeLessThan(0.02);
  });

  it('Scenario e: sync lag (one device 35 min behind) — C unbiased, syncing_pct shows lag then goes to 0', () => {
    const durationSec = 48 * 3600;
    const members = makeReadyMembers({ dave: 35 * 60 });
    // Leave 60m quiet tail at end of window so dave's 35m lag completely flushes
    const requests = generateSporadic7dRequests(
      505,
      durationSec,
      members.map((m) => m.id),
      2.0,
      3600,
    );

    const res = runV3Cycle({
      name: 'e-sync-lag-35m',
      windowType: '7d',
      seed: 505,
      trueCapUsd: 600,
      prevFinalCapUsd: null,
      presetCapUsd: 250,
      durationSec,
      anchorIntervalSec: 300,
      members,
      officialJitterPp: 0.0,
      requests,
    });
    printMetricLine(
      res,
      `maxSync=${res.maxSyncingPct.toFixed(2)}pp finalSync=${res.finalSyncingPct.toFixed(2)}pp`,
    );

    // Settle horizon prevents sync-lag bias on C
    expect(res.timeTo10PctFromTrustSec).not.toBeNull();
    expect(res.timeTo10PctFromTrustSec!).toBeLessThan(12 * 3600);
    expect(Math.abs(res.finalError)).toBeLessThan(0.03);
    // syncing_pct reflects the 35m lag during bursts and drops cleanly to 0 after flush
    expect(res.maxSyncingPct).toBeGreaterThan(0.25);
    expect(res.finalSyncingPct).toBeCloseTo(0, 1);
  });

  it('Scenario f: new active member joins mid-cycle without device — not-joined pauses learning, trust start shifts after enroll', () => {
    const durationSec = 7 * 86_400;
    const daveJoinedSec = Math.round(1.5 * 86_400);
    const daveEnrolledSec = Math.round(2.5 * 86_400);
    const members: SimMemberV3[] = [
      { id: 'alice', joinedActiveAtSec: -86_400, deviceEnrolledAtSec: -3600, uploadDelaySec: 30 },
      { id: 'bob', joinedActiveAtSec: -86_400, deviceEnrolledAtSec: -3600, uploadDelaySec: 30 },
      { id: 'carol', joinedActiveAtSec: -86_400, deviceEnrolledAtSec: -3600, uploadDelaySec: 30 },
      {
        id: 'dave',
        joinedActiveAtSec: daveJoinedSec,
        deviceEnrolledAtSec: daveEnrolledSec,
        uploadDelaySec: 30,
      },
    ];
    const requests = generateSporadic7dRequests(
      606,
      durationSec,
      members.map((m) => m.id),
      1.6,
    );

    const res = runV3Cycle({
      name: 'f-new-member-midcycle',
      windowType: '7d',
      seed: 606,
      trueCapUsd: 2_400,
      prevFinalCapUsd: null,
      presetCapUsd: 1_800,
      durationSec,
      anchorIntervalSec: 300,
      members,
      officialJitterPp: 0.08,
      requests,
    });
    printMetricLine(
      res,
      `maxNotJoined=${res.maxNotJoinedCount} trustAt=${fmtDuration(res.trustStartSec)}`,
    );

    // Saw 1 member not joined during day 1.5..2.5 and held prior while unjoined
    expect(res.maxNotJoinedCount).toBe(1);
    expect(res.heldPriorWhileNotJoined).toBe(true);
    // Trust start moved to at/after dave's enrollment (day 2.5)
    expect(res.trustStartSec).not.toBeNull();
    expect(res.trustStartSec!).toBeGreaterThanOrEqual(daveEnrolledSec);
    expect(res.trustStartSec!).toBeLessThan(daveEnrolledSec + 900);
    // Converges cleanly to truth from post-enrollment usage only
    expect(res.timeTo10PctFromTrustSec).not.toBeNull();
    expect(Math.abs(res.finalError)).toBeLessThan(0.03);
  });

  it('Scenario g: 5h windows (steady state + official change) — validates PRIOR_CYCLE_REL_SD_5H', () => {
    const members = makeReadyMembers();
    const memberIds = members.map((m) => m.id);
    const durationSec = 5 * 3600;
    const true5h = 120;
    const new5h = 96; // -20% official cut

    function run5hSuite(priorSd5h: number) {
      let prevCap = true5h;
      let deltaState = initDeltaState('5h');
      let sqErr = 0;
      let maxErr = 0;
      let falseAlerts = 0;
      let totalChecks = 0;

      // 20 consecutive steady-state 5h cycles mixing light (10-18pp) and active (40-65pp) usage
      for (let k = 0; k < 20; k++) {
        const isLight = k % 2 === 0;
        const targetSpend = isLight ? true5h * (0.1 + (k % 5) * 0.015) : true5h * 0.5;
        const reqs = generate5hRequests(700 + k, durationSec, memberIds, targetSpend);
        const m = runV3Cycle({
          name: `g-5h-steady-${k}`,
          windowType: '5h',
          cycleId: `5h-steady-${k}`,
          seed: 700 + k,
          trueCapUsd: true5h,
          prevFinalCapUsd: prevCap,
          presetCapUsd: 200,
          priorRelSdOverride: priorSd5h,
          durationSec,
          anchorIntervalSec: 300,
          members,
          officialJitterPp: 0.08,
          requests: reqs,
          initialDelta: deltaState,
        });
        sqErr += m.finalError * m.finalError;
        maxErr = Math.max(maxErr, Math.abs(m.finalError));
        falseAlerts += m.alertActiveCount;
        totalChecks += m.alertCheckCount;
        prevCap = m.finalCapUsd;
        deltaState = m.deltaState;
      }

      // Official -20% cut ($120 -> $96) in an active 5h cycle
      const cutCycle1 = runV3Cycle({
        name: `g-5h-cut20-sd${priorSd5h.toFixed(2)}`,
        windowType: '5h',
        cycleId: '5h-cut-1',
        seed: 799,
        trueCapUsd: new5h,
        prevFinalCapUsd: prevCap,
        presetCapUsd: 200,
        priorRelSdOverride: priorSd5h,
        durationSec,
        anchorIntervalSec: 300,
        members,
        officialJitterPp: 0.08,
        requests: generate5hRequests(799, durationSec, memberIds, new5h * 0.55),
        initialDelta: deltaState,
      });

      return {
        rmsErr: Math.sqrt(sqErr / 20),
        maxErr,
        falseAlertRate: totalChecks > 0 ? falseAlerts / totalChecks : 0,
        cutCycle1,
      };
    }

    // Parameter sweep to document why PRIOR_CYCLE_REL_SD_5H (0.12) balances steady-state stability vs adaptation
    const candidates = [0.08, 0.1, PRIOR_CYCLE_REL_SD_5H, 0.15, 0.2];
    const sweep = candidates.map((sd) => ({ sd, ...run5hSuite(sd) }));
    for (const row of sweep) {
      console.log(
        `[cal-v3 5h sweep] sd=${row.sd.toFixed(2)} | steady rms=${(row.rmsErr * 100).toFixed(2)}% max=${(row.maxErr * 100).toFixed(2)}% falseAlert=${(row.falseAlertRate * 100).toFixed(2)}% | cut20 t<=10%=${fmtDuration(row.cutCycle1.timeTo10PctFromTrustSec)} finalErr=${(row.cutCycle1.finalError * 100).toFixed(2)}% alert=${row.cutCycle1.alertEverActive}`,
      );
    }

    const chosen = sweep.find((r) => r.sd === PRIOR_CYCLE_REL_SD_5H)!;
    const loose = sweep.find((r) => r.sd === 0.2)!;
    printMetricLine(
      chosen.cutCycle1,
      `steadyRMS=${(chosen.rmsErr * 100).toFixed(2)}% falseAlert=${(chosen.falseAlertRate * 100).toFixed(2)}%`,
    );

    // Chosen PRIOR_CYCLE_REL_SD_5H keeps steady-state error & false alerts lower than 0.20
    expect(chosen.rmsErr).toBeLessThan(0.03);
    expect(chosen.falseAlertRate).toBeLessThanOrEqual(loose.falseAlertRate);
    // And still tracks an official -20% cut within <= 90 min and < 3% final error in 1 cycle
    expect(chosen.cutCycle1.timeTo10PctFromTrustSec).not.toBeNull();
    expect(chosen.cutCycle1.timeTo10PctFromTrustSec!).toBeLessThanOrEqual(90 * 60);
    expect(Math.abs(chosen.cutCycle1.finalError)).toBeLessThan(0.03);
    expect(chosen.cutCycle1.alertEverActive).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Retained Shared Core & v2 Compatibility Unit Tests (until slice 2)
// ---------------------------------------------------------------------------

describe('calEstimator shared core & v3 state serialization tests', () => {
  it('delta learning: cold starts at window constants, adapts to low/high noise, respects 0.1pp floor and outliers', () => {
    const d7 = initDeltaState('7d');
    const d5 = initDeltaState('5h');
    expect(d7.est_pp).toBe(DEFAULT_INFLIGHT_PP_7D);
    expect(d5.est_pp).toBe(DEFAULT_INFLIGHT_PP_5H);
    expect(getDeltaDiagnostics(d7).learned).toBe(false);

    const rngLow = createRng(901);
    let stateLow = initDeltaState('5h');
    for (let i = 1; i <= 35; i++) {
      const cumUsd = i * 10;
      const usedPct = (100 * cumUsd) / 500 + rngLow.normal(0, 0.03);
      stateLow = updateDelta(
        stateLow,
        { cycleId: 'c1', usedPct, cumulativeUsd: cumUsd, observedAtMs: i * 600_000 },
        '5h',
      );
    }
    expect(stateLow.n).toBe(34);
    expect(stateLow.est_pp).toBeGreaterThanOrEqual(DELTA_FLOOR_PP);
    expect(stateLow.est_pp).toBeLessThan(0.2);

    const rngHigh = createRng(902);
    let stateHigh = initDeltaState('7d');
    for (let i = 1; i <= 45; i++) {
      const cumUsd = i * 25;
      const usedPct = Math.max(0.5, (100 * cumUsd) / 1500 + rngHigh.normal(0, 1.8));
      stateHigh = updateDelta(
        stateHigh,
        { cycleId: 'c1', usedPct, cumulativeUsd: cumUsd, observedAtMs: i * 600_000 },
        '7d',
      );
    }
    expect(stateHigh.est_pp).toBeGreaterThan(1.1);
    expect(stateHigh.est_pp).toBeLessThan(2.6);

    const beforeOutlier = stateLow.est_pp;
    const afterOutlier = updateDelta(
      stateLow,
      { cycleId: 'c1', usedPct: 95, cumulativeUsd: 360, observedAtMs: 36 * 600_000 },
      '5h',
    );
    expect(afterOutlier.est_pp - beforeOutlier).toBeLessThan(0.5);
  });

  it('granularity self-check flags coarse quantized feeds and stays silent on full floats', () => {
    expect(checkGranularity([100, 77.12278962135315, 64.5123456789, 39.25]).coarse_warning).toBe(
      false,
    );
    expect(checkGranularity([100, 99.75, 99.5, 99.25]).coarse_warning).toBe(false);
    expect(checkGranularity([100, 80]).coarse_warning).toBe(false);
    expect(checkGranularity([100, 80, 60, 40])).toMatchObject({
      coarse_warning: true,
      inferred_step_pp: 20,
    });
    expect(checkGranularity([100, 95, 90, 85])).toMatchObject({
      coarse_warning: true,
      inferred_step_pp: 5,
    });
  });

  it('ring buffer enforces <= 16 points, monotonic timestamps, and pre-deduct rebound skipping', () => {
    let ring: RingAnchorSample[] = [];
    for (let i = 1; i <= 25; i++) {
      ring = appendRingSample(ring, { observed_at_ms: i * 1000, remaining_pct: 100 - i });
    }
    expect(ring).toHaveLength(MAX_RING_POINTS);
    expect(ring[0].observed_at_ms).toBe(10_000);
    expect(ring[ring.length - 1].observed_at_ms).toBe(25_000);

    const dipRing: RingAnchorSample[] = [
      { observed_at_ms: 1000, remaining_pct: 90.0 },
      { observed_at_ms: 2000, remaining_pct: 80.0 },
      { observed_at_ms: 3000, remaining_pct: 86.0 },
    ];
    expect(selectSettledAnchor(dipRing, 2500)?.observed_at_ms).toBe(1000);
    expect(selectSettledAnchor(dipRing, 3500)?.observed_at_ms).toBe(3000);
  });

  it('serializes/deserializes CalV3State cleanly, buckets cap_points, and tolerates legacy/corrupted KV payloads', () => {
    expect(cal3KvKey('gemini', '7d')).toBe('cal3:gemini:7d');
    expect(bucketCapPointAt(Date.parse('2026-12-08T12:34:56Z'), '7d')).toBe('2026-12-08T12:00:00Z');
    expect(bucketCapPointAt(Date.parse('2026-12-08T12:34:56Z'), '5h')).toBe('2026-12-08T12:30:00Z');

    const state: CalV3State = {
      ...initCalV3State('7d'),
      rev: 5,
      cycle_start_at: '2026-12-01T00:00:00Z',
      cycle_end_at: '2026-12-08T00:00:00Z',
      trust_start_at: '2026-12-01T01:00:00Z',
      p_trust_pct: 2.5,
      prev_final_cap_usd: 2400,
      last_settled_at_ms: 1_796_000_000_000,
      last_settled_obs_ms: 1_795_999_800_000,
      ring: [{ observed_at_ms: 1_795_999_800_000, remaining_pct: 90 }],
    };
    const restored = deserializeCalV3State(serializeCalV3State(state), '7d');
    expect(restored.version).toBe(CAL_V3_STATE_VERSION);
    expect(restored).toEqual(state);

    // Tolerates legacy v2 JSON, v1 JSON, and malformed JSON without crashing
    const fromLegacyV2 = deserializeCalV3State(
      JSON.stringify({ version: 2, rev: 9, posterior: { mu: 7, var: 0.04 } }),
      '7d',
    );
    expect(fromLegacyV2.version).toBe(CAL_V3_STATE_VERSION);
    expect(fromLegacyV2.rev).toBe(0);
    expect(deserializeCalV3State('{broken', '5h').version).toBe(CAL_V3_STATE_VERSION);
  });
});
