import { describe, expect, it } from 'vitest';
import {
  computeGapBreakdown,
  computeGroupReadyAt,
  cyclePrior,
  DELTA_CEIL_PP,
  DELTA_FLOOR_PP,
  DEVIATION_MIN_DP_PP,
  DEVIATION_THRESHOLD,
  estimateCycle,
  evaluateDeviation,
  filterValidAnchors,
  MIN_DP_POST_PCT,
  PRIOR_CYCLE_REL_SD_5H,
  PRIOR_CYCLE_REL_SD_7D,
  PRIOR_PRESET_REL_SD,
  SATURATED_REMAINING_PCT,
  selectLatestSettledAnchor,
  selectTrustStart,
  type CycleEstimate,
  type DeviceEnrollRef,
  type RingAnchorSample,
} from '../src/calEstimator.js';

describe('Calibration v3 pure estimator unit tests', () => {
  describe('computeGroupReadyAt', () => {
    it('computes max of earliest active-device enrolled_at across all active members (2..6 members)', () => {
      const members = [
        { user_id: 'alice', status: 'active' },
        { user_id: 'bob', status: 'active' },
        { user_id: 'carol', status: 'paused' }, // paused -> ignored
        { user_id: 'dave' }, // omitted status -> treated as active
      ];
      const devices: DeviceEnrollRef[] = [
        { user_id: 'alice', status: 'active', enrolled_at_ms: 5_000 },
        { user_id: 'alice', status: 'active', enrolled_at_ms: 2_000 }, // earlier device for alice -> 2_000
        { user_id: 'bob', status: 'revoked', enrolled_at_ms: 1_000 }, // revoked -> ignored
        { user_id: 'bob', status: 'active', enrolled_at_ms: 4_000 },
        { user_id: 'dave', status: 'active', enrolled_at_ms: 3_000 },
        { user_id: 'stranger', status: 'active', enrolled_at_ms: 99_000 }, // non-member -> ignored
      ];

      const res = computeGroupReadyAt(members, devices);
      // earliest per active member: alice=2000, bob=4000, dave=3000 -> max=4000
      expect(res).toEqual({
        group_ready_at_ms: 4_000,
        not_joined_count: 0,
        active_member_count: 3,
      });
    });

    it('returns null group_ready_at_ms and accurate not_joined_count when active members lack active devices', () => {
      const res = computeGroupReadyAt(
        ['alice', 'bob', 'carol', 'alice'], // duplicate ID deduplicated
        [
          { user_id: 'alice', status: 'active', enrolled_at_ms: 1_000 },
          { user_id: 'bob', status: 'revoked', enrolled_at_ms: 2_000 }, // revoked does not count
          { user_id: 'carol', status: 'active', enrolled_at_ms: Number.NaN }, // NaN ignored
        ],
      );
      expect(res).toEqual({
        group_ready_at_ms: null,
        not_joined_count: 2,
        active_member_count: 3,
      });
    });

    it('handles empty active member list and negative/non-finite timestamps safely', () => {
      expect(computeGroupReadyAt([], [])).toEqual({
        group_ready_at_ms: null,
        not_joined_count: 0,
        active_member_count: 0,
      });

      expect(
        computeGroupReadyAt(
          ['alice'],
          [
            { user_id: 'alice', status: 'active', enrolled_at_ms: -5 },
            { user_id: 'alice', status: 'active', enrolled_at_ms: Number.POSITIVE_INFINITY },
          ],
        ),
      ).toEqual({
        group_ready_at_ms: null,
        not_joined_count: 1,
        active_member_count: 1,
      });
    });
  });

  describe('filterValidAnchors, selectTrustStart & selectLatestSettledAnchor', () => {
    it('selects first valid settled anchor at/after max(cycleStart, groupReadyAt)', () => {
      const ring: RingAnchorSample[] = [
        { observed_at_ms: 1_000, remaining_pct: 90 }, // before groupReadyAt (2500)
        { observed_at_ms: 2_000, remaining_pct: 80 }, // before groupReadyAt (2500)
        { observed_at_ms: 3_000, remaining_pct: 70 }, // first at/after 2500
        { observed_at_ms: 4_000, remaining_pct: 65 },
      ];

      const ts = selectTrustStart(ring, 500, 2_500, 3_500);
      expect(ts).toEqual({
        observed_at_ms: 3_000,
        remaining_pct: 70,
        p_trust_pct: 30,
      });

      // If cycleStartMs > groupReadyAtMs (set up before cycle start), uses cycleStartMs
      const preReady = selectTrustStart(ring, 1_500, 500, 3_500);
      expect(preReady).toEqual({
        observed_at_ms: 2_000,
        remaining_pct: 80,
        p_trust_pct: 20,
      });
    });

    it('skips pre-deduct rebound dips and saturated anchors when selecting trust start', () => {
      const ring: RingAnchorSample[] = [
        { observed_at_ms: 1_000, remaining_pct: 60.0 }, // pre-deduct dip (rebounds to 68%)
        { observed_at_ms: 2_000, remaining_pct: 68.0 }, // clean anchor
        { observed_at_ms: 3_000, remaining_pct: SATURATED_REMAINING_PCT }, // saturated (<= 0.5%)
      ];

      expect(filterValidAnchors(ring)).toEqual([{ observed_at_ms: 2_000, remaining_pct: 68.0 }]);

      const ts = selectTrustStart(ring, 0, 500, 5_000);
      expect(ts).toEqual({
        observed_at_ms: 2_000,
        remaining_pct: 68.0,
        p_trust_pct: 32.0,
      });

      // Only saturated anchor after floor -> returns null
      expect(selectTrustStart(ring, 0, 2_500, 5_000)).toBeNull();
    });

    it('supports manualResetAtMs (D8 relearn) and unsorted input rings', () => {
      const unsorted: RingAnchorSample[] = [
        { observed_at_ms: 4_000, remaining_pct: 50 },
        { observed_at_ms: 1_000, remaining_pct: 90 },
        { observed_at_ms: 3_000, remaining_pct: 60 },
        { observed_at_ms: 2_000, remaining_pct: 75 },
      ];

      const ts = selectTrustStart(unsorted, 0, 0, 5_000, { manualResetAtMs: 2_500 });
      expect(ts).toEqual({
        observed_at_ms: 3_000,
        remaining_pct: 60,
        p_trust_pct: 40,
      });

      const latest = selectLatestSettledAnchor(unsorted, 4_500, { afterObservedAtMs: 3_000 });
      expect(latest).toEqual({ observed_at_ms: 4_000, remaining_pct: 50 });
      // No anchor strictly after 4000
      expect(selectLatestSettledAnchor(unsorted, 4_500, { afterObservedAtMs: 4_000 })).toBeNull();
    });

    it('returns null when group is not ready, horizon is too early, or inputs are NaN/invalid', () => {
      const ring: RingAnchorSample[] = [{ observed_at_ms: 2_000, remaining_pct: 80 }];
      expect(selectTrustStart(ring, 0, null, 5_000)).toBeNull();
      expect(selectTrustStart(ring, 0, 1_000, 1_500)).toBeNull(); // horizon before anchor
      expect(selectTrustStart([], 0, 0, 5_000)).toBeNull();
      expect(selectTrustStart(ring, Number.NaN, 0, 5_000)).toBeNull();
      expect(selectTrustStart(ring, 0, Number.NaN, 5_000)).toBeNull();
      expect(selectTrustStart(ring, 0, 0, Number.NaN)).toBeNull();
      expect(selectTrustStart(ring, 0, 0, 5_000, { manualResetAtMs: Number.NaN })).toBeNull();
      expect(selectTrustStart(ring, 0, 0, Number.POSITIVE_INFINITY)?.observed_at_ms).toBe(2_000);
      expect(selectLatestSettledAnchor(ring, Number.NaN)).toBeNull();
      expect(selectLatestSettledAnchor(ring, 5_000, { afterObservedAtMs: Number.NaN })).toBeNull();
    });
  });

  describe('cyclePrior', () => {
    it('inflates previous finalized cap rel_sd by window type and falls back to preset', () => {
      expect(cyclePrior(2_400, 2_000, '7d')).toEqual({
        cap_usd: 2_400,
        rel_sd: PRIOR_CYCLE_REL_SD_7D,
      });
      expect(cyclePrior(120, 200, '5h')).toEqual({
        cap_usd: 120,
        rel_sd: PRIOR_CYCLE_REL_SD_5H,
      });
      expect(cyclePrior(null, 2_000, '7d')).toEqual({
        cap_usd: 2_000,
        rel_sd: PRIOR_PRESET_REL_SD,
      });
      expect(cyclePrior(null, 200, '5h')).toEqual({
        cap_usd: 200,
        rel_sd: PRIOR_PRESET_REL_SD,
      });
    });

    it('treats non-positive or NaN prevFinalCapUsd as missing and guards invalid presetCapUsd', () => {
      for (const badPrev of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(cyclePrior(badPrev, 1_500, '7d')).toEqual({
          cap_usd: 1_500,
          rel_sd: PRIOR_PRESET_REL_SD,
        });
      }

      for (const badPreset of [0, -50, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => cyclePrior(null, badPreset, '7d')).toThrow(RangeError);
      }
    });
  });

  describe('estimateCycle', () => {
    it('performs exact log-space precision-weighted fusion and never accumulates across calls', () => {
      const prior: CycleEstimate = { cap_usd: 2_400, rel_sd: PRIOR_CYCLE_REL_SD_7D }; // prec = 25
      // ΔP = 5pp, delta = 0.5pp -> s_obs = 0.10 (prec = 100), c_obs = 100 * 105 / 5 = 2100
      const obs = { u_post_usd: 105, dp_post_pct: 5, delta_pp: 0.5 };
      const est1 = estimateCycle(prior, obs);
      const est2 = estimateCycle(prior, obs);

      const expectedMu = (25 * Math.log(2_400) + 100 * Math.log(2_100)) / 125;
      expect(est1.cap_usd).toBeCloseTo(Math.exp(expectedMu), 10);
      expect(est1.rel_sd).toBeCloseTo(1 / Math.sqrt(125), 10);
      // Stateless recomputation from scratch: identical on repeated calls and does not mutate prior
      expect(est2).toEqual(est1);
      expect(prior).toEqual({ cap_usd: 2_400, rel_sd: PRIOR_CYCLE_REL_SD_7D });
    });

    it('shrinks rel_sd monotonically and tracks truth as dp_post_pct grows', () => {
      const prior = cyclePrior(2_400, 2_000, '7d');
      const e5 = estimateCycle(prior, { u_post_usd: 105, dp_post_pct: 5, delta_pp: 0.5 });
      const e20 = estimateCycle(prior, { u_post_usd: 420, dp_post_pct: 20, delta_pp: 0.5 });
      const e50 = estimateCycle(prior, { u_post_usd: 1_050, dp_post_pct: 50, delta_pp: 0.5 });

      expect(e5.rel_sd).toBeLessThan(prior.rel_sd);
      expect(e20.rel_sd).toBeLessThan(e5.rel_sd);
      expect(e50.rel_sd).toBeLessThan(e20.rel_sd);
      expect(Math.abs(e50.cap_usd - 2_100) / 2_100).toBeLessThan(0.005);
    });

    it('ignores observations below MIN_DP_POST_PCT or with zero/negative/NaN fields', () => {
      const prior = cyclePrior(2_400, 2_000, '7d');

      const invalidObsList = [
        null,
        undefined,
        { u_post_usd: 40, dp_post_pct: 0, delta_pp: 0.5 },
        { u_post_usd: 40, dp_post_pct: -2, delta_pp: 0.5 },
        { u_post_usd: 40, dp_post_pct: MIN_DP_POST_PCT - 0.01, delta_pp: 0.5 },
        { u_post_usd: 40, dp_post_pct: 100.1, delta_pp: 0.5 },
        { u_post_usd: 0, dp_post_pct: 10, delta_pp: 0.5 },
        { u_post_usd: -50, dp_post_pct: 10, delta_pp: 0.5 },
        { u_post_usd: Number.NaN, dp_post_pct: 10, delta_pp: 0.5 },
        { u_post_usd: 100, dp_post_pct: Number.NaN, delta_pp: 0.5 },
        { u_post_usd: 100, dp_post_pct: 10, delta_pp: Number.NaN },
        { u_post_usd: 100, dp_post_pct: 10, delta_pp: -0.5 },
        { u_post_usd: Number.POSITIVE_INFINITY, dp_post_pct: 10, delta_pp: 0.5 },
      ];

      for (const obs of invalidObsList) {
        expect(estimateCycle(prior, obs)).toEqual(prior);
      }

      // Clamps finite delta_pp=0 to DELTA_FLOOR_PP and huge delta_pp to DELTA_CEIL_PP
      const atFloor = estimateCycle(prior, { u_post_usd: 210, dp_post_pct: 10, delta_pp: 0 });
      const explicitFloor = estimateCycle(prior, {
        u_post_usd: 210,
        dp_post_pct: 10,
        delta_pp: DELTA_FLOOR_PP,
      });
      expect(atFloor).toEqual(explicitFloor);

      const atCeil = estimateCycle(prior, { u_post_usd: 210, dp_post_pct: 10, delta_pp: 50 });
      const explicitCeil = estimateCycle(prior, {
        u_post_usd: 210,
        dp_post_pct: 10,
        delta_pp: DELTA_CEIL_PP,
      });
      expect(atCeil).toEqual(explicitCeil);

      // Invalid prior throws RangeError
      expect(() => estimateCycle({ cap_usd: 0, rel_sd: 0.2 }, null)).toThrow(RangeError);
      expect(() => estimateCycle({ cap_usd: Number.NaN, rel_sd: 0.2 }, null)).toThrow(RangeError);
      expect(() => estimateCycle({ cap_usd: 1_000, rel_sd: 0 }, null)).toThrow(RangeError);
    });
  });

  describe('evaluateDeviation', () => {
    it('activates iff prevFinal exists, dpPostPct >= 5pp, and |dev| > 8%, and auto-clears', () => {
      const prev = 2_400;

      // Missing prevFinal -> inactive & null deviation
      expect(evaluateDeviation({ cap_usd: 1_800, rel_sd: 0.05 }, null, 20)).toEqual({
        active: false,
        deviation_pct: null,
      });

      // Below 5pp gate -> inactive even with -20% deviation (still reports signed deviation_pct)
      const belowDp = evaluateDeviation(1_920, prev, DEVIATION_MIN_DP_PP - 0.1);
      expect(belowDp.active).toBe(false);
      expect(belowDp.deviation_pct).toBeCloseTo(-20, 6);

      // Exactly 8% deviation -> inactive (strictly > 8%)
      const exact8 = evaluateDeviation(prev * (1 - DEVIATION_THRESHOLD), prev, DEVIATION_MIN_DP_PP);
      expect(exact8.active).toBe(false);
      expect(exact8.deviation_pct).toBeCloseTo(-8, 6);

      // > 8% lower at 5pp -> active
      const lowAlert = evaluateDeviation(
        { cap_usd: 2_160, rel_sd: 0.06 },
        prev,
        DEVIATION_MIN_DP_PP,
      );
      expect(lowAlert.active).toBe(true);
      expect(lowAlert.deviation_pct).toBeCloseTo(-10, 6);

      // > 8% higher at 10pp -> active with positive deviation_pct
      const highAlert = evaluateDeviation(2_640, prev, 10);
      expect(highAlert.active).toBe(true);
      expect(highAlert.deviation_pct).toBeCloseTo(10, 6);

      // Recovers within ±8% -> auto-clears
      const recovered = evaluateDeviation(2_350, prev, 15);
      expect(recovered.active).toBe(false);
      expect(recovered.deviation_pct).toBeCloseTo(((2_350 - 2_400) / 2_400) * 100, 6);
    });

    it('guards against null, non-positive, and NaN inputs', () => {
      expect(evaluateDeviation(null, 2_400, 10)).toEqual({ active: false, deviation_pct: null });
      expect(evaluateDeviation(Number.NaN, 2_400, 10)).toEqual({
        active: false,
        deviation_pct: null,
      });
      expect(evaluateDeviation(2_000, Number.NaN, 10)).toEqual({
        active: false,
        deviation_pct: null,
      });
      expect(evaluateDeviation(2_000, -100, 10)).toEqual({ active: false, deviation_pct: null });
      expect(evaluateDeviation(0, 2_400, 10)).toEqual({ active: false, deviation_pct: null });

      const nanDp = evaluateDeviation(1_800, 2_400, Number.NaN);
      expect(nanDp.active).toBe(false);
      expect(nanDp.deviation_pct).toBeCloseTo(-25, 6);
    });
  });

  describe('computeGapBreakdown', () => {
    it('matches the D7 midweek ledger numbers and clamps over-backfill / over-sync to 0', () => {
      // Exact example from midweek.html: C=$2400, P_trust=45%, U_pre=$1008 (42%), ΔP_now=9%, U_post=$206.4 (8.6%)
      const res = computeGapBreakdown({
        p_trust_pct: 45,
        u_pre_usd: 1_008,
        dp_now_pct: 9,
        u_post_received_usd: 206.4,
        cap_usd: 2_400,
      });
      expect(res.pre_trust_gap_pct).toBeCloseTo(3.0, 6);
      expect(res.syncing_pct).toBeCloseTo(0.4, 6);

      // Over-backfill (+15%) and over-reported post -> both clamped to 0
      const over = computeGapBreakdown({
        p_trust_pct: 45,
        u_pre_usd: 1_242, // 51.75% of 2400
        dp_now_pct: 9,
        u_post_received_usd: 240, // 10% of 2400
        cap_usd: 2_400,
      });
      expect(over.pre_trust_gap_pct).toBe(0);
      expect(over.syncing_pct).toBe(0);
    });

    it('guards against zero/negative/NaN cap_usd and non-finite inputs', () => {
      expect(
        computeGapBreakdown({
          p_trust_pct: 40,
          u_pre_usd: 200,
          dp_now_pct: 10,
          u_post_received_usd: 100,
          cap_usd: 0,
        }),
      ).toEqual({ pre_trust_gap_pct: 0, syncing_pct: 0 });

      expect(
        computeGapBreakdown({
          p_trust_pct: 40,
          u_pre_usd: 200,
          dp_now_pct: 10,
          u_post_received_usd: 100,
          cap_usd: Number.NaN,
        }),
      ).toEqual({ pre_trust_gap_pct: 0, syncing_pct: 0 });

      // Independent NaN guard per component
      const partialNan = computeGapBreakdown({
        p_trust_pct: Number.NaN,
        u_pre_usd: 200,
        dp_now_pct: 10,
        u_post_received_usd: 120, // 5% of 2400
        cap_usd: 2_400,
      });
      expect(partialNan.pre_trust_gap_pct).toBe(0);
      expect(partialNan.syncing_pct).toBeCloseTo(5.0, 6);

      // Negative dp_now_pct / u_pre_usd clamped safely
      const negInputs = computeGapBreakdown({
        p_trust_pct: 10,
        u_pre_usd: -50,
        dp_now_pct: -0.5,
        u_post_received_usd: -10,
        cap_usd: 2_400,
      });
      expect(negInputs.pre_trust_gap_pct).toBeCloseTo(10, 6);
      expect(negInputs.syncing_pct).toBe(0);
    });
  });
});
