import { AdminCalibrationResponseSchema } from '@agy-fairshare/shared';
import { describe, expect, it } from 'vitest';
import { calKvKey, deserializeCalV4State } from '../src/calEstimator.js';
import {
  detectWindowRollover,
  isSpuriousIdleReset,
  normalizeAnchorObservedAt,
  processAnchorForWindow,
} from '../src/calibration.js';
import { CYCLE_HISTORY_7D_KEY, parsePool7dCycleLedger } from '../src/cycleHistory.js';
import {
  createDefaultGroupConfig,
  DEFAULT_MODEL_RATES,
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
      expect(res.api_usd).toBeCloseTo(24.0, 6);
      expect(res.quota_multiplier).toBe(3.0);
      expect(res.quota_usd).toBeCloseTo(72.0, 6);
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
  });

  it('ignores *byom* case-insensitively and routes Claude to 3p with unknown fallback', () => {
    expect(
      priceUsageEvent(
        'my-BYOM-gpt5',
        { input_tokens: 5000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 500 },
        DEFAULT_MODEL_RATES,
      ).ignored,
    ).toBe(true);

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

  it('validates model_rates and group_config safely', () => {
    const ok = validateModelRates({
      ...DEFAULT_MODEL_RATES,
      models: { 'Gemini-Custom': DEFAULT_MODEL_RATES.fallback_rate },
      aliases: { 'Custom-Alias': 'GEMINI-CUSTOM' },
    });
    expect(ok.ok).toBe(true);
    expect(
      validateModelRates({ ...DEFAULT_MODEL_RATES, aliases: { ghost: 'nonexistent-model' } }).ok,
    ).toBe(false);
    for (const badRe of ['-(a+)+$', '(a|a)*b', '(.*a){10}$', '-(a)\\1$']) {
      expect(
        validateModelRates({ ...DEFAULT_MODEL_RATES, effort_suffix_regex: badRe }).ok,
        badRe,
      ).toBe(false);
    }
    expect(validateGroupConfig(createDefaultGroupConfig('Test', 'ultra_20x')).ok).toBe(true);
  });
});

async function seedReadyTwoMemberGroup(
  h: ReturnType<typeof createServerTestHarness>,
  groupId = 'home-ultra',
  tier = 'ultra_20x',
) {
  const seeded = await h.seedGroupWithMembers(groupId, tier);
  const bobDeviceId = `${groupId}-bob-mac`;
  const enrollRes = await h.req('/v1/enroll', {
    method: 'POST',
    body: JSON.stringify({
      enroll_code: seeded.bobEnrollCode,
      device_id: bobDeviceId,
      os: 'macos',
      agent_version: '0.1.0-beta.2',
    }),
  });
  expect(enrollRes.status).toBe(200);
  const { device_token: bobDeviceToken } = (await enrollRes.json()) as { device_token: string };
  h.db.sqlite
    .prepare(`UPDATE devices SET agent_version = '0.1.0-beta.2' WHERE group_id = ?`)
    .run(groupId);
  return { ...seeded, bobDeviceId, bobDeviceToken };
}

