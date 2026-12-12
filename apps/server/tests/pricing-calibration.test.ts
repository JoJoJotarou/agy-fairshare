import { AdminCalibrationResponseSchema } from '@agy-fairshare/shared';
import { describe, expect, it } from 'vitest';
import { runScheduledCleanup } from '../src/app.js';
import {
  cal3KvKey,
  deserializeCalV3State,
  PRIOR_CYCLE_REL_SD_5H,
  PRIOR_CYCLE_REL_SD_7D,
  PRIOR_PRESET_REL_SD,
} from '../src/calEstimator.js';
import {
  detectWindowRollover,
  finalizePendingClosedCyclesForGroup,
  isSpuriousIdleReset,
  normalizeAnchorObservedAt,
  processAnchorForWindow,
  settleWindowCalibration,
} from '../src/calibration.js';
import {
  CYCLE_HISTORY_5H_KEY,
  CYCLE_HISTORY_7D_KEY,
  parsePool5hCycleLedger,
  parsePool7dCycleLedger,
} from '../src/cycleHistory.js';
import { buildCapCycleUpsertWithGuardSql } from '../src/db/queries.js';
import {
  createDefaultGroupConfig,
  DEFAULT_MODEL_RATES,
  toUtcIso,
  validateGroupConfig,
} from '../src/defaults.js';
import { priceUsageEvent, stripEffortSuffix, validateModelRates } from '../src/pricing.js';
import { getGroupConfig } from '../src/state.js';
import {
  ADMIN_TOKEN,
  createServerTestHarness,
  insertTestSegment,
  makeEventId,
} from './test-helpers.js';

