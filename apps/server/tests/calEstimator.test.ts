import { describe, expect, it } from 'vitest';
import {
  aggregateDeviceAnchors,
  appendMedianSample,
  areOnlineDevicesFlushed,
  computeGroupReadyAt,
  computeRolloverFallbackRemaining,
  computeSameDeviceDeltaPct,
  derive5hCapFrom7d,
  deserializeCalV4State,
  evaluateMilestoneCapDecision,
  evaluateQuietWindow,
  hasIdleHeartbeatSupport,
  initCalV4State,
  medianNumber,
  milestoneStepForPct,
  nextMilestonePct,
  serializeCalV4State,
  upsertDeviceAnchor,
} from '../src/calEstimator.js';
import { classifyCycleBoundary } from '../src/cycleHistory.js';

describe('calEstimator (7D quiet-median 15%-milestone + 5H ratio-link)', () => {
  it('computes cross-device median and flags single-device offset anomalies (3p-7d Hamster regression)', () => {
    const nowMs = Date.parse('2026-12-13T03:20:00Z');
    const resetAt = '2026-12-14T11:20:20Z';
    let anchors = {};
    anchors = upsertDeviceAnchor(anchors, 'jojo-mac', {
      remaining_pct: 34.98888,
      reset_at: resetAt,
      observed_at_ms: Date.parse('2026-12-13T03:03:00Z'),
      source: 't3_cache',
    }).next;
    anchors = upsertDeviceAnchor(anchors, 'danmo-win', {
      remaining_pct: 34.98888,
      reset_at: resetAt,
      observed_at_ms: Date.parse('2026-12-13T03:20:00Z'),
      source: 't3_cache',
    }).next;
    anchors = upsertDeviceAnchor(anchors, 'hamster-mini', {
      remaining_pct: 40.856487,
      reset_at: resetAt,
      observed_at_ms: Date.parse('2026-12-13T03:15:41Z'),
      source: 'agy_cli',
    }).next;

    const agg = aggregateDeviceAnchors(anchors, nowMs, resetAt, '7d');
    expect(agg.count).toBe(3);
    expect(agg.medianRemainingPct).toBeCloseTo(34.98888, 5);
    expect(agg.spreadPp).toBeCloseTo(5.867607, 4);
  });

  it('cancels fixed cross-device offsets via same-device differential (04:15->04:20 regression)', () => {
    const nowMs = Date.parse('2026-12-13T04:21:00Z');
    const resetAt = '2026-12-14T02:07:13Z';
    // At 04:15, JoJo saw 23.508640% while danmo saw 24.438056% (+0.929416pp fixed offset)
    const startByDevice = {
      'jojo-mac': 23.50864,
      'danmo-win': 24.438056,
    };
    const currentAnchors = {
      'jojo-mac': {
        remaining_pct: 22.754899,
        reset_at: resetAt,
        observed_at_ms: Date.parse('2026-12-13T04:20:25Z'),
        source: 't3_cache',
      },
      'danmo-win': {
        remaining_pct: 23.684315,
        reset_at: resetAt,
        observed_at_ms: Date.parse('2026-12-13T04:20:37Z'),
        source: 't3_cache',
      },
    };
    const res = computeSameDeviceDeltaPct(startByDevice, currentAnchors, nowMs, resetAt, 76, 23.22);
    expect(res.usedSameDevice).toBe(true);
    expect(res.overlappingCount).toBe(2);
    expect(res.deltaPct).toBeCloseTo(0.753741, 6);
  });

  it('absorbs Google 0.4-0.8pp quiet replica oscillation without deadlocking (02:25->03:25 regression)', () => {
    const lastUsageMs = Date.parse('2026-12-13T02:25:00Z');
    const ring = [
      { observed_at_ms: Date.parse('2026-12-13T02:56:00Z'), remaining_pct: 25.052 },
      { observed_at_ms: Date.parse('2026-12-13T03:01:00Z'), remaining_pct: 25.469 },
      { observed_at_ms: Date.parse('2026-12-13T03:06:00Z'), remaining_pct: 25.052 },
      { observed_at_ms: Date.parse('2026-12-13T03:16:00Z'), remaining_pct: 25.47 },
      { observed_at_ms: Date.parse('2026-12-13T03:21:00Z'), remaining_pct: 25.433 },
      { observed_at_ms: Date.parse('2026-12-13T03:26:00Z'), remaining_pct: 25.851 },
    ];

    // Before 30m quiet -> active_usage
    expect(evaluateQuietWindow(ring, lastUsageMs, Date.parse('2026-12-13T02:50:00Z')).status).toBe(
      'active_usage',
    );
    // After 30m quiet -> passes despite 0.42pp oscillation and returns centered median
    const settled = evaluateQuietWindow(ring, lastUsageMs, Date.parse('2026-12-13T03:26:10Z'));
    expect(settled.status).toBe('ready');
    expect(settled.medianRemainingPct).toBeCloseTo(25.451, 2);

    // Huge >1.0pp single-step rebound defers to waiting_rebound
    const rebounding = appendMedianSample(ring, {
      observed_at_ms: Date.parse('2026-12-13T03:31:00Z'),
      remaining_pct: 27.5,
    });
    expect(
      evaluateQuietWindow(rebounding, lastUsageMs, Date.parse('2026-12-13T03:31:10Z')).status,
    ).toBe('waiting_rebound');
  });

  it('uses exact observed P at 15% milestones, guards >15% drops, and enforces anti-lockout floor rescue', () => {
    expect(milestoneStepForPct(14.99)).toBe(0);
    expect(milestoneStepForPct(18.73)).toBe(1);
    expect(milestoneStepForPct(65.01)).toBe(4);
    expect(nextMilestonePct(0)).toBe(15);
    expect(nextMilestonePct(4)).toBe(75);
    expect(nextMilestonePct(6)).toBeNull();

    // Exact decimal division at 18.73% (crosses 15% milestone): $468.25 / 18.73% = $2,500
    const m1 = evaluateMilestoneCapDecision({
      currentCapUsd: 2400,
      currentCapSource: 'preset',
      manualLocked: false,
      uTotalUsd: 468.25,
      uMeasuredUsd: 468.25,
      pMeasuredPct: 18.73,
      quietMedianRemainingPct: 81.27,
      isFullCycle: true,
      lastCalibratedStep: 0,
      hasActiveDropAlert: false,
      settledAtIso: '2026-12-08T10:00:00Z',
    });
    expect(m1.shouldUpdateCap).toBe(true);
    expect(m1.nextCapUsd).toBeCloseTo(2500, 1);
    expect(m1.nextCalibratedStep).toBe(1);
    expect(m1.dropAlert).toBeNull();

    // Same 15% bracket (24.1%) does NOT re-trigger
    const sameBracket = evaluateMilestoneCapDecision({
      currentCapUsd: 2500,
      currentCapSource: 'auto_median',
      manualLocked: false,
      uTotalUsd: 602.5,
      uMeasuredUsd: 602.5,
      pMeasuredPct: 24.1,
      quietMedianRemainingPct: 75.9,
      isFullCycle: true,
      lastCalibratedStep: 1,
      hasActiveDropAlert: false,
      settledAtIso: '2026-12-08T15:00:00Z',
    });
    expect(sameBracket.shouldUpdateCap).toBe(false);
    expect(sameBracket.sample).toBeNull();

    // >15% downward drop ($2,500 -> $1,800, -28%) holds active cap and raises dropAlert
    const plunge = evaluateMilestoneCapDecision({
      currentCapUsd: 2500,
      currentCapSource: 'auto_median',
      manualLocked: false,
      uTotalUsd: 540,
      uMeasuredUsd: 540,
      pMeasuredPct: 30.0,
      quietMedianRemainingPct: 70.0,
      isFullCycle: true,
      lastCalibratedStep: 1,
      hasActiveDropAlert: false,
      settledAtIso: '2026-12-09T10:00:00Z',
    });
    expect(plunge.shouldUpdateCap).toBe(false);
    expect(plunge.nextCapUsd).toBe(2500);
    expect(plunge.dropBlocked).toBe(true);
    expect(plunge.dropAlert?.measured_cap_usd).toBeCloseTo(1800, 1);
    expect(plunge.dropAlert?.deviation_pct).toBeCloseTo(-28, 1);

    // Emergency physical floor rescue: u_total=$1,925 >= 95% of $1,863 with 22.35% remaining -> lifts to ~$2,479
    const rescue = evaluateMilestoneCapDecision({
      currentCapUsd: 1863,
      currentCapSource: 'auto_median',
      manualLocked: false,
      uTotalUsd: 1925,
      uMeasuredUsd: 105,
      pMeasuredPct: 5.7, // mid-week diff still below 15%, yet total spend would lock everyone to $0!
      quietMedianRemainingPct: 22.35,
      isFullCycle: false,
      lastCalibratedStep: 0,
      hasActiveDropAlert: false,
      settledAtIso: '2026-12-13T04:50:00Z',
    });
    expect(rescue.floorRescued).toBe(true);
    expect(rescue.shouldUpdateCap).toBe(true);
    expect(rescue.nextCapUsd).toBeCloseTo(2479.07, 1);
  });

  it('treats 5H idle 100% -> 100% sliding reset_at as minor_jitter instead of spurious new_cycle', () => {
    const decision = classifyCycleBoundary({
      windowType: '5h',
      prevResetAt: '2026-12-13T02:55:44Z',
      nextResetAt: '2026-12-13T03:00:41Z',
      prevRemainingPct: 100,
      nextRemainingPct: 100,
      observedAtMs: Date.parse('2026-12-12T22:00:41Z'),
    });
    expect(decision).toBe('minor_jitter');

    // Genuine rollover after usage (88% -> 100% with >60s shift) still returns new_cycle
    const realRollover = classifyCycleBoundary({
      windowType: '5h',
      prevResetAt: '2026-12-12T20:56:38Z',
      nextResetAt: '2026-12-13T01:56:38Z',
      prevRemainingPct: 88.2,
      nextRemainingPct: 100,
      observedAtMs: Date.parse('2026-12-12T21:00:35Z'),
    });
    expect(realRollover).toBe('new_cycle');
  });

  it('derives 5H caps via pool ratios, checks beta.2+ idle heartbeat flush, and round-trips CalV4State', () => {
    expect(derive5hCapFrom7d('gemini', 2400)).toBe(600);
    expect(derive5hCapFrom7d('3p', 100)).toBe(50);

    expect(hasIdleHeartbeatSupport('0.1.0-beta.1')).toBe(false);
    expect(hasIdleHeartbeatSupport('0.1.0-beta.2')).toBe(true);
    expect(hasIdleHeartbeatSupport('0.1.0')).toBe(true);
    expect(hasIdleHeartbeatSupport('0.2.0')).toBe(true);

    const nowMs = Date.parse('2026-12-13T03:00:00Z');
    const lastUsageMs = Date.parse('2026-12-13T02:25:00Z');
    const members = [
      { user_id: 'u1', status: 'active' },
      { user_id: 'u2', status: 'active' },
    ];
    // beta.1 stale watermark does NOT deadlock; beta.2 online device behind lastUsage DOES wait
    expect(
      areOnlineDevicesFlushed(
        members,
        [
          {
            user_id: 'u1',
            status: 'active',
            agent_version: '0.1.0-beta.1',
            enrolled_at_ms: 1000,
            last_seen_at_ms: nowMs - 60_000,
            logs_flushed_until_ms: Date.parse('2026-12-12T17:53:18Z'),
          },
          {
            user_id: 'u2',
            status: 'active',
            agent_version: '0.1.0-beta.2',
            enrolled_at_ms: 1000,
            last_seen_at_ms: nowMs - 60_000,
            logs_flushed_until_ms: lastUsageMs - 60_000,
          },
        ],
        lastUsageMs,
        nowMs,
      ),
    ).toBe(false);

    expect(medianNumber([10, 40, 20])).toBe(20);
    expect(
      computeGroupReadyAt(members, [{ user_id: 'u1', status: 'active', enrolled_at_ms: 100 }])
        .not_joined_count,
    ).toBe(1);
    expect(
      computeRolloverFallbackRemaining([
        { observed_at_ms: 1000, remaining_pct: 50 },
        { observed_at_ms: 2000, remaining_pct: 48 },
      ])?.medianRemainingPct,
    ).toBe(49);

    const st = initCalV4State();
    st.rev = 3;
    st.last_calibrated_step = 2;
    st.is_full_cycle = true;
    const roundTripped = deserializeCalV4State(serializeCalV4State(st));
    expect(roundTripped.rev).toBe(3);
    expect(roundTripped.last_calibrated_step).toBe(2);
    expect(roundTripped.is_full_cycle).toBe(true);
  });
});