describe('calibration v4 integration: 7D quiet-median milestones, 5H ratio-link, multi-device median & admin controls', () => {
  it('validates basic window helpers (rollover, spurious idle reset, clock skew normalization)', () => {
    expect(detectWindowRollover('2026-12-14T00:00:00Z', '2026-12-14T00:00:30Z')).toBe(false);
    expect(detectWindowRollover('2026-12-14T00:00:00Z', '2026-12-14T00:02:00Z')).toBe(true);
    expect(
      isSpuriousIdleReset('2026-12-14T11:20:20Z', null, Date.parse('2026-12-12T03:20:00Z')),
    ).toBe(true);
    const norm = normalizeAnchorObservedAt(
      '2026-12-12T10:00:10Z',
      Date.parse('2026-12-12T10:00:00Z'),
      5000,
    );
    expect(norm.obsIso).toBe('2026-12-12T10:00:00Z');
  });

  it('calibrates 7D at 15% and 30% milestones after 30m quiet, auto-links 5H, and immediately finalizes on rollover', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T00:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceToken } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_20x',
      );
      const reset1 = '2026-12-14T00:00:00Z';

      // Initial anchor at 0% used
      h.setNowMs(Date.parse('2026-12-07T00:05:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T00:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 100,
              reset_at: reset1,
              observed_at: '2026-12-07T00:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Spend $520 (true cap = $2,600 => 20% used => 80% remaining)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-08T10:00:00Z',
        events: [
          {
            eventId: makeEventId(1001),
            eventTs: '2026-12-08T10:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 520,
            quotaUsd: 520,
          },
        ],
      });

      // Flush both devices past 10:00 and send 2 quiet anchors after 10:30 (with slight 0.4pp replica jitter)
      for (const [ts, bearer, rem] of [
        ['2026-12-08T10:35:00Z', aliceDeviceToken, 80.2],
        ['2026-12-08T10:40:00Z', bobDeviceToken, 79.8],
        ['2026-12-08T10:45:00Z', aliceDeviceToken, 80.0],
      ] as const) {
        h.setNowMs(Date.parse(ts));
        await h.req('/v1/anchor', {
          method: 'POST',
          bearer,
          body: JSON.stringify({
            schema_version: '2.1.0',
            logs_flushed_until: ts,
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '7d',
                remaining_pct: rem,
                reset_at: reset1,
                observed_at: ts,
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        });
      }

      const calRes1 = await h.req('/v1/admin/calibration?group_id=home-ultra', {
        bearer: ADMIN_TOKEN,
      });
      expect(calRes1.status).toBe(200);
      const cal1 = AdminCalibrationResponseSchema.parse(await calRes1.json());
      // Cross-device + quiet median absorbs 0.4pp replica jitter cleanly (~$2,613 vs true $2,600, <0.6% error)
      expect(cal1.pools.gemini.w7d.cap_usd).toBeGreaterThan(2580);
      expect(cal1.pools.gemini.w7d.cap_usd).toBeLessThan(2620);
      expect(cal1.pools.gemini.w7d.cap_source).toBe('auto_median');
      expect(cal1.pools.gemini.w7d.last_calibrated_step).toBe(1);
      expect(cal1.pools.gemini.w7d.next_milestone_pct).toBe(30);
      // 5H automatically linked to 1/4 of 7D
      expect(cal1.pools.gemini.w5h.cap_usd).toBeCloseTo(cal1.pools.gemini.w7d.cap_usd * 0.25, 2);
      expect(cal1.pools.gemini.w5h.linked_to_7d).toBe(true);

      // Roll over to Week 2 -> immediately finalizes Week 1 without 24h grace!
      h.setNowMs(Date.parse('2026-12-14T00:05:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-14T00:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 100,
              reset_at: '2026-12-21T00:00:00Z',
              observed_at: '2026-12-14T00:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      const calRes2 = await h.req('/v1/admin/calibration?group_id=home-ultra', {
        bearer: ADMIN_TOKEN,
      });
      const cal2 = AdminCalibrationResponseSchema.parse(await calRes2.json());
      expect(cal2.pools.gemini.w7d.cycles.length).toBe(1);
      expect(cal2.pools.gemini.w7d.cycles[0]!.cap_usd).toBeCloseTo(
        cal1.pools.gemini.w7d.cap_usd,
        2,
      );
      expect(cal2.pools.gemini.w7d.prior_source).toBe('prev_cycle');
      expect(cal2.pools.gemini.w7d.cap_usd).toBeCloseTo(cal1.pools.gemini.w7d.cap_usd, 2);
    } finally {
      h.close();
    }
  });

  it('guards >15% downward plunge until admin clicks apply-measured, and supports manual lock/unlock on 7D & 5H', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-07T00:00:00Z' });
    try {
      const { aliceDeviceToken, aliceDeviceId, bobDeviceToken } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_20x',
      );
      const reset1 = '2026-12-14T00:00:00Z';

      h.setNowMs(Date.parse('2026-12-07T00:05:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-07T00:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '7d',
              remaining_pct: 100,
              reset_at: reset1,
              observed_at: '2026-12-07T00:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Only $360 reported while 20% used => implied $1,800 (-25% vs $2,400 preset -> blocked!)
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: aliceDeviceId,
        ingestedAt: '2026-12-08T10:00:00Z',
        events: [
          {
            eventId: makeEventId(2001),
            eventTs: '2026-12-08T10:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 360,
            quotaUsd: 360,
          },
        ],
      });

      for (const [ts, bearer] of [
        ['2026-12-08T10:35:00Z', aliceDeviceToken],
        ['2026-12-08T10:42:00Z', bobDeviceToken],
      ] as const) {
        h.setNowMs(Date.parse(ts));
        await h.req('/v1/anchor', {
          method: 'POST',
          bearer,
          body: JSON.stringify({
            schema_version: '2.1.0',
            logs_flushed_until: ts,
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '7d',
                remaining_pct: 80,
                reset_at: reset1,
                observed_at: ts,
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        });
      }

      const calBlocked = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calBlocked.pools.gemini.w7d.cap_usd).toBe(2400);
      expect(calBlocked.pools.gemini.w7d.drop_alert.active).toBe(true);
      expect(calBlocked.pools.gemini.w7d.drop_alert.measured_cap_usd).toBeCloseTo(1800, 0);

      // Admin confirms official cut via one-click apply-measured
      const applyRes = await h.req(
        '/v1/admin/windows/gemini/7d/apply-measured?group_id=home-ultra',
        {
          method: 'POST',
          bearer: ADMIN_TOKEN,
        },
      );
      expect(applyRes.status).toBe(200);
      const calApplied = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calApplied.pools.gemini.w7d.cap_usd).toBeCloseTo(1800, 0);
      expect(calApplied.pools.gemini.w7d.drop_alert.active).toBe(false);
      expect(calApplied.pools.gemini.w5h.cap_usd).toBeCloseTo(450, 0);

      // Admin manually locks 5H independently, then locks 7D -> 5H stays manually pinned
      const lock5h = await h.req('/v1/admin/windows/gemini/5h/cap?group_id=home-ultra', {
        method: 'PUT',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ mode: 'manual', cap_usd: 550 }),
      });
      expect(lock5h.status).toBe(200);

      const lock7d = await h.req('/v1/admin/windows/gemini/7d/cap?group_id=home-ultra', {
        method: 'PUT',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ mode: 'manual', cap_usd: 2500 }),
      });
      expect(lock7d.status).toBe(200);

      const calLocked = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calLocked.pools.gemini.w7d.cap_usd).toBe(2500);
      expect(calLocked.pools.gemini.w7d.manual_locked).toBe(true);
      expect(calLocked.pools.gemini.w5h.cap_usd).toBe(550);
      expect(calLocked.pools.gemini.w5h.manual_locked).toBe(true);

      // Unlock 5H back to auto -> immediately derives $2,500 * 0.25 = $625
      const unlock5h = await h.req('/v1/admin/windows/gemini/5h/cap?group_id=home-ultra', {
        method: 'PUT',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ mode: 'auto' }),
      });
      expect(unlock5h.status).toBe(200);
      const calUnlocked5h = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(calUnlocked5h.pools.gemini.w5h.linked_to_7d).toBe(true);
      expect(calUnlocked5h.pools.gemini.w5h.cap_usd).toBe(625);
    } finally {
      h.close();
    }
  });

  it('prevents 3P multi-device ping-pong and 5H idle 100% sliding reset_at spam (overnight regressions)', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-12T20:00:00Z' });
    try {
      const { aliceDeviceToken, bobDeviceToken } = await seedReadyTwoMemberGroup(
        h,
        'home-ultra',
        'ultra_20x',
      );
      // Enroll 3rd member Carol
      const carolRes = await h.req('/v1/admin/members?group_id=home-ultra', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: 'carol',
          display_name: 'Carol',
          share_weight: 1,
          issue_enroll_code: true,
        }),
      });
      const { enroll_code: carolCode } = (await carolRes.json()) as { enroll_code: string };
      const carolEnroll = await h.req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: carolCode,
          device_id: 'home-ultra-carol-mini',
          os: 'macos',
          agent_version: '0.1.0-beta.2',
        }),
      });
      const { device_token: carolToken } = (await carolEnroll.json()) as { device_token: string };

      const reset3p = '2026-12-14T11:20:20Z';
      // Alice & Bob report 34.99%, Carol reports 40.86% -> median MUST stay 34.99% with spread warning!
      for (const [ts, token, rem] of [
        ['2026-12-12T23:35:00Z', aliceDeviceToken, 34.98888],
        ['2026-12-12T23:40:00Z', bobDeviceToken, 34.98888],
        ['2026-12-12T23:45:00Z', carolToken, 40.856487],
        ['2026-12-12T23:55:00Z', bobDeviceToken, 34.98888],
        ['2026-12-13T00:05:00Z', carolToken, 40.856487],
      ] as const) {
        h.setNowMs(Date.parse(ts));
        await h.req('/v1/anchor', {
          method: 'POST',
          bearer: token,
          body: JSON.stringify({
            schema_version: '2.1.0',
            logs_flushed_until: ts,
            anchors: [
              {
                pool_id: '3p',
                window_type: '7d',
                remaining_pct: rem,
                reset_at: reset3p,
                observed_at: ts,
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        });
      }

      const win3p = h.db.sqlite
        .prepare(
          `SELECT remaining_pct, cap_usd FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = '3p' AND window_type = '7d'`,
        )
        .get() as { remaining_pct: number; cap_usd: number };
      expect(win3p.remaining_pct).toBeCloseTo(34.98888, 4);
      expect(win3p.cap_usd).toBe(100);

      const cal = AdminCalibrationResponseSchema.parse(
        await (
          await h.req('/v1/admin/calibration?group_id=home-ultra', { bearer: ADMIN_TOKEN })
        ).json(),
      );
      expect(cal.pools['3p'].w7d.device_spread_warning).toBe(true);
      expect(cal.pools['3p'].w7d.device_spread_pp).toBeCloseTo(5.87, 1);

      // 5H idle 100% sliding reset_at every 5 minutes -> ZERO rollovers
      let rolloverCount = 0;
      for (let i = 0; i < 6; i++) {
        const obsMs = Date.parse('2026-12-12T21:55:00Z') + i * 5 * 60_000;
        const resetIso = new Date(obsMs + 5 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const obsIso = new Date(obsMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const res = await processAnchorForWindow(
          h.db,
          'home-ultra',
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 100,
            reset_at: resetIso,
            observed_at: obsIso,
            source: 't3_cache',
            account_verified: true,
          },
          obsMs + 5000,
        );
        if (i > 0 && res.rolledOver) rolloverCount += 1;
      }
      expect(rolloverCount).toBe(0);

      // Ensure 7D ledger & cal4 KV cleanly persisted
      const ledger7dRow = h.db.sqlite
        .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
        .get(CYCLE_HISTORY_7D_KEY) as { value_json: string };
      expect(
        parsePool7dCycleLedger(ledger7dRow.value_json).pools['3p'].length,
      ).toBeGreaterThanOrEqual(1);
      const cal3pRow = h.db.sqlite
        .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
        .get(calKvKey('3p', '7d')) as { value_json: string };
      expect(deserializeCalV4State(cal3pRow.value_json).version).toBe(4);
      expect((await getGroupConfig(h.db, 'home-ultra')).plan_tier).toBe('ultra_20x');
    } finally {
      h.close();
    }
  });
});