describe('pricing: dual-track USD, Carbon 3.0x, suffix stripping, BYOM ignore, fallback', () => {
  it('applies Carbon 3.0x quota_multiplier after stripping effort suffix', () => {
    const res = priceUsageEvent(
      'GEMINI-4-CARBON-HIGH',
      {
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 1_000_000,
      },
      DEFAULT_MODEL_RATES,
    );

    expect(res.ignored).toBe(false);
    if (!res.ignored) {
      expect(res.canonical_model).toBe('gemini-4-carbon');
      expect(res.pool_id).toBe('gemini');
      expect(res.is_unpriced).toBe(0);
      expect(res.api_usd).toBeCloseTo(24.0, 6); // $4 + $20
      expect(res.quota_multiplier).toBe(3.0);
      expect(res.quota_usd).toBeCloseTo(72.0, 6); // 3.0x
    }
  });

  it('strips effort suffixes without stripping -orchestrator and resolves longest alias first', () => {
    expect(
      stripEffortSuffix('gemini-pro-orchestrator', DEFAULT_MODEL_RATES.effort_suffix_regex),
    ).toBe('gemini-pro-orchestrator');
    expect(
      stripEffortSuffix(
        'gemini-pro-orchestrator-neon-thinking',
        DEFAULT_MODEL_RATES.effort_suffix_regex,
      ),
    ).toBe('gemini-pro-orchestrator-neon');

    const neon = priceUsageEvent(
      'gemini-pro-orchestrator-neon-high',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(neon.ignored).toBe(false);
    if (!neon.ignored) {
      expect(neon.canonical_model).toBe('gemini-4-neon');
      expect(neon.quota_multiplier).toBe(1.0);
      expect(neon.api_usd).toBeCloseTo(3.0, 6);
    }

    const orchCarbon = priceUsageEvent(
      'gemini-pro-orchestrator-max',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(orchCarbon.ignored).toBe(false);
    if (!orchCarbon.ignored) {
      expect(orchCarbon.canonical_model).toBe('gemini-4-carbon');
      expect(orchCarbon.quota_multiplier).toBe(3.0);
      expect(orchCarbon.quota_usd).toBeCloseTo(12.0, 6);
    }

    const flashWorker = priceUsageEvent(
      'gemini-flash-worker-agy',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(flashWorker.ignored).toBe(false);
    if (!flashWorker.ignored) {
      expect(flashWorker.canonical_model).toBe('gemini-4-hydrogen');
      expect(flashWorker.pool_id).toBe('gemini');
      expect(flashWorker.is_unpriced).toBe(0);
      expect(flashWorker.api_usd).toBeCloseTo(1.5, 6);
    }

    const hydrogenOrch = priceUsageEvent(
      'gemini-4-hydrogen-orchestrator-high',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(hydrogenOrch.ignored).toBe(false);
    if (!hydrogenOrch.ignored) {
      expect(hydrogenOrch.canonical_model).toBe('gemini-4-hydrogen');
      expect(hydrogenOrch.pool_id).toBe('gemini');
      expect(hydrogenOrch.is_unpriced).toBe(0);
      expect(hydrogenOrch.api_usd).toBeCloseTo(1.5, 6);
    }
  });

  it('ignores *byom* case-insensitively', () => {
    const r1 = priceUsageEvent(
      'my-BYOM-gpt5',
      { input_tokens: 5000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 500 },
      DEFAULT_MODEL_RATES,
    );
    expect(r1.ignored).toBe(true);
  });

  it('routes Claude to 3p pool with cache_creation tokens and flags unknown models as is_unpriced=1', () => {
    const claude = priceUsageEvent(
      'claude-opus-5-5-thinking',
      {
        input_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 1_000_000,
        output_tokens: 0,
      },
      DEFAULT_MODEL_RATES,
    );
    expect(claude.ignored).toBe(false);
    if (!claude.ignored) {
      expect(claude.pool_id).toBe('3p');
      expect(claude.api_usd).toBeCloseTo(5.0, 6);
      expect(claude.is_unpriced).toBe(0);
    }

    const unknown = priceUsageEvent(
      'future-model-9000-high',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(unknown.ignored).toBe(false);
    if (!unknown.ignored) {
      expect(unknown.is_unpriced).toBe(1);
      expect(unknown.pool_id).toBe('gemini');
      expect(unknown.api_usd).toBeCloseTo(2.0, 6);
    }
  });

  it('normalizes model/alias keys, rejects dangling aliases & ReDoS patterns, and prefers longer model prefix', () => {
    const ok = validateModelRates({
      ...DEFAULT_MODEL_RATES,
      models: { 'Gemini-Custom': DEFAULT_MODEL_RATES.fallback_rate },
      aliases: { 'Custom-Alias': 'GEMINI-CUSTOM' },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(Object.hasOwn(ok.value.models, 'gemini-custom')).toBe(true);
      expect(ok.value.aliases['custom-alias']).toBe('gemini-custom');
    }

    expect(
      validateModelRates({ ...DEFAULT_MODEL_RATES, aliases: { ghost: 'nonexistent-model' } }).ok,
    ).toBe(false);
    // S-P0-1: Reject ReDoS patterns (nested quantifiers, quantified alternations, {n} repetitions, backreferences)
    for (const badRe of ['-(a+)+$', '(a|a)*b', '(.*a){10}$', '-(a)\\1$']) {
      expect(
        validateModelRates({ ...DEFAULT_MODEL_RATES, effort_suffix_regex: badRe }).ok,
        badRe,
      ).toBe(false);
    }
    // Defensive fallback in stripEffortSuffix when given an unsafe regex
    expect(stripEffortSuffix('gemini-4-neon-high', '(a|a)*b')).toBe('gemini-4-neon');
    expect(
      validateModelRates({ ...DEFAULT_MODEL_RATES, ignored_patterns: ['a*b*c*d*e*f'] }).ok,
    ).toBe(false);

    const prefixed = priceUsageEvent(
      'gemini-4-neon-20261201',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      {
        ...DEFAULT_MODEL_RATES,
        aliases: { ...DEFAULT_MODEL_RATES.aliases, 'gemini-4': 'gemini-4-carbon' },
      },
    );
    expect(prefixed.ignored).toBe(false);
    if (!prefixed.ignored) {
      expect(prefixed.canonical_model).toBe('gemini-4-neon');
    }
  });
});

async function seedReadyTwoMemberGroup(
  h: ReturnType<typeof createServerTestHarness>,
  groupId = 'home-ultra',
  tier = 'ultra_5x',
) {
  const seeded = await h.seedGroupWithMembers(groupId, tier);
  const bobDeviceId = `${groupId}-bob-mac`;
  const enrollRes = await h.req('/v1/enroll', {
    method: 'POST',
    body: JSON.stringify({
      enroll_code: seeded.bobEnrollCode,
      device_id: bobDeviceId,
      os: 'macos',
      agent_version: '2.1.0',
    }),
  });
  expect(enrollRes.status).toBe(200);
  const { device_token: bobDeviceToken } = (await enrollRes.json()) as { device_token: string };
  return {
    ...seeded,
    bobDeviceId,
    bobDeviceToken,
  };
}

describe('calibration v3: trust start, relearn every cycle, formal tables, D6/D7/D8/D10 wiring & migration', () => {
  it('detects reset_at rollover (>60s shift or null toggle), flags spurious idle resets, and normalizes fast clocks', () => {
    expect(detectWindowRollover(null, null)).toBe(false);
    expect(detectWindowRollover(null, '2026-12-07T17:00:00Z')).toBe(true);
    expect(detectWindowRollover('2026-12-07T17:00:00Z', '2026-12-07T17:01:00Z')).toBe(false);
    expect(detectWindowRollover('2026-12-07T17:00:00Z', '2026-12-07T17:01:01Z')).toBe(true);

    const resetAt = '2026-12-14T11:20:20Z';
    expect(isSpuriousIdleReset(resetAt, null, Date.parse('2026-12-12T03:20:25Z'))).toBe(true);
    expect(isSpuriousIdleReset(resetAt, null, Date.parse('2026-12-14T11:19:19Z'))).toBe(true);
    expect(isSpuriousIdleReset(resetAt, null, Date.parse('2026-12-14T11:19:20Z'))).toBe(false);
    expect(isSpuriousIdleReset(resetAt, null, Date.parse('2026-12-14T11:25:00Z'))).toBe(false);

    const nowMs = Date.parse('2026-12-07T12:00:00Z');
    const norm = normalizeAnchorObservedAt('2026-12-07T12:03:00Z', nowMs, 180_000);
    expect(norm.obsIso).toBe('2026-12-07T12:00:00Z');
  });

  it('anchor -> trust start -> settle -> writes quota_windows, live cap_cycles & bucketed cap_points; member payload omits rel_sd and includes gap breakdown; enforces 10m throttle & skips saturated <= 0.5%', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T10:00:00Z' });
    try {
      const { aliceDeviceToken, bobDeviceToken, aliceDeviceId, bobDeviceId } =
        await seedReadyTwoMemberGroup(h, 'home-ultra', 'ultra_5x'); // gemini 5h preset = $150
      const reset5h = '2026-12-07T15:00:00Z';

      // Align device enrollment at 10:00:00 so group_ready_at = 10:00:00
      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-07T10:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Anchor 1 at 10:02 (95% remaining -> P_trust = 5% after settle), flushed through 10:05
      h.setNowMs(Date.parse('2026-12-07T10:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:05:00Z', logs_flushed_until = '2026-12-07T10:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 95.0,
              reset_at: reset5h,
              observed_at: '2026-12-07T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Trust start locked immediately at 10:02:00Z (P_trust = 5%), live cap_cycles row written with prior $150
      const calAfterTrust = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '5h')) as { value_json: string }
        ).value_json,
        '5h',
      );
      expect(calAfterTrust.trust_start_at).toBe('2026-12-07T10:02:00Z');
      expect(calAfterTrust.p_trust_pct).toBeCloseTo(5.0, 4);

      // Post-trust usage: $120 between 10:10 and 10:25 (Alice $60 + Bob $60)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-07T10:15:00Z',
        events: [
          {
            eventId: makeEventId(101),
            eventTs: '2026-12-07T10:15:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 60.0,
            quotaUsd: 60.0,
          },
        ],
      });
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'bob',
        deviceId: bobDeviceId,
        ingestedAt: '2026-12-07T10:20:00Z',
        events: [
          {
            eventId: makeEventId(102),
            eventTs: '2026-12-07T10:20:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 60.0,
            quotaUsd: 60.0,
          },
        ],
      });

      // Anchor 2 at 10:35 (remaining = 55% -> ΔP_post = 95 - 55 = 40pp; U_post = $120 -> c_obs = $300!)
      h.setNowMs(Date.parse('2026-12-07T10:38:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:38:00Z', logs_flushed_until = '2026-12-07T10:38:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      const anchor2 = await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:38:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 55.0,
              reset_at: reset5h,
              observed_at: '2026-12-07T10:35:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });
      expect(anchor2.status).toBe(200);

      const win1 = h.db.sqlite
        .prepare(
          `SELECT cap_usd, cap_source, cap_rel_sd FROM quota_windows
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .get() as { cap_usd: number; cap_source: string; cap_rel_sd: number };
      expect(win1.cap_source).toBe('auto_median');
      expect(win1.cap_usd).toBeGreaterThan(285);
      expect(win1.cap_usd).toBeLessThan(310);
      expect(win1.cap_rel_sd).toBeLessThan(0.1);

      // Live cap_cycles row exists with finalized_at IS NULL
      const liveCycle = h.db.sqlite
        .prepare(
          `SELECT trust_start_at, p_trust_pct, cap_usd, rel_sd, u_post_usd, p_post_pct, pre_trust_gap_pct, finalized_at
           FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .get() as {
        trust_start_at: string;
        p_trust_pct: number;
        cap_usd: number;
        rel_sd: number;
        u_post_usd: number;
        p_post_pct: number;
        pre_trust_gap_pct: number;
        finalized_at: string | null;
      };
      expect(liveCycle.finalized_at).toBeNull();
      expect(liveCycle.trust_start_at).toBe('2026-12-07T10:02:00Z');
      expect(liveCycle.p_trust_pct).toBeCloseTo(5.0, 4);
      expect(liveCycle.u_post_usd).toBeCloseTo(120, 4);
      expect(liveCycle.p_post_pct).toBeCloseTo(40, 4);
      expect(liveCycle.pre_trust_gap_pct).toBeCloseTo(5.0, 2);

      // Bucketed cap_points (5h -> 10m buckets: 10:00:00Z from trust-start settle, 10:30:00Z from 10:38 settle)
      const pts = h.db.sqlite
        .prepare(
          `SELECT point_at, cap_usd, p_post_pct, u_post_usd, not_joined_count
           FROM cap_points
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'
           ORDER BY point_at ASC`,
        )
        .all() as Array<{
        point_at: string;
        cap_usd: number;
        p_post_pct: number;
        u_post_usd: number;
        not_joined_count: number;
      }>;
      expect(pts.map((p) => p.point_at)).toEqual(['2026-12-07T10:00:00Z', '2026-12-07T10:30:00Z']);
      expect(pts[1]!.cap_usd).toBeCloseTo(win1.cap_usd, 4);
      expect(pts[1]!.not_joined_count).toBe(0);

      // Verify member-facing /v1/state and /v1/dashboard omit rel_sd / cap_rel_sd and expose gap breakdown!
      const stateRes = await h.req('/v1/state', { bearer: bobDeviceToken });
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as {
        pools: { gemini: { w5h: Record<string, unknown> } };
      };
      const w5hSnap = stateJson.pools.gemini.w5h;
      expect('cap_rel_sd' in w5hSnap).toBe(false);
      expect('rel_sd' in w5hSnap).toBe(false);
      expect(w5hSnap.not_joined_count).toBe(0);
      expect(w5hSnap.pre_trust_gap_pct).toBeCloseTo(5.0, 1);
      expect(w5hSnap.syncing_pct).toBeGreaterThanOrEqual(0);
      expect(w5hSnap.unexplained_pct).toBeCloseTo(
        Number(w5hSnap.pre_trust_gap_pct) + Number(w5hSnap.syncing_pct),
        2,
      );

      // 10-minute throttle: 3 minutes later (10:41) anchor drops to 40% -> does NOT re-settle yet
      h.setNowMs(Date.parse('2026-12-07T10:41:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:41:00Z', logs_flushed_until = '2026-12-07T10:41:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:41:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 40.0,
              reset_at: reset5h,
              observed_at: '2026-12-07T10:39:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });
      const winThrottled = h.db.sqlite
        .prepare(
          `SELECT cap_usd FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .get() as { cap_usd: number };
      expect(winThrottled.cap_usd).toBe(win1.cap_usd);

      // After 10m throttle (10:55), saturated anchor (0.2% <= 0.5%) must be skipped!
      h.setNowMs(Date.parse('2026-12-07T10:55:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:55:00Z', logs_flushed_until = '2026-12-07T10:55:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:55:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 0.2,
              reset_at: reset5h,
              observed_at: '2026-12-07T10:52:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });
      const calAfterSat = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '5h')) as { value_json: string }
        ).value_json,
        '5h',
      );
      // Settled on 10:39 (40% remaining), NOT on 10:52 (0.2% saturated)!
      expect(calAfterSat.last_settled_obs_ms).toBe(Date.parse('2026-12-07T10:39:00Z'));
    } finally {
      h.close();
    }
  });

  it('idle active member stale watermark does not freeze settlement; anchor settles strictly after 2m safety margin (now - 2m)', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset5h = '2026-12-07T15:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-07T09:50:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Bob is an idle active member whose logs_flushed_until is > 2 days old (hasn't used AI recently)
      h.setNowMs(Date.parse('2026-12-07T10:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:05:00Z', logs_flushed_until = '2026-12-05T10:00:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h,
              observed_at: '2026-12-07T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Alice spends $150 at 10:20 (<= T=10:30) and $50 at 10:31 (> T=10:30).
      // Anchor at T=10:30 shows 50% (true cap based on spend <= T is $300).
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-07T10:20:00Z',
        events: [
          {
            eventId: makeEventId(201),
            eventTs: '2026-12-07T10:20:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 150.0,
            quotaUsd: 150.0,
          },
        ],
      });
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-07T10:31:00Z',
        events: [
          {
            eventId: makeEventId(202),
            eventTs: '2026-12-07T10:31:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 50.0,
            quotaUsd: 50.0,
          },
        ],
      });

      // At now = 10:31:00 (< T + 2m = 10:32:00), anchor T=10:30 is too fresh -> NOT settled yet
      h.setNowMs(Date.parse('2026-12-07T10:31:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:31:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset5h,
              observed_at: '2026-12-07T10:30:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const beforeMatured = h.db.sqlite
        .prepare(
          `SELECT cap_usd, cap_source FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .get() as { cap_usd: number; cap_source: string };
      expect(beforeMatured.cap_usd).toBe(150);
      expect(beforeMatured.cap_source).toBe('preset');

      // Once now >= T + 2m (10:32:30 -> horizon 10:30:30 >= 10:30:00), Bob's >2d stale logs_flushed_until
      // does NOT freeze settlement; a subsequent heartbeat anchor (with unchanged logs_flushed_until) settles T
      // using spend strictly <= T ($150, excluding the $50 event at 10:31)!
      h.setNowMs(Date.parse('2026-12-07T10:32:30Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:31:00Z', // unchanged watermark
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset5h,
              observed_at: '2026-12-07T10:32:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const afterMatured = h.db.sqlite
        .prepare(
          `SELECT cap_usd, cap_source, cap_rel_sd FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .get() as { cap_usd: number; cap_source: string; cap_rel_sd: number };
      expect(afterMatured.cap_source).toBe('auto_median');
      expect(afterMatured.cap_usd).toBeGreaterThan(285);
      expect(afterMatured.cap_usd).toBeLessThan(310);
      expect(afterMatured.cap_rel_sd).toBeLessThan(0.1);

      const liveCycle = h.db.sqlite
        .prepare(
          `SELECT u_post_usd FROM cap_cycles WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h' AND finalized_at IS NULL`,
        )
        .get() as { u_post_usd: number };
      expect(liveCycle.u_post_usd).toBeCloseTo(150, 2);
    } finally {
      h.close();
    }
  });

  it('trust start moves later when a new active member joins without a device and later enrolls; pre-trust backfill reduces pre_trust_gap_pct without biasing cap_usd', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T10:00:00Z' });
    try {
      const { aliceDeviceToken, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset7d = '2026-12-14T00:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-07T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Anchor 1 at 10:02 (90% remaining) -> trust start locked at 10:02
      h.setNowMs(Date.parse('2026-12-07T10:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:05:00Z', logs_flushed_until = '2026-12-07T10:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 90.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Add a 3rd active member Carol (weight=0 still counts per D2!) with NO device yet
      const addCarol = await h.req('/v1/admin/members?group_id=home-ultra', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: 'carol',
          display_name: 'Carol',
          status: 'active',
          share_weight: 0,
        }),
      });
      expect(addCarol.status).toBe(200);

      // Anchor 2 arrives at 10:20 (80% remaining) -> Carol has no device -> trust_start_at cleared, cap stays preset ($1200), not_joined_count=1!
      h.setNowMs(Date.parse('2026-12-07T10:25:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:25:00Z', logs_flushed_until = '2026-12-07T10:25:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:25:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 80.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T10:20:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calNotReady = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '7d')) as { value_json: string }
        ).value_json,
        '7d',
      );
      expect(calNotReady.trust_start_at).toBeNull();

      const stateUnready = (await (
        await h.req('/v1/state', { bearer: aliceDeviceToken })
      ).json()) as {
        pools: { gemini: { w7d: { not_joined_count: number; pre_trust_gap_pct: number | null } } };
      };
      expect(stateUnready.pools.gemini.w7d.not_joined_count).toBe(1);
      expect(stateUnready.pools.gemini.w7d.pre_trust_gap_pct).toBeNull();

      // Carol enrolls her device at 11:00:00Z
      h.setNowMs(Date.parse('2026-12-07T11:00:00Z'));
      const carolEnroll = await h.req('/v1/admin/members/carol/enroll-code?group_id=home-ultra', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ ttl_minutes: 30 }),
      });
      const { enroll_code: carolCode } = (await carolEnroll.json()) as { enroll_code: string };
      const carolDev = await h.req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: carolCode,
          device_id: 'carol-mac',
          os: 'macos',
          agent_version: '2.1.0',
        }),
      });
      expect(carolDev.status).toBe(200);

      // Anchor 3 at 11:05 (75% remaining -> P_trust = 25%) settles at 11:08 -> new trust_start_at = 11:05:00Z!
      h.setNowMs(Date.parse('2026-12-07T11:08:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T11:08:00Z', logs_flushed_until = '2026-12-07T11:08:00Z'
           WHERE group_id = 'home-ultra'`,
        )
        .run();
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T11:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 75.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T11:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calReady = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '7d')) as { value_json: string }
        ).value_json,
        '7d',
      );
      expect(calReady.trust_start_at).toBe('2026-12-07T11:05:00Z');
      expect(calReady.p_trust_pct).toBeCloseTo(25.0, 4);

      // Massive biased pre-trust backfill ($900 before 11:05) + clean post-trust usage ($200 after 11:05)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'carol',
        deviceId: 'carol-mac',
        ingestedAt: '2026-12-07T11:10:00Z',
        events: [
          {
            eventId: makeEventId(301),
            eventTs: '2026-12-07T10:30:00Z', // BEFORE trust_start_at (11:05)
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 900.0,
            quotaUsd: 900.0,
          },
          {
            eventId: makeEventId(302),
            eventTs: '2026-12-07T11:15:00Z', // AFTER trust_start_at (11:05)
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 200.0,
            quotaUsd: 200.0,
          },
        ],
      });

      // Anchor 4 at 11:25 (65% remaining -> ΔP_post = 10pp; U_post = $200 -> true cap = $2000; pre-trust $900 must NOT bias cap!)
      h.setNowMs(Date.parse('2026-12-07T11:28:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T11:28:00Z', logs_flushed_until = '2026-12-07T11:28:00Z'
           WHERE group_id = 'home-ultra'`,
        )
        .run();
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T11:28:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 65.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T11:25:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const winRow = h.db.sqlite
        .prepare(
          `SELECT cap_usd FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '7d'`,
        )
        .get() as { cap_usd: number };
      expect(winRow.cap_usd).toBeGreaterThan(1900);
      expect(winRow.cap_usd).toBeLessThan(2080);

      // Over-reported pre-trust backfill clamps pre_trust_gap_pct cleanly to 0
      const stateAfter = (await (
        await h.req('/v1/state', { bearer: aliceDeviceToken })
      ).json()) as {
        pools: { gemini: { w7d: { pre_trust_gap_pct: number; not_joined_count: number } } };
      };
      expect(stateAfter.pools.gemini.w7d.not_joined_count).toBe(0);
      expect(stateAfter.pools.gemini.w7d.pre_trust_gap_pct).toBe(0);
    } finally {
      h.close();
    }
  });

  it('D8 relearn restarts THIS cycle trust start at next settled reading, preserves prev finalized prior & learned delta, and admin calibration endpoint enforces auth + schema', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-08T10:00:00Z' });
    try {
      const { aliceDeviceToken, bobDeviceToken, aliceDeviceId, bobDeviceId, bobWebToken } =
        await seedReadyTwoMemberGroup(h, 'home-ultra', 'ultra_5x');
      const reset7d = '2026-12-15T00:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T00:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Seed 14 finalized historical 7d cycles (most recent = $2000) to verify cycles[] caps at <= 12 newest-first
      const insHist = h.db.sqlite.prepare(
        `INSERT INTO cap_cycles (
           group_id, pool_id, window_type, cycle_start_at, cycle_end_at, trust_start_at, p_trust_pct,
           prior_cap_usd, prior_rel_sd, prior_source, cap_usd, rel_sd, u_post_usd, p_post_pct,
           pre_trust_gap_pct, deviation_pct, finalized_at, updated_at
         ) VALUES ('home-ultra', 'gemini', '7d', ?, ?, ?, 0, 2000, 0.2, 'prev_cycle', ?, 0.02, 1000, 50, 0, 0, ?, ?)`,
      );
      for (let i = 14; i >= 1; i--) {
        const startMs = Date.parse('2026-12-08T00:00:00Z') - i * 7 * 86400_000;
        const endMs = startMs + 7 * 86400_000;
        const capVal = i === 1 ? 2000 : 1950 + i;
        insHist.run(
          toUtcIso(startMs),
          toUtcIso(endMs),
          toUtcIso(startMs + 60_000),
          capVal,
          toUtcIso(endMs + 86400_000),
          toUtcIso(endMs + 86400_000),
        );
      }

      // Establish trust start at 10:02 (100% remaining), then settle a bad deviation at 10:30 ($140 for 10pp -> c_obs = $1400, -30% vs prev $2000 -> D6 alert active!)
      h.setNowMs(Date.parse('2026-12-08T10:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-08T10:05:00Z', logs_flushed_until = '2026-12-08T10:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-08T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 100.0,
              reset_at: reset7d,
              observed_at: '2026-12-08T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-08T10:15:00Z',
        events: [
          {
            eventId: makeEventId(401),
            eventTs: '2026-12-08T10:15:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 140.0,
            quotaUsd: 140.0,
          },
        ],
      });

      h.setNowMs(Date.parse('2026-12-08T10:35:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-08T10:35:00Z', logs_flushed_until = '2026-12-08T10:35:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-08T10:35:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 90.0,
              reset_at: reset7d,
              observed_at: '2026-12-08T10:30:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Auth checks on GET /v1/admin/calibration
      expect((await h.req('/v1/admin/calibration?group_id=home-ultra')).status).toBe(401);
      expect(
        (await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: bobDeviceToken }))
          .status,
      ).toBe(403);
      const bobLogin = await h.req('/v1/auth/session', {
        method: 'POST',
        sameOrigin: true,
        body: JSON.stringify({ token: bobWebToken }),
      });
      expect(bobLogin.status).toBe(200);
      const bobCookie = (bobLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
      expect(
        (await h.req('/v1/admin/calibration?group_id=home-ultra', { cookie: bobCookie })).status,
      ).toBe(403);

      // Admin cookie session is allowed (200)
      const adminLogin = await h.req('/v1/auth/session', {
        method: 'POST',
        sameOrigin: true,
        body: JSON.stringify({ token: ADMIN_TOKEN }),
      });
      expect(adminLogin.status).toBe(200);
      const adminCookie = (adminLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
      expect(
        (await h.req('/v1/admin/calibration?group_id=home-ultra', { cookie: adminCookie })).status,
      ).toBe(200);

      // Admin GET /v1/admin/calibration returns valid Zod schema payload with active D6 alert & 12 finalized cycles
      const calRes = await h.req('/v1/admin/calibration?group_id=home-ultra', {
        bearer: ADMIN_TOKEN,
      });
      expect(calRes.status).toBe(200);
      const calBody = AdminCalibrationResponseSchema.parse(await calRes.json());
      const g7 = calBody.pools.gemini.w7d;
      expect(g7.current.prior_cap_usd).toBe(2000);
      expect(g7.current.prior_rel_sd).toBe(PRIOR_CYCLE_REL_SD_7D);
      expect(g7.current.prior_source).toBe('prev_cycle');
      expect(g7.current.trust_start_at).toBe('2026-12-08T10:02:00Z');
      expect(g7.current.u_post_usd).toBeCloseTo(140, 2);
      expect(g7.current.p_post_pct).toBeCloseTo(10, 2);
      expect(g7.alert.active).toBe(true);
      expect(g7.alert.prev_cap_usd).toBe(2000);
      expect(g7.alert.deviation_pct!).toBeLessThan(-8);
      expect(g7.cycles).toHaveLength(12);
      expect(g7.cycles[0]!.cap_usd).toBe(2000);
      expect(g7.points.length).toBeGreaterThanOrEqual(1);

      // Trigger D8 Relearn at 10:40:00Z -> resets THIS cycle back to prior ($2000, rel_sd=0.20), clears trust_start_at, sets manual_reset_at_ms
      h.setNowMs(Date.parse('2026-12-08T10:40:00Z'));
      const relearnRes = await h.req(
        '/v1/admin/windows/gemini/7d/recalibrate?group_id=home-ultra',
        {
          method: 'POST',
          bearer: ADMIN_TOKEN,
        },
      );
      expect(relearnRes.status).toBe(200);
      const relearnBody = (await relearnRes.json()) as {
        window: { cap_usd: number; cap_source: string; cap_rel_sd: number };
      };
      expect(relearnBody.window.cap_usd).toBe(2000);
      expect(relearnBody.window.cap_source).toBe('auto_median');
      expect(relearnBody.window.cap_rel_sd).toBe(PRIOR_CYCLE_REL_SD_7D);

      // Next settled anchor at 10:45 (88% remaining -> P_trust = 12%) becomes the new trust start!
      h.setNowMs(Date.parse('2026-12-08T10:48:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-08T10:48:00Z', logs_flushed_until = '2026-12-08T10:48:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-08T10:48:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 88.0,
              reset_at: reset7d,
              observed_at: '2026-12-08T10:45:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calAfterRelearn = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calAfterRelearn.pools.gemini.w7d.current.trust_start_at).toBe('2026-12-08T10:45:00Z');
      expect(calAfterRelearn.pools.gemini.w7d.current.p_trust_pct).toBeCloseTo(12.0, 2);
      expect(calAfterRelearn.pools.gemini.w7d.alert.active).toBe(false);
    } finally {
      h.close();
    }
  });

  it('Scheme B immediate finalization: rollover finalizes closing cycle in the same /v1/anchor request and expired cycles finalize immediately via cron without 24h grace', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-01T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset5h1 = '2026-12-01T15:00:00Z';
      const reset5h2 = '2026-12-01T20:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Cycle 1: trust start at 10:05 (100% remaining), Bob's logs_flushed_until intentionally stale
      h.setNowMs(Date.parse('2026-12-01T10:08:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T10:08:00Z', logs_flushed_until = '2026-12-01T09:30:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // $100 usage at 12:00, anchor at 14:50 shows 50% (true cap = $200)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T12:00:00Z',
        events: [
          {
            eventId: makeEventId(501),
            eventTs: '2026-12-01T12:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 100.0,
            quotaUsd: 100.0,
          },
        ],
      });
      h.setNowMs(Date.parse('2026-12-01T14:55:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T14:55:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T14:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Rollover to Cycle 2 at 15:08 (NO 24h grace, Bob's logs_flushed_until still stale at 09:30):
      // Cycle 1 MUST finalize immediately in THIS SAME /v1/anchor request, and Cycle 2 MUST
      // immediately inherit prior_source='prev_cycle' (~$200) with zero flash back to preset ($150)!
      h.setNowMs(Date.parse('2026-12-01T15:08:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T15:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h2,
              observed_at: '2026-12-01T15:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const finalizedAfterRollover = h.db.sqlite
        .prepare(
          `SELECT cycle_start_at, cap_usd, rel_sd, finalized_at FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h' AND finalized_at IS NOT NULL
           ORDER BY cycle_start_at ASC`,
        )
        .all() as Array<{
        cycle_start_at: string;
        cap_usd: number;
        rel_sd: number;
        finalized_at: string;
      }>;
      expect(finalizedAfterRollover.length).toBe(1);
      expect(finalizedAfterRollover[0]!.cap_usd).toBeCloseTo(200, 0);

      const winAfterRollover = h.db.sqlite
        .prepare(
          `SELECT cap_usd, cap_source, cap_rel_sd FROM quota_windows
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .get() as { cap_usd: number; cap_source: string; cap_rel_sd: number };
      expect(winAfterRollover.cap_source).toBe('auto_median');
      expect(winAfterRollover.cap_usd).toBeCloseTo(200, 0);
      expect(winAfterRollover.cap_rel_sd).toBe(PRIOR_CYCLE_REL_SD_5H);

      const calImmediate = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calImmediate.pools.gemini.w5h.current.prior_source).toBe('prev_cycle');
      expect(calImmediate.pools.gemini.w5h.current.prior_cap_usd).toBeCloseTo(200, 0);
      expect(calImmediate.pools.gemini.w5h.current.prior_rel_sd).toBe(PRIOR_CYCLE_REL_SD_5H);
      expect(calImmediate.pools.gemini.w5h.cycles.length).toBe(1);

      // Cycle 2 settles live with $110 usage -> 50% remaining (~$220)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T16:00:00Z',
        events: [
          {
            eventId: makeEventId(502),
            eventTs: '2026-12-01T16:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 110.0,
            quotaUsd: 110.0,
          },
        ],
      });
      h.setNowMs(Date.parse('2026-12-01T17:00:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T17:00:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset5h2,
              observed_at: '2026-12-01T16:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Cycle 2 expires past scheduled_end_at (20:00:00Z) with NO new anchor yet:
      // Cron at 20:01:00Z (1m after expiry, no 24h wait) finalizes Cycle 2 immediately!
      h.setNowMs(Date.parse('2026-12-01T20:01:00Z'));
      const cronStats = await runScheduledCleanup(h.db, Date.parse('2026-12-01T20:01:00Z'));
      expect(cronStats.finalized_cal_cycles).toBeGreaterThanOrEqual(1);

      const finalizedAfterCron = h.db.sqlite
        .prepare(
          `SELECT cycle_start_at, cap_usd, finalized_at FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h' AND finalized_at IS NOT NULL
           ORDER BY cycle_start_at ASC`,
        )
        .all() as Array<{ cycle_start_at: string; cap_usd: number; finalized_at: string }>;
      expect(finalizedAfterCron.length).toBe(2);
      expect(finalizedAfterCron[1]!.cap_usd).toBeGreaterThan(210);
      expect(finalizedAfterCron[1]!.cap_usd).toBeLessThan(230);

      const calAfterCron = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calAfterCron.pools.gemini.w5h.cycles.length).toBe(2);
      expect(calAfterCron.pools.gemini.w5h.current.prior_source).toBe('prev_cycle');
      expect(calAfterCron.pools.gemini.w5h.current.prior_cap_usd).toBeCloseTo(
        finalizedAfterCron[1]!.cap_usd,
        1,
      );
    } finally {
      h.close();
    }
  });

  it('tolerates legacy admin_override rows, legacy cal:* and cal2:* KV keys without crashing, and cleans them via cron', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const nowIso = '2026-12-07T10:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE quota_windows SET cap_usd = 500, cap_source = 'admin_override', cap_rel_sd = NULL
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .run();
      h.db.sqlite
        .prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           VALUES ('home-ultra', 'cal:gemini:5h', '{"samples":[500],"pending_end":null}', ?),
                  ('home-ultra', 'cal2:gemini:5h', '{"version":2,"rev":4,"posterior":{"mu":6.2,"var":0.02}}', ?),
                  ('home-ultra', 'cal2:gemini:rho', '{"mu":2.0,"var":0.01,"n":5}', ?),
                  ('home-ultra', 'cal2:roster_changed_at', '{"updated_at":"2026-12-06T00:00:00Z"}', ?)`,
        )
        .run(nowIso, nowIso, nowIso, nowIso);

      // Legacy group_config.calibration is stripped cleanly
      const legacyCfg = {
        ...createDefaultGroupConfig('Home Ultra', 'ultra_5x', 'home-ultra'),
        calibration: { quiet_minutes: 15, min_samples: 3 },
      };
      expect(validateGroupConfig(legacyCfg).ok).toBe(true);
      expect('calibration' in (await getGroupConfig(h.db, 'home-ultra'))).toBe(false);

      // Admin overview & calibration handle cap_rel_sd=NULL cleanly
      const ovRes = await h.req('/v1/admin/overview?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      expect(ovRes.status).toBe(200);
      const ovJson = (await ovRes.json()) as {
        windows: Array<{ pool_id: string; window_type: string; cap_rel_sd: number }>;
      };
      const g5Before = ovJson.windows.find(
        (w) => w.pool_id === 'gemini' && w.window_type === '5h',
      )!;
      expect(g5Before.cap_rel_sd).toBe(PRIOR_CYCLE_REL_SD_5H);
      const g7Before = ovJson.windows.find(
        (w) => w.pool_id === 'gemini' && w.window_type === '7d',
      )!;
      expect(g7Before.cap_rel_sd).toBe(PRIOR_PRESET_REL_SD);

      // Anchor + settle creates cal3:gemini:5h cleanly while ignoring legacy cal:* and cal2:* keys
      const reset5h = '2026-12-07T15:00:00Z';
      h.setNowMs(Date.parse('2026-12-07T10:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-07T09:00:00Z', last_seen_at = '2026-12-07T10:05:00Z', logs_flushed_until = '2026-12-07T10:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-07T09:00:00Z' WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(aliceDeviceId);
      const a1 = await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h,
              observed_at: '2026-12-07T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });
      expect(a1.status).toBe(200);
      expect(h.hasKv('home-ultra', 'cal3:gemini:5h')).toBe(true);

      // Cron cleans all legacy cal:* and cal2:* keys while preserving cal3:*
      const cronStats = await runScheduledCleanup(h.db, Date.parse('2026-12-07T12:00:00Z'));
      expect(cronStats.pruned_legacy_cal_keys).toBe(4);
      expect(h.hasKv('home-ultra', 'cal:gemini:5h')).toBe(false);
      expect(h.hasKv('home-ultra', 'cal2:gemini:5h')).toBe(false);
      expect(h.hasKv('home-ultra', 'cal2:gemini:rho')).toBe(false);
      expect(h.hasKv('home-ultra', 'cal2:roster_changed_at')).toBe(false);
      expect(h.hasKv('home-ultra', 'cal3:gemini:5h')).toBe(true);
    } finally {
      h.close();
    }
  });

  it('finalization CAS guarded by unique fin_token: concurrent live settle bumping cal3.rev never marks cycle finalized or loses cap_cycles row', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-01T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset5h1 = '2026-12-01T15:00:00Z';
      const reset5h2 = '2026-12-01T20:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      h.setNowMs(Date.parse('2026-12-01T10:08:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T10:08:00Z', logs_flushed_until = '2026-12-01T10:08:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T12:00:00Z',
        events: [
          {
            eventId: makeEventId(601),
            eventTs: '2026-12-01T12:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 100.0,
            quotaUsd: 100.0,
          },
        ],
      });

      h.setNowMs(Date.parse('2026-12-01T14:55:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T14:55:00Z', logs_flushed_until = '2026-12-01T14:55:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T14:55:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T14:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Roll over to cycle 2
      h.setNowMs(Date.parse('2026-12-01T15:08:00Z'));
      await processAnchorForWindow(
        h.db,
        'home-ultra',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 100.0,
          reset_at: reset5h2,
          observed_at: '2026-12-01T15:05:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        h.getNowMs(),
      );

      // Simulate concurrent live settle bumping cal3.rev right before finalization write batch executes
      const origBatch = h.db.batch.bind(h.db);
      let injectedRace = false;
      const racingDb = Object.create(h.db) as typeof h.db;
      racingDb.batch = async <T = unknown>(
        stmts: D1PreparedStatement[],
      ): Promise<D1Result<T>[]> => {
        const isFinWrite = stmts.some((s) =>
          (s as unknown as { sql?: string }).sql?.includes('$.fin_token'),
        );
        if (isFinWrite && !injectedRace) {
          injectedRace = true;
          const cur = h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '5h')) as { value_json: string };
          const bumped = { ...JSON.parse(cur.value_json), rev: JSON.parse(cur.value_json).rev + 1 };
          h.db.sqlite
            .prepare(
              `UPDATE config_kv SET value_json = ? WHERE group_id = 'home-ultra' AND key = ?`,
            )
            .run(JSON.stringify(bumped), cal3KvKey('gemini', '5h'));
        }
        return origBatch<T>(stmts);
      };

      // Advance devices' flush watermarks past Cycle 1 end (15:00 + 2m) so finalization is eligible
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T15:08:00Z', logs_flushed_until = '2026-12-01T15:08:00Z'
           WHERE group_id = 'home-ultra'`,
        )
        .run();

      const finMs = Date.parse('2026-12-01T15:08:00Z');
      const raceRes = await finalizePendingClosedCyclesForGroup(racingDb, 'home-ultra', finMs);
      expect(injectedRace).toBe(true);
      expect(raceRes.finalizedCount).toBe(0);

      // Ledger must NOT have marked cycle 1 finalized
      const ledgerAfterRace = parsePool5hCycleLedger(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(CYCLE_HISTORY_5H_KEY) as { value_json: string }
        ).value_json,
      );
      expect(ledgerAfterRace.pools.gemini[0]?.cal_finalized).toBe(false);

      // Next retry succeeds cleanly
      const retryRes = await finalizePendingClosedCyclesForGroup(h.db, 'home-ultra', finMs);
      expect(retryRes.finalizedCount).toBe(1);
      const ledgerAfterRetry = parsePool5hCycleLedger(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(CYCLE_HISTORY_5H_KEY) as { value_json: string }
        ).value_json,
      );
      expect(ledgerAfterRetry.pools.gemini[0]?.cal_finalized).toBe(true);
    } finally {
      h.close();
    }
  });

  it('manual /reset resets accounting_started_at and restarts trust start from first post-reset settled anchor', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset7d = '2026-12-14T00:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-07T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Anchor 1 at 10:02 (90% remaining)
      h.setNowMs(Date.parse('2026-12-07T10:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:05:00Z', logs_flushed_until = '2026-12-07T10:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 90.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Admin triggers /reset at 11:00:00Z
      h.setNowMs(Date.parse('2026-12-07T11:00:00Z'));
      const resetRes = await h.req('/v1/admin/windows/gemini/7d/reset?group_id=home-ultra', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
      });
      expect(resetRes.status).toBe(200);

      // Post-reset anchor 1 at 11:02 (85% remaining -> P_trust = 15%) settles at 11:05
      h.setNowMs(Date.parse('2026-12-07T11:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T11:05:00Z', logs_flushed_until = '2026-12-07T11:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T11:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 85.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T11:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Post-reset usage $200 at 11:15 -> anchor at 11:25 (75% remaining -> ΔP_post = 10pp -> C ≈ $2000)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-07T11:15:00Z',
        events: [
          {
            eventId: makeEventId(701),
            eventTs: '2026-12-07T11:15:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 200.0,
            quotaUsd: 200.0,
          },
        ],
      });
      h.setNowMs(Date.parse('2026-12-07T11:28:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T11:28:00Z', logs_flushed_until = '2026-12-07T11:28:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T11:28:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 75.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T11:25:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calRow = h.db.sqlite
        .prepare(
          `SELECT cap_usd FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '7d'`,
        )
        .get() as { cap_usd: number };
      expect(calRow.cap_usd).toBeGreaterThan(1900);
      expect(calRow.cap_usd).toBeLessThan(2080);

      // Verify cycle_history_7d recorded manual_reset entry
      expect(h.hasKv('home-ultra', CYCLE_HISTORY_7D_KEY)).toBe(true);
    } finally {
      h.close();
    }
  });

  it('Finding 1: finalizes expired cycles immediately via now - 2m despite idle device stale logs_flushed_until, and never uses anchors newer than now - 2m for fallback', async () => {
    // Sub-case A: Fallback finalization is NOT blocked by an online idle device's stale logs_flushed_until,
    // and succeeds immediately using anchors <= now - 2m.
    const h = createServerTestHarness({ nowIso: '2026-12-01T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset5h1 = '2026-12-01T15:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Trust start at 10:05 (100% remaining), $100 spend at 12:00
      h.setNowMs(Date.parse('2026-12-01T10:08:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T10:08:00Z', logs_flushed_until = '2026-11-29T00:00:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T12:00:00Z',
        events: [
          {
            eventId: makeEventId(8101),
            eventTs: '2026-12-01T12:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 100.0,
            quotaUsd: 100.0,
          },
        ],
      });

      // Post 14:50 @ 50% at now = 14:51 (< 14:52, so NOT settled live yet),
      // while Bob is STILL online with stale logs_flushed_until = 2026-11-29T00:00:00Z.
      h.setNowMs(Date.parse('2026-12-01T14:51:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T14:51:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T14:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // At 15:00:30 (horizon 14:58:30 >= 14:50:00), Bob is online with 2-day-stale logs_flushed_until:
      // Must NOT block! Fallback immediately finalizes with $100 / 50pp (~$200).
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T15:00:30Z', logs_flushed_until = '2026-11-29T00:00:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      const okRes = await finalizePendingClosedCyclesForGroup(
        h.db,
        'home-ultra',
        Date.parse('2026-12-01T15:00:30Z'),
      );
      expect(okRes.finalizedCount).toBe(1);

      const finalizedRow = h.db.sqlite
        .prepare(
          `SELECT cap_usd, u_post_usd, finalized_at FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h' AND finalized_at IS NOT NULL`,
        )
        .get() as { cap_usd: number; u_post_usd: number; finalized_at: string };
      expect(finalizedRow.u_post_usd).toBeCloseTo(100, 1);
      expect(finalizedRow.cap_usd).toBeGreaterThan(185);
      expect(finalizedRow.cap_usd).toBeLessThan(215);
    } finally {
      h.close();
    }

    // Sub-case B: Never uses an infinite horizon — an anchor newer than now - 2m is NOT used for fallback estimation.
    const h2 = createServerTestHarness({ nowIso: '2026-12-01T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h2,
        'home-ultra',
        'ultra_5x',
      );
      const reset5h1 = '2026-12-01T15:00:00Z';
      h2.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      h2.setNowMs(Date.parse('2026-12-01T10:08:00Z'));
      h2.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T10:08:00Z', logs_flushed_until = '2026-12-01T10:08:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h2.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      insertTestSegment(h2.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T12:00:00Z',
        events: [
          {
            eventId: makeEventId(8102),
            eventTs: '2026-12-01T12:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 100.0,
            quotaUsd: 100.0,
          },
        ],
      });

      // Only post-trust anchor is at 14:59:30 (> now - 2m at 15:00:30!)
      h2.setNowMs(Date.parse('2026-12-01T14:59:45Z'));
      await h2.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T14:59:45Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T14:59:30Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // At 15:00:30 (settleHorizon = 14:58:30 < 14:59:30): cycle closes cleanly without using 14:59:30
      const noInfRes = await finalizePendingClosedCyclesForGroup(
        h2.db,
        'home-ultra',
        Date.parse('2026-12-01T15:00:30Z'),
      );
      expect(noInfRes.closedCount).toBe(1);
      expect(noInfRes.finalizedCount).toBe(0);

      const fabricatedCount = (
        h2.db.sqlite
          .prepare(
            `SELECT COUNT(*) AS cnt FROM cap_cycles
             WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h' AND finalized_at IS NOT NULL`,
          )
          .get() as { cnt: number }
      ).cnt;
      expect(fabricatedCount).toBe(0);
    } finally {
      h2.close();
    }
  });

  it('Finding 2: refuses late anchor for an already-finalized cycle and enforces WHERE finalized_at IS NULL on cap_cycles upsert SQL', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-01T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset5h1 = '2026-12-01T15:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Cycle 1 settles at $100 (50% used for $50)
      h.setNowMs(Date.parse('2026-12-01T10:08:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T10:08:00Z', logs_flushed_until = '2026-12-01T10:08:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T12:00:00Z',
        events: [
          {
            eventId: makeEventId(8201),
            eventTs: '2026-12-01T12:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 50.0,
            quotaUsd: 50.0,
          },
        ],
      });

      h.setNowMs(Date.parse('2026-12-01T14:55:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T14:55:00Z', logs_flushed_until = '2026-12-01T14:55:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T14:55:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T14:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Finalize expired Cycle 1 at 15:05 after devices flushed past 15:02
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T15:05:00Z', logs_flushed_until = '2026-12-01T15:05:00Z'
           WHERE group_id = 'home-ultra'`,
        )
        .run();
      const finRes = await finalizePendingClosedCyclesForGroup(
        h.db,
        'home-ultra',
        Date.parse('2026-12-01T15:05:00Z'),
      );
      expect(finRes.finalizedCount).toBe(1);

      const finalizedBefore = h.db.sqlite
        .prepare(
          `SELECT cycle_start_at, cap_usd, finalized_at FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .get() as { cycle_start_at: string; cap_usd: number; finalized_at: string };
      expect(finalizedBefore.finalized_at).not.toBeNull();
      expect(finalizedBefore.cap_usd).toBeCloseTo(100, 0);

      // 1) Entry path refuses a late anchor (14:58 > 14:50) belonging to the finalized cycle
      h.setNowMs(Date.parse('2026-12-01T15:06:00Z'));
      const lateRes = await processAnchorForWindow(
        h.db,
        'home-ultra',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 25.0,
          reset_at: reset5h1,
          observed_at: '2026-12-01T14:58:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        h.getNowMs(),
      );
      expect(lateRes.updated).toBe(false);
      expect(lateRes.ignoredOutOfOrder).toBe(true);

      // 2) Direct SQL live upsert cannot overwrite finalized cap ($100 -> $200)
      await h.db
        .prepare(buildCapCycleUpsertWithGuardSql(''))
        .bind(
          'gemini',
          '5h',
          finalizedBefore.cycle_start_at,
          reset5h1,
          '2026-12-01T10:05:00Z',
          0,
          150,
          0.5,
          'preset',
          200,
          0.05,
          100,
          50,
          0,
          0,
          null,
          '2026-12-01T15:06:00Z',
          'home-ultra',
        )
        .run();

      const finalizedAfter = h.db.sqlite
        .prepare(
          `SELECT cap_usd, finalized_at FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h' AND cycle_start_at = ?`,
        )
        .get(finalizedBefore.cycle_start_at) as { cap_usd: number; finalized_at: string };
      expect(finalizedAfter.cap_usd).toBeCloseTo(finalizedBefore.cap_usd, 4);
      expect(finalizedAfter.finalized_at).toBe(finalizedBefore.finalized_at);
    } finally {
      h.close();
    }
  });

  it('Finding 3: ±2m 7d reset_at jitter only updates cycle end time and preserves trust start, cycle_start_at, and ring across calibration and ledger', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T10:00:00Z' });
    try {
      const { aliceDeviceToken, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset7dInitial = '2026-12-14T07:00:00Z';
      const reset7dJittered = '2026-12-14T07:02:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-07T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      h.setNowMs(Date.parse('2026-12-07T10:08:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:08:00Z', logs_flushed_until = '2026-12-07T10:08:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 95.0,
              reset_at: reset7dInitial,
              observed_at: '2026-12-07T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calBefore = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '7d')) as { value_json: string }
        ).value_json,
        '7d',
      );
      expect(calBefore.trust_start_at).toBe('2026-12-07T10:05:00Z');
      expect(calBefore.cycle_start_at).toBe('2026-12-07T07:00:00Z');

      // Google shifts 7d reset_at by +2 minutes mid-week (remaining drops 95% -> 94%)
      h.setNowMs(Date.parse('2026-12-08T10:08:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-08T10:08:00Z', logs_flushed_until = '2026-12-08T10:08:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-08T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 94.0,
              reset_at: reset7dJittered,
              observed_at: '2026-12-08T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calAfter = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '7d')) as { value_json: string }
        ).value_json,
        '7d',
      );
      expect(calAfter.cycle_start_at).toBe('2026-12-07T07:00:00Z');
      expect(calAfter.cycle_end_at).toBe(reset7dJittered);
      expect(calAfter.trust_start_at).toBe('2026-12-07T10:05:00Z');
      expect(calAfter.ring).toHaveLength(2);

      const ledger7d = parsePool7dCycleLedger(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(CYCLE_HISTORY_7D_KEY) as { value_json: string }
        ).value_json,
      );
      expect(ledger7d.pools.gemini).toHaveLength(1);
      expect(ledger7d.pools.gemini[0]!.start_at).toBe('2026-12-07T07:00:00Z');
      expect(ledger7d.pools.gemini[0]!.scheduled_end_at).toBe(reset7dJittered);
      expect(ledger7d.pools.gemini[0]!.ended_at).toBeNull();
    } finally {
      h.close();
    }
  });

  it('Finding 4: establishes trust start after last member enrolls even with unchanged remaining_pct and no new usage, and immediately recomputes when readiness changes', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T10:00:00Z' });
    try {
      // Seed 2-member group where ONLY Alice has a device (Bob not enrolled yet -> unready)
      const seeded = await h.seedGroupWithMembers('home-ultra', 'ultra_5x');
      const reset7d = '2026-12-14T00:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-07T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Anchor 1 at 10:02 (80% remaining) while Bob has no device -> trust_start_at must stay null
      h.setNowMs(Date.parse('2026-12-07T10:05:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: seeded.aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 80.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calUnready = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '7d')) as { value_json: string }
        ).value_json,
        '7d',
      );
      expect(calUnready.trust_start_at).toBeNull();

      // Bob enrolls his device at 10:30:00Z (group becomes ready!)
      h.setNowMs(Date.parse('2026-12-07T10:30:00Z'));
      const codeRes = await h.req('/v1/admin/members/bob/enroll-code?group_id=home-ultra', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
      });
      const { enroll_code } = (await codeRes.json()) as { enroll_code: string };
      const bobEnrollRes = await h.req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code,
          device_id: 'bob-dev-ready',
          os: 'macos',
          agent_version: '2.1.0',
        }),
      });
      expect(bobEnrollRes.status).toBe(200);

      // Anchor 2 at 10:32 with IDENTICAL remaining_pct (80.0%) and NO new usage -> MUST NOT be deduped!
      h.setNowMs(Date.parse('2026-12-07T10:35:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:35:00Z', logs_flushed_until = '2026-12-07T10:35:00Z'
           WHERE group_id = 'home-ultra' AND device_id = 'bob-dev-ready'`,
        )
        .run();
      const postReadyRes = await h.req('/v1/anchor', {
        method: 'POST',
        bearer: seeded.aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:35:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 80.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T10:32:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });
      expect(((await postReadyRes.json()) as { updated_windows: number }).updated_windows).toBe(1);

      const calReady = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '7d')) as { value_json: string }
        ).value_json,
        '7d',
      );
      expect(calReady.trust_start_at).toBe('2026-12-07T10:32:00Z');
      expect(calReady.p_trust_pct).toBeCloseTo(20.0, 4);

      // Now revoke Bob's device so group becomes unready again -> next unchanged anchor immediately clears trust_start_at!
      h.db.sqlite
        .prepare(
          `UPDATE devices SET status = 'revoked' WHERE group_id = 'home-ultra' AND device_id = 'bob-dev-ready'`,
        )
        .run();
      h.setNowMs(Date.parse('2026-12-07T10:36:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: seeded.aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:36:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 80.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T10:35:30Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calInvalidated = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '7d')) as { value_json: string }
        ).value_json,
        '7d',
      );
      expect(calInvalidated.trust_start_at).toBeNull();
    } finally {
      h.close();
    }
  });

  it('Finding 5: reverts estimate to prior, clears deviation alert, and allows retry once horizon advances when a pre-deduct rebound evicts a settled 94% reading back to 99%', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-08T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset7d = '2026-12-15T00:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T00:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Seed previous finalized cycle at $2000 so D6 alert fires on large drop
      h.db.sqlite
        .prepare(
          `INSERT INTO cap_cycles (
             group_id, pool_id, window_type, cycle_start_at, cycle_end_at, trust_start_at, p_trust_pct,
             prior_cap_usd, prior_rel_sd, prior_source, cap_usd, rel_sd, u_post_usd, p_post_pct,
             pre_trust_gap_pct, deviation_pct, finalized_at, updated_at
           ) VALUES ('home-ultra', 'gemini', '7d', '2026-12-01T00:00:00Z', '2026-12-08T00:00:00Z',
                     '2026-12-01T00:10:00Z', 0, 2000, 0.2, 'prev_cycle', 2000, 0.02, 1000, 50, 0, 0,
                     '2026-12-08T00:05:00Z', '2026-12-08T00:05:00Z')`,
        )
        .run();

      // Trust start at 10:02 (100% remaining)
      h.setNowMs(Date.parse('2026-12-08T10:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-08T10:05:00Z', logs_flushed_until = '2026-12-08T10:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-08T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 100.0,
              reset_at: reset7d,
              observed_at: '2026-12-08T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Small usage $20, pre-deduct dip drops remaining 100% -> 94% (ΔP=6pp >= 5pp -> C drops far below $2000, alert fires!)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-08T10:10:00Z',
        events: [
          {
            eventId: makeEventId(8501),
            eventTs: '2026-12-08T10:10:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 20.0,
            quotaUsd: 20.0,
          },
        ],
      });
      h.setNowMs(Date.parse('2026-12-08T10:18:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-08T10:18:00Z', logs_flushed_until = '2026-12-08T10:18:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-08T10:18:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 94.0,
              reset_at: reset7d,
              observed_at: '2026-12-08T10:15:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calDip = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calDip.pools.gemini.w7d.alert.active).toBe(true);
      expect(calDip.pools.gemini.w7d.current.cap_usd).toBeLessThan(1500);

      // 2 minutes later (within 10m throttle!), remaining rebounds 94% -> 99% (evicting 94%, leaving ΔP=1pp < 2pp)
      h.setNowMs(Date.parse('2026-12-08T10:20:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-08T10:20:00Z', logs_flushed_until = '2026-12-08T10:20:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-08T10:20:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 99.0,
              reset_at: reset7d,
              observed_at: '2026-12-08T10:17:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Estimate MUST revert to prior ($2000), alert MUST clear, and throttle MUST be cleared for immediate retry!
      const calRebounded = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calRebounded.pools.gemini.w7d.alert.active).toBe(false);
      expect(calRebounded.pools.gemini.w7d.current.cap_usd).toBeCloseTo(2000, 0);
      expect(calRebounded.pools.gemini.w7d.current.rel_sd).toBe(PRIOR_CYCLE_REL_SD_7D);
      expect(calRebounded.pools.gemini.w7d.current.observation_valid).toBe(false);

      // Genuine usage ($200 more -> $220 total) and anchor at 10:22 (89% remaining -> ΔP=11pp, cap=$2000) arrives
      // before horizon advances, then horizon advances -> settles immediately (not blocked by stale throttle)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-08T10:21:00Z',
        events: [
          {
            eventId: makeEventId(8502),
            eventTs: '2026-12-08T10:21:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 200.0,
            quotaUsd: 200.0,
          },
        ],
      });
      h.setNowMs(Date.parse('2026-12-08T10:25:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-08T10:25:00Z', logs_flushed_until = '2026-12-08T10:25:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-08T10:25:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 89.0,
              reset_at: reset7d,
              observed_at: '2026-12-08T10:22:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calRetried = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calRetried.pools.gemini.w7d.current.observation_valid).toBe(true);
      expect(calRetried.pools.gemini.w7d.current.p_post_pct).toBeCloseTo(11, 1);
      expect(calRetried.pools.gemini.w7d.current.cap_usd).toBeCloseTo(2000, 0);
      expect(calRetried.pools.gemini.w7d.alert.active).toBe(false);
    } finally {
      h.close();
    }
  });

  it('Finding 7: keeps legacy pre-v3 historical 7d ledger cycles for usage history without writing preset cap_cycles rows or turning preset into prev_cycle', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-08T10:00:00Z' });
    try {
      const { aliceDeviceToken, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-11-20T00:00:00Z',
                              last_seen_at = '2026-12-08T10:05:00Z',
                              logs_flushed_until = '2026-12-08T10:05:00Z'
           WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Seed legacy pre-v3 cycle_history_7d (from 0001_initial.sql deployment, no v3 fields at all)
      const legacyLedger = {
        version: 1,
        rev: 3,
        pools: {
          gemini: [
            {
              start_at: '2026-11-23T07:00:00Z',
              scheduled_end_at: '2026-11-30T07:00:00Z',
              ended_at: '2026-11-30T07:00:00Z',
              end_reason: 'expired',
            },
            {
              start_at: '2026-11-30T07:00:00Z',
              scheduled_end_at: '2026-12-07T07:00:00Z',
              ended_at: '2026-12-07T07:00:00Z',
              end_reason: 'expired',
            },
          ],
          '3p': [],
        },
      };
      h.db.sqlite
        .prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           VALUES ('home-ultra', ?, ?, '2026-12-07T07:00:00Z')`,
        )
        .run(CYCLE_HISTORY_7D_KEY, JSON.stringify(legacyLedger));

      // First cron run after v3 deploy MUST NOT finalize legacy historical cycles into cap_cycles
      const cronStats = await runScheduledCleanup(h.db, Date.parse('2026-12-08T10:05:00Z'));
      expect(cronStats.finalized_cal_cycles).toBe(0);

      const finalizedCount = (
        h.db.sqlite
          .prepare(
            `SELECT COUNT(*) AS cnt FROM cap_cycles WHERE group_id = 'home-ultra' AND finalized_at IS NOT NULL`,
          )
          .get() as { cnt: number }
      ).cnt;
      expect(finalizedCount).toBe(0);

      // Legacy ledger entries remain intact for usage history
      const keptLedger = parsePool7dCycleLedger(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(CYCLE_HISTORY_7D_KEY) as { value_json: string }
        ).value_json,
      );
      expect(keptLedger.pools.gemini).toHaveLength(2);

      // First v3 cycle starts -> prior MUST be 'preset' with rel_sd = 0.50 (NOT 'prev_cycle' 0.20!)
      h.setNowMs(Date.parse('2026-12-08T10:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-08T10:05:00Z', logs_flushed_until = '2026-12-08T10:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-08T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 100.0,
              reset_at: '2026-12-14T07:00:00Z',
              observed_at: '2026-12-08T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calResp = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calResp.pools.gemini.w7d.current.prior_source).toBe('preset');
      expect(calResp.pools.gemini.w7d.current.prior_rel_sd).toBe(PRIOR_PRESET_REL_SD);
    } finally {
      h.close();
    }
  });

  it('Finding 8: D8 relearn guards against a concurrent cycle switch by re-reading and reapplying cleanly to the new cycle', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-01T14:55:00Z' });
    try {
      const { aliceDeviceToken, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset5h1 = '2026-12-01T15:00:00Z';
      const reset5h2 = '2026-12-01T20:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T09:00:00Z',
                              last_seen_at = '2026-12-01T14:55:00Z',
                              logs_flushed_until = '2026-12-01T14:55:00Z'
           WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Cycle 1 active
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T14:55:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 90.0,
              reset_at: reset5h1,
              observed_at: '2026-12-01T14:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Inject a concurrent rollover to Cycle 2 right between relearn's read batch and write batch
      const origBatch = h.db.batch.bind(h.db);
      let injectedRollover = false;
      h.db.batch = async <T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
        const isRelearnWrite = stmts.some((s) =>
          (s as unknown as { sql?: string }).sql?.includes('$.cycle_start_at'),
        );
        if (isRelearnWrite && !injectedRollover) {
          injectedRollover = true;
          const prevBatch = h.db.batch;
          h.db.batch = origBatch;
          try {
            await processAnchorForWindow(
              h.db,
              'home-ultra',
              {
                pool_id: 'gemini',
                window_type: '5h',
                remaining_pct: 100.0,
                reset_at: reset5h2,
                observed_at: '2026-12-01T15:02:00Z',
                source: 't3_cache',
                account_verified: true,
              },
              Date.parse('2026-12-01T15:05:00Z'),
            );
          } finally {
            h.db.batch = prevBatch;
          }
        }
        return origBatch<T>(stmts);
      };

      h.setNowMs(Date.parse('2026-12-01T15:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T15:05:00Z', logs_flushed_until = '2026-12-01T15:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      const relearnRes = await h.req(
        '/v1/admin/windows/gemini/5h/recalibrate?group_id=home-ultra',
        { method: 'POST', bearer: ADMIN_TOKEN },
      );
      h.db.batch = origBatch;

      expect(injectedRollover).toBe(true);
      expect(relearnRes.status).toBe(200);

      // cal3 MUST belong to the new Cycle 2 (2026-12-01T15:00:00Z), NOT overwritten with stale Cycle 1 (10:00:00Z)!
      const calAfter = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '5h')) as { value_json: string }
        ).value_json,
        '5h',
      );
      expect(calAfter.cycle_start_at).toBe('2026-12-01T15:00:00Z');
      expect(calAfter.cycle_end_at).toBe(reset5h2);
      expect(calAfter.manual_reset_at_ms).toBe(Date.parse('2026-12-01T15:05:00Z'));
      expect(calAfter.trust_start_at).toBeNull();
    } finally {
      h.close();
    }
  });

  it('Finding 9 (server): exposes observation_valid=false when U_post=0 and ΔP>=2pp, and true once post-trust usage settles', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset7d = '2026-12-14T00:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-07T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Anchor 1 (100% remaining) -> trust start at 10:02
      h.setNowMs(Date.parse('2026-12-07T10:05:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:05:00Z', logs_flushed_until = '2026-12-07T10:05:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 100.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T10:02:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Anchor 2 drops to 95% (ΔP=5pp >= 2pp) with ZERO reported usage (U_post = 0)
      h.setNowMs(Date.parse('2026-12-07T10:20:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-07T10:20:00Z', logs_flushed_until = '2026-12-07T10:20:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T10:20:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 95.0,
              reset_at: reset7d,
              observed_at: '2026-12-07T10:15:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calZeroUsage = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calZeroUsage.pools.gemini.w7d.current.p_post_pct).toBeCloseTo(5, 1);
      expect(calZeroUsage.pools.gemini.w7d.current.u_post_usd).toBe(0);
      expect(calZeroUsage.pools.gemini.w7d.current.observation_valid).toBe(false);

      // Now report $100 post-trust usage and settle -> observation_valid becomes true
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-07T10:22:00Z',
        events: [
          {
            eventId: makeEventId(8901),
            eventTs: '2026-12-07T10:10:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 100.0,
            quotaUsd: 100.0,
          },
        ],
      });
      await settleWindowCalibration(
        h.db,
        'home-ultra',
        'gemini',
        '7d',
        Date.parse('2026-12-07T10:22:00Z'),
      );
      const calWithUsage = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calWithUsage.pools.gemini.w7d.current.observation_valid).toBe(true);
      expect(calWithUsage.pools.gemini.w7d.current.u_post_usd).toBeCloseTo(100, 1);
    } finally {
      h.close();
    }
  });

  it('Re-review 1: closes expired/rolled cycles immediately even when all devices go offline or are revoked, preserving live settled cap or <= now - 2m fallback without fabricating preset rows', async () => {
    // Sub-case A: All devices go offline after Cycle 1 settled live (10:20 @ 75% rem, $50 spend -> ~$200)
    // and a later un-settled anchor arrived at 14:59:30 (> now - 2m at 15:00:30).
    // Finalizes immediately at 15:00:30 (NO 24h grace!) preserving the live settled cap (~$200).
    const h = createServerTestHarness({ nowIso: '2026-12-01T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset5h = '2026-12-01T15:00:00Z';
      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      h.setNowMs(Date.parse('2026-12-01T10:08:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T10:08:00Z', logs_flushed_until = '2026-12-01T10:08:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T10:15:00Z',
        events: [
          {
            eventId: makeEventId(9101),
            eventTs: '2026-12-01T10:15:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 50.0,
            quotaUsd: 50.0,
          },
        ],
      });

      h.setNowMs(Date.parse('2026-12-01T10:25:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:25:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 75.0,
              reset_at: reset5h,
              observed_at: '2026-12-01T10:20:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Later anchor at 14:59:30 (> now - 2m at 15:00:30) arrives just before all devices go offline
      h.setNowMs(Date.parse('2026-12-01T14:59:45Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:25:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset5h,
              observed_at: '2026-12-01T14:59:30Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Immediately after cycle expiry (15:00:30, zero 24h grace), finalize succeeds preserving live settled cap (~$200)
      const immediateRes = await finalizePendingClosedCyclesForGroup(
        h.db,
        'home-ultra',
        Date.parse('2026-12-01T15:00:30Z'),
      );
      expect(immediateRes.finalizedCount).toBe(1);

      const capRow = h.db.sqlite
        .prepare(
          `SELECT cap_usd, p_post_pct, u_post_usd, finalized_at
           FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .get() as {
        cap_usd: number;
        p_post_pct: number;
        u_post_usd: number;
        finalized_at: string | null;
      };
      expect(capRow.finalized_at).not.toBeNull();
      expect(capRow.p_post_pct).toBeCloseTo(25, 1);
      expect(capRow.cap_usd).toBeGreaterThan(180);
      expect(capRow.cap_usd).toBeLessThan(220);

      const ledgerAfter = parsePool5hCycleLedger(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(CYCLE_HISTORY_5H_KEY) as { value_json: string }
        ).value_json,
      );
      expect(ledgerAfter.pools.gemini[0]?.cal_finalized).toBe(true);
    } finally {
      h.close();
    }

    // Sub-case B: All devices revoked after cycle activity (no learned spend) -> closes immediately
    // on expiry (NO 24h grace) without fabricating a preset finalized cap_cycles row.
    const h2 = createServerTestHarness({ nowIso: '2026-12-01T10:00:00Z' });
    try {
      const { aliceDeviceToken, bobDeviceId } = await seedReadyTwoMemberGroup(
        h2,
        'home-ultra',
        'ultra_5x',
      );
      const reset5h = '2026-12-01T15:00:00Z';
      h2.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      h2.setNowMs(Date.parse('2026-12-01T10:08:00Z'));
      h2.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T10:08:00Z', logs_flushed_until = '2026-12-01T10:08:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h2.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Revoke ALL devices in the group before any post-trust spend settles
      h2.db.sqlite
        .prepare(`UPDATE devices SET status = 'revoked' WHERE group_id = 'home-ultra'`)
        .run();

      // Immediately after expiry (15:01, no 24h wait), cycle closes cleanly without fabricating a preset cap_cycles row
      const revokedRes = await finalizePendingClosedCyclesForGroup(
        h2.db,
        'home-ultra',
        Date.parse('2026-12-01T15:01:00Z'),
      );
      expect(revokedRes.closedCount).toBe(1);
      expect(revokedRes.finalizedCount).toBe(0);

      const fabricatedCount = (
        h2.db.sqlite
          .prepare(
            `SELECT COUNT(*) AS cnt FROM cap_cycles
             WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h' AND finalized_at IS NOT NULL`,
          )
          .get() as { cnt: number }
      ).cnt;
      expect(fabricatedCount).toBe(0);

      const ledgerRevoked = parsePool5hCycleLedger(
        (
          h2.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(CYCLE_HISTORY_5H_KEY) as { value_json: string }
        ).value_json,
      );
      expect(ledgerRevoked.pools.gemini[0]?.cal_finalized).toBe(true);
      expect(ledgerRevoked.pools.gemini[0]?.end_reason).toBe('expired');
      const calCleared = deserializeCalV3State(
        (
          h2.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
            .get(cal3KvKey('gemini', '5h')) as { value_json: string }
        ).value_json,
        '5h',
      );
      expect(calCleared.ring).toHaveLength(0);
      expect(calCleared.cycle_start_at).toBeNull();
    } finally {
      h2.close();
    }
  });

  it('Re-review 2: rollover immediately finalizes all 4 windows before settling new cycles within D1 budget, plus graceful idle-gap fallback in /v1/admin/calibration before cron runs', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-01T10:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceId } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_5x',
      );
      const reset1 = '2026-12-01T15:00:00Z';
      const reset5h2 = '2026-12-01T20:00:00Z';
      const reset7d2 = '2026-12-08T15:00:00Z';

      h.db.sqlite
        .prepare(
          `UPDATE devices SET enrolled_at = '2026-12-01T09:00:00Z' WHERE group_id = 'home-ultra'`,
        )
        .run();

      // Cycle 1 for all 4 (pool, window) pairs: trust start at 10:05 (100% rem)
      h.setNowMs(Date.parse('2026-12-01T10:08:00Z'));
      h.db.sqlite
        .prepare(
          `UPDATE devices SET last_seen_at = '2026-12-01T10:08:00Z', logs_flushed_until = '2026-12-01T10:08:00Z'
           WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .run(bobDeviceId);
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset1,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 100.0,
              reset_at: reset1,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
            {
              pool_id: '3p',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset1,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
            {
              pool_id: '3p',
              window_type: '7d',
              remaining_pct: 100.0,
              reset_at: reset1,
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Usage in Cycle 1: $100 gemini, $60 3p -> 14:50 @ 50% rem
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T12:00:00Z',
        events: [
          {
            eventId: makeEventId(9201),
            eventTs: '2026-12-01T12:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 100.0,
            quotaUsd: 100.0,
          },
          {
            eventId: makeEventId(9202),
            eventTs: '2026-12-01T12:00:00Z',
            model: 'claude-4.5-sonnet',
            poolId: '3p',
            apiUsd: 60.0,
            quotaUsd: 60.0,
          },
        ],
      });

      h.setNowMs(Date.parse('2026-12-01T14:55:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T14:55:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset1,
              observed_at: '2026-12-01T14:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 50.0,
              reset_at: reset1,
              observed_at: '2026-12-01T14:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
            {
              pool_id: '3p',
              window_type: '5h',
              remaining_pct: 50.0,
              reset_at: reset1,
              observed_at: '2026-12-01T14:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
            {
              pool_id: '3p',
              window_type: '7d',
              remaining_pct: 50.0,
              reset_at: reset1,
              observed_at: '2026-12-01T14:50:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Simultaneous 4-window rollover at 15:08 in a SINGLE /v1/anchor call:
      // Must finalize all 4 windows within the (maxCycles: 4, maxD1Calls: 24) budget BEFORE opening/settling Cycle 2!
      h.setNowMs(Date.parse('2026-12-01T15:08:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T15:08:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h2,
              observed_at: '2026-12-01T15:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 100.0,
              reset_at: reset7d2,
              observed_at: '2026-12-01T15:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
            {
              pool_id: '3p',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: reset5h2,
              observed_at: '2026-12-01T15:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
            {
              pool_id: '3p',
              window_type: '7d',
              remaining_pct: 100.0,
              reset_at: reset7d2,
              observed_at: '2026-12-01T15:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const finalizedAll4 = h.db.sqlite
        .prepare(
          `SELECT pool_id, window_type, cap_usd FROM cap_cycles
           WHERE group_id = 'home-ultra' AND finalized_at IS NOT NULL`,
        )
        .all() as Array<{ pool_id: string; window_type: string; cap_usd: number }>;
      expect(finalizedAll4.length).toBe(4);

      const gemini5hCycle1Cap = finalizedAll4.find(
        (r) => r.pool_id === 'gemini' && r.window_type === '5h',
      )!.cap_usd;
      expect(gemini5hCycle1Cap).toBeGreaterThan(185);
      expect(gemini5hCycle1Cap).toBeLessThan(215);

      // Immediately after rollover, Cycle 2 for all 4 windows has prior_source='prev_cycle'
      const calPostRollover = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calPostRollover.pools.gemini.w5h.current.prior_source).toBe('prev_cycle');
      expect(calPostRollover.pools.gemini.w7d.current.prior_source).toBe('prev_cycle');
      expect(calPostRollover.pools['3p'].w5h.current.prior_source).toBe('prev_cycle');
      expect(calPostRollover.pools['3p'].w7d.current.prior_source).toBe('prev_cycle');

      // Cycle 2 on gemini:5h settles at 15:25 ($13 for 10pp => obs $130) directly on top of Cycle 1's finalized prior (~$200)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T15:18:00Z',
        events: [
          {
            eventId: makeEventId(9203),
            eventTs: '2026-12-01T15:18:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 13.0,
            quotaUsd: 13.0,
          },
        ],
      });
      h.setNowMs(Date.parse('2026-12-01T15:25:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T15:25:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 90.0,
              reset_at: reset5h2,
              observed_at: '2026-12-01T15:20:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const cycle2Live = h.db.sqlite
        .prepare(
          `SELECT prior_source, prior_cap_usd, cap_usd
           FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'
             AND finalized_at IS NULL`,
        )
        .get() as { prior_source: string; prior_cap_usd: number; cap_usd: number };
      expect(cycle2Live.prior_source).toBe('prev_cycle');
      expect(cycle2Live.prior_cap_usd).toBeCloseTo(gemini5hCycle1Cap, 1);
      expect(cycle2Live.cap_usd).toBeGreaterThan(160);
      expect(cycle2Live.cap_usd).toBeLessThan(185);

      // Idle-gap graceful fallback: advance past Cycle 2's scheduled_end_at (20:00:00Z) BEFORE cron runs.
      // GET /v1/admin/calibration must still show Cycle 2's live learned cap as prior (no flash back to preset)!
      h.setNowMs(Date.parse('2026-12-01T20:05:00Z'));
      const calIdleGap = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calIdleGap.pools.gemini.w5h.current.cycle_start_at).toBeNull();
      expect(calIdleGap.pools.gemini.w5h.current.prior_source).toBe('prev_cycle');
      expect(calIdleGap.pools.gemini.w5h.current.prior_cap_usd).toBeCloseTo(cycle2Live.cap_usd, 1);

      // Cron runs at 20:05 -> finalizes expired Cycle 2 (5h windows) within D1 budget
      const cronStats = await runScheduledCleanup(h.db, Date.parse('2026-12-01T20:05:00Z'));
      expect(cronStats.d1_calls).toBeLessThanOrEqual(40);
      expect(cronStats.finalized_cal_cycles).toBeGreaterThanOrEqual(2);

      const gemini5hCycles = h.db.sqlite
        .prepare(
          `SELECT finalized_at FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .all() as Array<{ finalized_at: string | null }>;
      expect(gemini5hCycles.length).toBe(2);
      expect(gemini5hCycles.every((r) => r.finalized_at !== null)).toBe(true);
    } finally {
      h.close();
    }
  });

  it('defers fallback cycle finalization without marking cal_finalized when remaining D1 budget cannot fit usage query', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-01T09:00:00Z' });
    try {
      const { aliceDeviceId } = await seedReadyTwoMemberGroup(h, 'home-ultra');
      h.setNowMs(Date.parse('2026-12-01T15:10:00Z'));

      // Seed usage inside the closed cycle's closing edge hour (14:00 -> 14:55): $40 across 20pp drop => ~$200 learned cap
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-01T14:30:00Z',
        events: [
          {
            eventId: makeEventId(9301),
            eventTs: '2026-12-01T14:30:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 40.0,
            quotaUsd: 40.0,
          },
        ],
      });

      // Seed a closed 5h cycle in ledger with valid v3 trust data & mature closing anchor,
      // but NO existing live cap_cycles row (forces fallback usage-query path).
      const ledger5h = {
        version: 1,
        rev: 1,
        pools: {
          gemini: [
            {
              start_at: '2026-12-01T10:00:00Z',
              scheduled_end_at: '2026-12-01T15:00:00Z',
              ended_at: '2026-12-01T15:00:00Z',
              end_reason: 'expired',
              cal_cycle_start_at: '2026-12-01T10:00:00Z',
              trust_start_at: '2026-12-01T10:05:00Z',
              p_trust_pct: 0,
              last_observed_at: '2026-12-01T14:55:00Z',
              last_remaining_pct: 80,
              cal_finalized: false,
            },
          ],
          '3p': [],
        },
      };
      h.db.sqlite
        .prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           VALUES ('home-ultra', 'cycle_history_5h', ?, '2026-12-01T15:00:00Z')
           ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json`,
        )
        .run(JSON.stringify(ledger5h));

      const nowMs = Date.parse('2026-12-01T15:10:00Z');
      // Tight budget (13 calls; reserve 2 for state_version bump -> cycleBudgetLimit = 11):
      // prefetched ledgers (0) + setup (5) + existing row (1) + prev lookup (1) = 7 calls;
      // usage query + writes needs +6 -> 13 > 11 => MUST defer without setting cal_finalized=true!
      const deferredRes = await finalizePendingClosedCyclesForGroup(h.db, 'home-ultra', nowMs, {
        maxCycles: 4,
        maxD1Calls: 13,
        prefetchedLedgers: {
          ledger7dJson: null,
          ledger5hJson: JSON.stringify(ledger5h),
        },
      });
      expect(deferredRes.finalizedCount).toBe(0);
      expect(deferredRes.d1Calls).toBeGreaterThanOrEqual(7);

      const ledgerAfterDefer = JSON.parse(
        (
          h.db.sqlite
            .prepare(
              `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'cycle_history_5h'`,
            )
            .get() as { value_json: string }
        ).value_json,
      ) as { pools: { gemini: Array<{ cal_finalized?: boolean }> } };
      expect(ledgerAfterDefer.pools.gemini[0]!.cal_finalized).toBe(false);

      const cyclesAfterDefer = h.db.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM cap_cycles WHERE group_id = 'home-ultra'`)
        .get() as { cnt: number };
      expect(cyclesAfterDefer.cnt).toBe(0);

      // Next attempt with sufficient budget succeeds and writes the learned finalized cap row!
      const okRes = await finalizePendingClosedCyclesForGroup(h.db, 'home-ultra', nowMs, {
        maxCycles: 4,
        maxD1Calls: 24,
        prefetchedLedgers: {
          ledger7dJson: null,
          ledger5hJson: JSON.stringify(ledger5h),
        },
      });
      expect(okRes.finalizedCount).toBe(1);

      const finalRow = h.db.sqlite
        .prepare(
          `SELECT cap_usd, u_post_usd, p_post_pct, finalized_at
           FROM cap_cycles
           WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .get() as {
        cap_usd: number;
        u_post_usd: number;
        p_post_pct: number;
        finalized_at: string | null;
      };
      expect(finalRow.finalized_at).not.toBeNull();
      expect(finalRow.u_post_usd).toBeCloseTo(40, 1);
      expect(finalRow.p_post_pct).toBeCloseTo(20, 1);
      expect(finalRow.cap_usd).toBeGreaterThan(185);
      expect(finalRow.cap_usd).toBeLessThan(215);
    } finally {
      h.close();
    }
  });
});
