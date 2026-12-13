import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processAnchorForWindow, settle7dCalibration } from '../src/calibration.js';
import {
  createDefaultGroupConfig,
  DEFAULT_MODEL_RATES,
  formatUtcCompact,
  MAX_TOKENS_PER_EVENT,
  roundPositiveCapUsd,
  toUtcIso,
} from '../src/defaults.js';
import {
  conserveRoundAllocations,
  dualWindowAllocate,
  waterFillRemaining,
} from '../src/fairness.js';
import { priceUsageEvent } from '../src/pricing.js';
import { bumpStateVersion, getOrComputeBreakdown, getOrComputeGroupState } from '../src/state.js';
import {
  ADMIN_TOKEN,
  createServerTestHarness,
  HOME_PREFIX,
  insertTestSegment,
  makeEventId,
  makeTestUsageEvent,
  type ServerTestHarness,
} from './test-helpers.js';

describe('Windows, Ingest, Calibration & State Cache', () => {
  let h: ServerTestHarness;

  beforeEach(() => {
    h = createServerTestHarness({ nowIso: '2026-12-07T14:30:00Z' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    h.close();
  });

  it('atomic state_version, CAS state/breakdown cache retry on concurrent bump, 2x CAS failure never 404s, and distinct cross-group ETags', async () => {
    await h.seedGroupWithMembers('home-ultra');
    await h.seedGroupWithMembers('friends-pro', 'pro_1x');

    const nowMs = h.getNowMs();

    // Cross-group ETag non-collision for same user_id 'alice'
    const s1 = await h.req('/v1/state?group_id=home-ultra&user_id=alice', { bearer: ADMIN_TOKEN });
    const s2 = await h.req('/v1/state?group_id=friends-pro&user_id=alice', { bearer: ADMIN_TOKEN });
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    const etag1 = s1.headers.get('etag')!;
    const etag2 = s2.headers.get('etag')!;
    expect(etag1).toContain('home-ultra-alice-v');
    expect(etag2).toContain('friends-pro-alice-v');
    expect(etag1).not.toBe(etag2);

    // Concurrent bumpStateVersion never loses updates
    const beforeVer = Number(
      (
        h.db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .get() as { value_json: string }
      ).value_json,
    );
    await Promise.all([
      bumpStateVersion(h.db, 'home-ultra', toUtcIso(nowMs), false),
      bumpStateVersion(h.db, 'home-ultra', toUtcIso(nowMs), false),
      bumpStateVersion(h.db, 'home-ultra', toUtcIso(nowMs), false),
    ]);
    const afterVer = Number(
      (
        h.db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .get() as { value_json: string }
      ).value_json,
    );
    expect(afterVer).toBe(beforeVer + 3);

    // Simulate concurrent state_version bump mid-computation -> CAS discards stale cache and recomputes
    const origPrepare = h.db.prepare.bind(h.db);
    let bumpOnceDuringCas = true;
    h.db.prepare = ((sql: string) => {
      if (bumpOnceDuringCas && sql.includes("'state_cache'") && sql.includes('ON CONFLICT')) {
        bumpOnceDuringCas = false;
        h.db.sqlite
          .prepare(
            `UPDATE config_kv SET value_json = CAST(CAST(value_json AS INTEGER) + 1 AS TEXT) WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .run();
      }
      return origPrepare(sql);
    }) as typeof h.db.prepare;

    const recomputed = await getOrComputeGroupState(h.db, 'home-ultra', nowMs, true);
    h.db.prepare = origPrepare;
    expect(recomputed?.state_version).toBe(afterVer + 1);

    // Two consecutive CAS conflicts in getOrComputeGroupState still return fresh snapshot (never null / 404)
    let bumpCount = 0;
    h.db.prepare = ((sql: string) => {
      if (bumpCount < 2 && sql.includes("'state_cache'") && sql.includes('ON CONFLICT')) {
        bumpCount += 1;
        h.db.sqlite
          .prepare(
            `UPDATE config_kv SET value_json = CAST(CAST(value_json AS INTEGER) + 1 AS TEXT) WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .run();
      }
      return origPrepare(sql);
    }) as typeof h.db.prepare;
    const freshState = await getOrComputeGroupState(h.db, 'home-ultra', nowMs, true);
    h.db.prepare = origPrepare;
    expect(bumpCount).toBe(2);
    expect(freshState).not.toBeNull();
    expect(freshState?.group_id).toBe('home-ultra');

    // Same CAS verification for breakdown_cache:c0
    let bumpOnceBreakdown = true;
    h.db.prepare = ((sql: string) => {
      if (
        bumpOnceBreakdown &&
        sql.includes('INSERT INTO config_kv') &&
        sql.includes('ON CONFLICT')
      ) {
        bumpOnceBreakdown = false;
        h.db.sqlite
          .prepare(
            `UPDATE config_kv SET value_json = CAST(CAST(value_json AS INTEGER) + 1 AS TEXT) WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .run();
      }
      return origPrepare(sql);
    }) as typeof h.db.prepare;
    const bd = await getOrComputeBreakdown(h.db, 'home-ultra', nowMs, true);
    h.db.prepare = origPrepare;
    expect(bumpOnceBreakdown).toBe(false);
    expect(bd?.group_id).toBe('home-ultra');
  });

  it('rejects future/implausible anchor timestamps, preserves backfill watermark, enforces quiet2 flush, CAS anchor ordering, and non-clobbering /reset', async () => {
    const { aliceDeviceToken, aliceDeviceId, bobEnrollCode } =
      await h.seedGroupWithMembers('home-ultra');

    await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnrollCode,
        device_id: 'home-ultra-bob-mac',
        os: 'macos',
        agent_version: '0.2.0',
      }),
    });

    const nowMs = h.getNowMs();

    // Future logs_flushed_until (> now + 5m) -> 400 on ingest
    expect(
      (
        await h.req('/v1/ingest', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.0.0',
            client_sent_at: toUtcIso(nowMs),
            logs_flushed_until: toUtcIso(nowMs + 10 * 60_000),
            agent_version: '0.2.0',
            is_backfill: false,
            events: [makeTestUsageEvent(600, 'gemini-4-neon', 100, toUtcIso(nowMs - 10_000))],
          }),
        })
      ).status,
    ).toBe(400);

    // Future observed_at (> now + 5m) -> 400
    expect(
      (
        await h.req('/v1/anchor', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.0.0',
            logs_flushed_until: toUtcIso(nowMs),
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '5h',
                remaining_pct: 90,
                reset_at: toUtcIso(nowMs + 3 * 3600_000),
                observed_at: toUtcIso(nowMs + 10 * 60_000),
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        })
      ).status,
    ).toBe(400);

    // Implausible 5h reset_at (> observed_at + 6h) -> 400
    expect(
      (
        await h.req('/v1/anchor', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.0.0',
            logs_flushed_until: toUtcIso(nowMs),
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '5h',
                remaining_pct: 90,
                reset_at: toUtcIso(nowMs + 7 * 3600_000),
                observed_at: toUtcIso(nowMs),
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        })
      ).status,
    ).toBe(400);

    // Backfill ingest MUST NOT advance devices.logs_flushed_until
    const beforeFlush = (
      h.db.sqlite
        .prepare(
          `SELECT logs_flushed_until FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .get(aliceDeviceId) as { logs_flushed_until: string }
    ).logs_flushed_until;
    const nextMs = h.advanceNowMs(60_000);
    const bfRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nextMs),
        logs_flushed_until: toUtcIso(nextMs),
        agent_version: '0.2.0',
        is_backfill: true,
        events: [makeTestUsageEvent(601, 'gemini-4-neon', 100, toUtcIso(nextMs - 60_000))],
      }),
    });
    expect(bfRes.status).toBe(200);
    const afterBackfillFlush = (
      h.db.sqlite
        .prepare(
          `SELECT logs_flushed_until FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .get(aliceDeviceId) as { logs_flushed_until: string }
    ).logs_flushed_until;
    expect(afterBackfillFlush).toBe(beforeFlush);

    // 7D quiet-median milestone calibration: requires >= 30m quiet after usage + >= 2 quiet samples
    const resetAt = '2026-12-14T14:00:00Z';
    h.db.sqlite
      .prepare(
        `UPDATE devices SET enrolled_at = '2026-12-07T14:00:00Z', logs_flushed_until = '2026-12-07T15:50:00Z' WHERE group_id = 'home-ultra'`,
      )
      .run();

    await processAnchorForWindow(
      h.db,
      'home-ultra',
      {
        pool_id: 'gemini',
        window_type: '7d',
        remaining_pct: 100,
        reset_at: resetAt,
        observed_at: '2026-12-07T14:05:00Z',
        source: 't3_cache',
        account_verified: true,
      },
      Date.parse('2026-12-07T14:05:05Z'),
    );

    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-07T15:05:00Z',
      events: [
        {
          eventId: makeEventId(602),
          eventTs: '2026-12-07T15:05:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 100,
          apiUsd: 120.0,
          quotaUsd: 120.0,
        },
      ],
    });

    await processAnchorForWindow(
      h.db,
      'home-ultra',
      {
        pool_id: 'gemini',
        window_type: '7d',
        remaining_pct: 80,
        reset_at: resetAt,
        observed_at: '2026-12-07T15:10:00Z',
        source: 't3_cache',
        account_verified: true,
      },
      Date.parse('2026-12-07T15:10:05Z'),
    );
    // Only 5 min after usage -> active_usage, must NOT calibrate yet!
    const waitSettle = await settle7dCalibration(
      h.db,
      'home-ultra',
      'gemini',
      Date.parse('2026-12-07T15:11:30Z'),
    );
    expect(waitSettle.settled).toBe(false);

    // After 30m quiet (15:36 & 15:41), 2 quiet samples settle at 20% used ($120 / 20% = $600)
    await processAnchorForWindow(
      h.db,
      'home-ultra',
      {
        pool_id: 'gemini',
        window_type: '7d',
        remaining_pct: 80,
        reset_at: resetAt,
        observed_at: '2026-12-07T15:36:00Z',
        source: 't3_cache',
        account_verified: true,
      },
      Date.parse('2026-12-07T15:36:05Z'),
    );
    await processAnchorForWindow(
      h.db,
      'home-ultra',
      {
        pool_id: 'gemini',
        window_type: '7d',
        remaining_pct: 80,
        reset_at: resetAt,
        observed_at: '2026-12-07T15:41:00Z',
        source: 't3_cache',
        account_verified: true,
      },
      Date.parse('2026-12-07T15:41:05Z'),
    );
    const confirmSettle = await settle7dCalibration(
      h.db,
      'home-ultra',
      'gemini',
      Date.parse('2026-12-07T15:41:10Z'),
    );
    expect(confirmSettle.settled).toBe(true);
    expect(confirmSettle.capUsd).toBeCloseTo(600, 1);

    // CAS out-of-order anchor cannot overwrite
    const outOfOrder = await processAnchorForWindow(
      h.db,
      'home-ultra',
      {
        pool_id: 'gemini',
        window_type: '7d',
        remaining_pct: 99,
        reset_at: resetAt,
        observed_at: '2026-12-07T15:09:00Z',
        source: 't3_cache',
        account_verified: true,
      },
      Date.parse('2026-12-07T15:42:10Z'),
    );
    expect(outOfOrder.ignoredOutOfOrder).toBe(true);

    // Admin /reset ONLY updates accounting_started_at & updated_at (never clobbers cap_usd/cap_source/remaining_pct)
    h.db.sqlite
      .prepare(
        `UPDATE quota_windows SET cap_usd = 215.5, cap_source = 'auto_median', remaining_pct = 77.0 WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .run();
    const resetRes = await h.req('/v1/admin/windows/gemini/5h/reset?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      window: {
        cap_usd: number;
        cap_source: string;
        remaining_pct: number;
        accounting_started_at: string;
      };
    };
    expect(resetBody.window.cap_usd).toBe(215.5);
    expect(resetBody.window.cap_source).toBe('auto_median');
    expect(resetBody.window.remaining_pct).toBe(77.0);
    expect(resetBody.window.accounting_started_at).toBe(toUtcIso(nextMs));
  });

  it('is immune to prototype-key model names, enforces 50M token cap & rejects overflow, and does not mask FK errors', async () => {
    for (const protoModel of [
      'constructor',
      'toString',
      '__proto__',
      'valueOf',
      'hasOwnProperty',
    ]) {
      const res = priceUsageEvent(
        protoModel,
        { input_tokens: 1000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 100 },
        DEFAULT_MODEL_RATES,
      );
      expect(res.ignored).toBe(false);
      if (!res.ignored) {
        expect(res.is_unpriced).toBe(1);
        expect(res.pool_id).toBe('gemini');
        expect(Number.isFinite(res.api_usd)).toBe(true);
        expect(Number.isFinite(res.quota_usd)).toBe(true);
      }
    }

    expect(MAX_TOKENS_PER_EVENT).toBe(50_000_000);
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();
    const ingRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: false,
        events: [
          {
            schema_version: '2.1.0',
            event_id: makeEventId(801),
            os: 'macos',
            client_app: 't3-code',
            model: 'constructor',
            input_tokens: 1000,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 100,
            event_ts: toUtcIso(nowMs - 10_000),
          },
          makeTestUsageEvent(802, 'gemini-4-neon', 50_000_000, toUtcIso(nowMs - 5_000)),
          makeTestUsageEvent(803, 'gemini-4-neon', 50_000_001, toUtcIso(nowMs - 4_000)),
          {
            schema_version: '2.1.0',
            event_id: makeEventId(804),
            os: 'macos',
            client_app: 't3-code',
            model: 'gemini-4-neon',
            input_tokens: 50_000_001,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 100,
            event_ts: toUtcIso(nowMs - 3_000),
          },
        ],
      }),
    });
    expect(ingRes.status).toBe(200);
    const body = (await ingRes.json()) as {
      accepted_count: number;
      rejected: Array<{ index: number; error_code: string }>;
    };
    expect(body.accepted_count).toBe(2);
    expect(body.rejected).toEqual([
      expect.objectContaining({ index: 2, error_code: 'invalid_schema' }),
      expect.objectContaining({ index: 3, error_code: 'invalid_schema' }),
    ]);

    await expect(
      h.db
        .prepare(
          `INSERT INTO usage_segments (group_id, bucket_hour, batch_id, user_id, device_id, os, min_ts, max_ts, event_count, events_json, ingested_nonce, ingested_at)
           VALUES ('home-ultra', '2026-12-07T14:00:00Z', 'bad-batch', 'nonexistent_user', 'nonexistent_dev', 'macos', ?, ?, 1, '[]', 'n1', ?)
           ON CONFLICT(group_id, bucket_hour, batch_id) DO NOTHING`,
        )
        .bind(toUtcIso(nowMs), toUtcIso(nowMs), toUtcIso(nowMs))
        .run(),
    ).rejects.toThrow(/FOREIGN KEY/i);
  });

  it('expired window transitioning to idle (reset_at: null) preserves accounting_started_at = prev_reset_at and never resurrects old spend', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');

    const anchor1 = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        logs_flushed_until: '2026-12-07T14:00:00Z',
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 60,
            reset_at: '2026-12-07T14:30:00Z',
            observed_at: '2026-12-07T14:00:00Z',
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(anchor1.status).toBe(200);

    await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: '2026-12-07T14:00:00Z',
        logs_flushed_until: '2026-12-07T14:00:00Z',
        agent_version: '0.2.0',
        is_backfill: false,
        events: [makeTestUsageEvent(901, 'gemini-4-carbon', 1_000_000, '2026-12-07T13:00:00Z')],
      }),
    });

    h.setNowMs(Date.parse('2026-12-07T14:35:00Z'));
    const idleAnchor = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        logs_flushed_until: '2026-12-07T14:35:00Z',
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 100,
            reset_at: null,
            observed_at: '2026-12-07T14:35:00Z',
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(idleAnchor.status).toBe(200);

    const winRow = h.db.sqlite
      .prepare(
        `SELECT accounting_started_at, reset_at FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .get() as { accounting_started_at: string | null; reset_at: string | null };
    expect(winRow.reset_at).toBeNull();
    expect(winRow.accounting_started_at).toBe('2026-12-07T14:30:00Z');

    const stateRes = await h.req('/v1/state', { bearer: aliceDeviceToken });
    const state = (await stateRes.json()) as {
      pools: { gemini: { w5h: { idle: boolean; user_quota_usd: number } } };
    };
    expect(state.pools.gemini.w5h.idle).toBe(true);
    expect(state.pools.gemini.w5h.user_quota_usd).toBe(0);
  });

  it('ignores spurious reset_at: null from another device while active 3P window is unexpired, preserving telemetry and prior in-cycle usage', async () => {
    const { aliceDeviceToken, bobEnrollCode } = await h.seedGroupWithMembers('home-ultra');
    const bobEnrollRes = await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnrollCode,
        device_id: 'bob-mac-mini',
        os: 'macos',
        agent_version: '0.1.0',
      }),
    });
    expect(bobEnrollRes.status).toBe(200);
    const { device_token: bobDeviceToken } = (await bobEnrollRes.json()) as {
      device_token: string;
    };

    // Member A reports active 3P 7d & 5h windows plus historical in-cycle Claude spend
    h.setNowMs(Date.parse('2026-12-12T03:10:30Z'));
    const anchor1 = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: '2026-12-12T03:10:00Z',
        anchors: [
          {
            pool_id: '3p',
            window_type: '5h',
            remaining_pct: 86.98,
            reset_at: '2026-12-12T06:22:57Z',
            observed_at: '2026-12-12T03:10:23Z',
            source: 't3_cache',
            account_verified: true,
          },
          {
            pool_id: '3p',
            window_type: '7d',
            remaining_pct: 88.46,
            reset_at: '2026-12-14T11:20:20Z',
            observed_at: '2026-12-12T03:10:23Z',
            source: 't3_cache',
            account_verified: true,
          },
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 40.0,
            reset_at: '2026-12-14T02:07:13Z',
            observed_at: '2026-12-12T03:10:23Z',
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(anchor1.status).toBe(200);

    const ingestRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: '2026-12-12T03:10:30Z',
        logs_flushed_until: '2026-12-12T03:10:30Z',
        agent_version: '0.1.0',
        is_backfill: true,
        backfill_id: 'bf_20261212T031030Z_abcd1234',
        events: [makeTestUsageEvent(951, 'claude-opus-5-5-high', 500_000, '2026-12-07T11:25:00Z')],
      }),
    });
    expect(ingestRes.status).toBe(200);

    const calBefore = h.db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'cal4:3p:7d'`,
      )
      .get() as { value_json: string };

    // Member B later reports a newer Gemini anchor alongside spurious idle (reset_at: null) 3P anchors
    h.setNowMs(Date.parse('2026-12-12T03:20:30Z'));
    const spuriousAnchor = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: bobDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: '2026-12-12T03:20:25Z',
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 39.55,
            reset_at: '2026-12-14T02:07:13Z',
            observed_at: '2026-12-12T03:20:25Z',
            source: 'agy_cli',
            account_verified: true,
          },
          {
            pool_id: '3p',
            window_type: '5h',
            remaining_pct: 100,
            reset_at: null,
            observed_at: '2026-12-12T03:20:25Z',
            source: 'agy_cli',
            account_verified: true,
          },
          {
            pool_id: '3p',
            window_type: '7d',
            remaining_pct: 100,
            reset_at: null,
            observed_at: '2026-12-12T03:20:25Z',
            source: 'agy_cli',
            account_verified: true,
          },
        ],
      }),
    });
    expect(spuriousAnchor.status).toBe(200);
    const spuriousBody = (await spuriousAnchor.json()) as {
      updated_windows: number;
      ignored_out_of_order: number;
    };
    // Only gemini:7d should update; both unexpired 3P windows must be ignored without mutation
    expect(spuriousBody.updated_windows).toBe(1);
    expect(spuriousBody.ignored_out_of_order).toBe(0);

    const win3p7d = h.db.sqlite
      .prepare(
        `SELECT remaining_pct, reset_at, accounting_started_at, observed_at FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = '3p' AND window_type = '7d'`,
      )
      .get() as {
      remaining_pct: number | null;
      reset_at: string | null;
      accounting_started_at: string | null;
      observed_at: string | null;
    };
    expect(win3p7d.remaining_pct).toBeCloseTo(88.46, 2);
    expect(win3p7d.reset_at).toBe('2026-12-14T11:20:20Z');
    expect(win3p7d.accounting_started_at).toBe('2026-12-07T11:20:20Z');
    expect(win3p7d.observed_at).toBe('2026-12-12T03:10:23Z');

    const calAfter = h.db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'cal4:3p:7d'`,
      )
      .get() as { value_json: string };
    const calBeforeObj = JSON.parse(calBefore.value_json) as {
      cycle_start_at: string | null;
      cycle_end_at: string | null;
      median_ring: Array<{ observed_at_ms: number; remaining_pct: number }>;
    };
    const calAfterObj = JSON.parse(calAfter.value_json) as {
      cycle_start_at: string | null;
      cycle_end_at: string | null;
      median_ring: Array<{ observed_at_ms: number; remaining_pct: number }>;
    };
    // Spurious reset_at: null MUST NOT clear cycle bounds or alter median_ring samples
    expect(calAfterObj.cycle_start_at).toBe(calBeforeObj.cycle_start_at);
    expect(calAfterObj.cycle_end_at).toBe(calBeforeObj.cycle_end_at);
    expect(calAfterObj.median_ring).toEqual(calBeforeObj.median_ring);

    const stateRes = await h.req('/v1/state', { bearer: aliceDeviceToken });
    const state = (await stateRes.json()) as {
      pools: {
        '3p': {
          w7d: {
            idle: boolean;
            official_remaining_pct: number | null;
            user_quota_usd: number;
          };
        };
      };
    };
    expect(state.pools['3p'].w7d.idle).toBe(false);
    expect(state.pools['3p'].w7d.official_remaining_pct).toBeCloseTo(88.46, 2);
    expect(state.pools['3p'].w7d.user_quota_usd).toBeGreaterThan(0);
  });

  it('POST /v1/ingest accepts empty events[] for live idle watermark heartbeats and rejects empty backfill batches', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Backfill with empty events[] -> 400
    const emptyBackfillRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(h.getNowMs()),
        logs_flushed_until: toUtcIso(h.getNowMs()),
        agent_version: '0.3.0',
        is_backfill: true,
        events: [],
      }),
    });
    expect(emptyBackfillRes.status).toBe(400);

    // Live heartbeat with events: [] advances logs_flushed_until, last_seen_at, agent_version, clock_skew_ms
    const t1Ms = h.advanceNowMs(120_000);
    const t1Iso = toUtcIso(t1Ms);
    const clientSentIso = toUtcIso(t1Ms + 2_000);
    h.db.queryCount = 0;
    const hbRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: clientSentIso,
        logs_flushed_until: t1Iso,
        agent_version: '0.3.1',
        is_backfill: false,
        events: [],
      }),
    });
    expect(hbRes.status).toBe(200);
    // Fast-path skips getGroupConfig / getModelRates / CAS loops: only auth (1) + heartbeat UPDATE (1)
    expect(h.db.queryCount).toBeLessThanOrEqual(2);
    const hbBody = (await hbRes.json()) as {
      accepted_count: number;
      duplicate_count: number;
      ignored_count: number;
      rejected: unknown[];
      server_time_utc: string;
      clock_skew_ms: number;
    };
    expect(hbBody).toEqual({
      accepted_count: 0,
      duplicate_count: 0,
      ignored_count: 0,
      rejected: [],
      server_time_utc: t1Iso,
      clock_skew_ms: 2000,
    });

    const devAfterHb = h.db.sqlite
      .prepare(
        `SELECT last_seen_at, logs_flushed_until, agent_version, clock_skew_ms
         FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`,
      )
      .get(aliceDeviceId) as {
      last_seen_at: string;
      logs_flushed_until: string;
      agent_version: string;
      clock_skew_ms: number;
    };
    expect(devAfterHb.last_seen_at).toBe(t1Iso);
    expect(devAfterHb.logs_flushed_until).toBe(t1Iso);
    expect(devAfterHb.agent_version).toBe('0.3.1');
    expect(devAfterHb.clock_skew_ms).toBe(2000);

    // Within 60s with unchanged watermark -> canSkipDeviceUpdate skips DB write (only auth = 1 query)
    const t2Ms = h.advanceNowMs(20_000);
    h.db.queryCount = 0;
    const skippedRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(t2Ms),
        logs_flushed_until: t1Iso,
        agent_version: '0.3.1',
        is_backfill: false,
        events: [],
      }),
    });
    expect(skippedRes.status).toBe(200);
    expect(h.db.queryCount).toBe(1);

    // Revoked device returns 401
    h.db.sqlite
      .prepare(
        `UPDATE devices SET status = 'revoked' WHERE group_id = 'home-ultra' AND device_id = ?`,
      )
      .run(aliceDeviceId);
    const revokedRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(t2Ms),
        logs_flushed_until: toUtcIso(t2Ms),
        agent_version: '0.3.1',
        is_backfill: false,
        events: [],
      }),
    });
    expect(revokedRes.status).toBe(401);
  });

  it('conserves sum(remaining) <= physicalRemaining on $20/3 split, never rounds tiny positive cap_usd to 0, and avoids NaN/Infinity on tiny weights', () => {
    const rounded = conserveRoundAllocations(
      { alice: 20 / 3, bob: 20 / 3, carol: 20 / 3 },
      20.0,
      4,
    );
    const total = Number((rounded.alice + rounded.bob + rounded.carol).toFixed(6));
    expect(total).toBeLessThanOrEqual(20.0);
    expect(total).toBeCloseTo(20.0, 4);

    expect(roundPositiveCapUsd(0.00001)).toBeGreaterThan(0);
    expect(roundPositiveCapUsd(0.001)).toBe(0.001);

    const wf = waterFillRemaining({ a: 1, b: 1e-320 }, { a: 5, b: 1 }, { a: 50, b: 50 }, 40);
    expect(Number.isFinite(wf.a)).toBe(true);
    expect(Number.isFinite(wf.b)).toBe(true);

    const alloc = dualWindowAllocate({
      memberMeta: {
        a: { status: 'active', weight: 1 },
        b: { status: 'active', weight: 1e-305 },
      },
      spent7d: { a: 10, b: 1 },
      spent5h: { a: 5, b: 0 },
      cap7d: 100,
      cap5h: 50,
    });
    expect(Number.isFinite(alloc.wRem.a)).toBe(true);
    expect(Number.isFinite(alloc.wRem.b)).toBe(true);
    expect(Number.isFinite(alloc.aRem.a)).toBe(true);
    expect(Number.isFinite(alloc.aRem.b)).toBe(true);
  });

  it('handles 100-event ingest <50 SQL, 101-event 413, /v1/state 404, tz daily[], equal-mode resume, /reset alert cycle, and 18-group global rates', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const postIngest = (events: unknown[], isBackfill = false) =>
      h.req('/v1/ingest', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.0.0',
          client_sent_at: toUtcIso(h.getNowMs()),
          logs_flushed_until: toUtcIso(h.getNowMs()),
          agent_version: '2.1.0',
          is_backfill: isBackfill,
          events,
        }),
      });

    // 1. 100-event dual-pool max batch ingest stays strictly < 50 D1 SQL statements; 101 events -> 413
    h.db.queryCount = 0;
    const nowMs = h.getNowMs();
    const ing100 = await postIngest(
      Array.from({ length: 100 }, (_, i) =>
        makeTestUsageEvent(
          5000 + i,
          i % 2 === 0 ? 'gemini-4-neon' : 'claude-sonnet-5-5',
          50,
          toUtcIso(nowMs - 60_000 + i * 100),
        ),
      ),
    );
    expect(ing100.status).toBe(200);
    expect(h.db.queryCount).toBeLessThan(50);

    const ing101 = await postIngest(
      Array.from({ length: 101 }, (_, i) =>
        makeTestUsageEvent(6000 + i, 'gemini-4-neon', 10, toUtcIso(nowMs - 10_000)),
      ),
    );
    expect(ing101.status).toBe(413);

    // 2. GET /v1/state returns 404 for unknown user_id
    expect(
      (await h.req('/v1/state?group_id=home-ultra&user_id=ghost', { bearer: ADMIN_TOKEN })).status,
    ).toBe(404);

    // 3. Cycle Day 1..7 daily[] + Cache-Control: no-store
    h.setNowMs(Date.parse('2026-12-07T18:05:00Z'));
    await postIngest(
      [makeTestUsageEvent(9901, 'gemini-4-neon', 10_000, '2026-12-07T18:00:00Z')],
      true,
    );
    const bdRes = await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(bdRes.headers.get('cache-control')).toBe('no-store');
    const bd = (await bdRes.json()) as {
      daily: Array<{ day_index: number; pool_id: string; user_id: string }>;
    };
    expect(
      bd.daily.some((d) => d.day_index === 7 && d.pool_id === 'gemini' && d.user_id === 'alice'),
    ).toBe(true);

    // 4. Pause in equal mode (weight=0) then resume restores weight=1.0 (50% share)
    await h.req('/v1/admin/members/bob?group_id=home-ultra', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'paused' }),
    });
    await h.req('/v1/admin/groups/home-ultra/shares', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ mode: 'equal' }),
    });
    const resumed = (await (
      await h.req('/v1/admin/members/bob?group_id=home-ultra', {
        method: 'PATCH',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ status: 'active' }),
      })
    ).json()) as { member: { share_weight: number; effective_share_pct: number } };
    expect(resumed.member).toMatchObject({ share_weight: 1.0, effective_share_pct: 50 });

    // 5. Window /reset resets alert cycle so post-reset spend re-triggers alert
    const cfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    cfg.notifiers.wecom_webhook = {
      enabled: true,
      webhook_url_env: `${HOME_PREFIX}WECOM_WEBHOOK_URL`,
    };
    await h.req('/v1/admin/config?group_id=home-ultra', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ group_config: cfg }),
    });
    h.db.sqlite
      .prepare(
        `UPDATE quota_windows SET reset_at = ?, observed_at = ?, remaining_pct = 50.0 WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .run(toUtcIso(h.getNowMs() + 3 * 3600_000), toUtcIso(h.getNowMs()));
    h.webhooks.length = 0;
    await postIngest([
      makeTestUsageEvent(9910, 'gemini-4-carbon', 1_100_000, toUtcIso(h.getNowMs() - 1000)),
    ]);
    expect(h.webhooks).toHaveLength(1);
    h.advanceNowMs(10_000);
    expect(
      (
        await h.req('/v1/admin/windows/gemini/5h/reset?group_id=home-ultra', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(200);
    h.advanceNowMs(5_000);
    await postIngest([
      makeTestUsageEvent(9911, 'gemini-4-carbon', 1_100_000, toUtcIso(h.getNowMs() - 1000)),
    ]);
    expect(h.webhooks).toHaveLength(2);

    // 6. Global PUT /v1/admin/rates chunks cleanly across 18 groups
    for (let g = 0; g < 17; g++) {
      await h.req('/v1/admin/groups', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          group_id: `scale-grp-${g}`,
          name: `G${g}`,
          plan_tier: 'pro_1x',
          initial_member: { user_id: 'owner', display_name: 'Owner', role: 'admin' },
        }),
      });
    }
    const globalPut = await h.req('/v1/admin/rates', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify(DEFAULT_MODEL_RATES),
    });
    expect(globalPut.status).toBe(200);
    expect(((await globalPut.json()) as { updated_groups: number }).updated_groups).toBe(18);
  });

  it('backfill rollback clears ONLY the affected pool alert baseline', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();

    h.db.sqlite
      .prepare(
        `INSERT OR REPLACE INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'alert:alice:gemini:5h', '{"window_key":"w","last_level":"WARN_80","last_pct":85,"last_notified_at":null,"rev":1}', ?),
                ('home-ultra', 'alert:alice:3p:5h', '{"window_key":"w","last_level":"WARN_80","last_pct":85,"last_notified_at":null,"rev":1}', ?)`,
      )
      .run(toUtcIso(nowMs), toUtcIso(nowMs));

    const bfId = 'bf_20261208T100000Z_poolonly';
    await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: true,
        backfill_id: bfId,
        events: [makeTestUsageEvent(9301, 'gemini-4-neon', 500_000, toUtcIso(nowMs - 20_000))],
      }),
    });

    const rbRes = await h.req(`/v1/backfill/${bfId}`, {
      method: 'DELETE',
      bearer: aliceDeviceToken,
    });
    expect(rbRes.status).toBe(200);
    expect(
      h.db.sqlite
        .prepare(
          `SELECT key FROM config_kv WHERE group_id = 'home-ultra' AND key = 'alert:alice:gemini:5h'`,
        )
        .get(),
    ).toBeUndefined();
    expect(
      h.db.sqlite
        .prepare(
          `SELECT key FROM config_kv WHERE group_id = 'home-ultra' AND key = 'alert:alice:3p:5h'`,
        )
        .get(),
    ).toBeDefined();
  });

  it('formatUtcCompact formats compact UTC timestamps and getOrComputeBreakdown uses zero Intl.DateTimeFormat calls', async () => {
    expect(formatUtcCompact('2026-12-10T08:50:12Z')).toBe('2026-12-10 08:50 UTC');
    expect(formatUtcCompact('not-an-iso')).toBe('not-an-iso');

    const deviceToken = await h.createGroupAndDevice('home-ultra');
    const nowMs = h.getNowMs();
    const events = Array.from({ length: 6 }, (_, i) => ({
      schema_version: '2.1.0',
      event_id: makeEventId(10 + i),
      os: 'macos',
      client_app: 't3-code',
      model: i % 2 === 0 ? 'gemini-4-neon' : 'claude-sonnet-5-5',
      input_tokens: 1000,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 500,
      event_ts: toUtcIso(nowMs - (i + 1) * 20 * 60_000),
    }));
    expect(
      (
        await h.req('/v1/ingest', {
          method: 'POST',
          bearer: deviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            client_sent_at: toUtcIso(nowMs),
            logs_flushed_until: toUtcIso(nowMs),
            agent_version: '2.1.0',
            is_backfill: false,
            events,
          }),
        })
      ).status,
    ).toBe(200);

    const RealDateTimeFormat = Intl.DateTimeFormat;
    let dtfConstructCount = 0;
    const SpyDateTimeFormat = vi.fn(function (
      this: unknown,
      locales?: string | string[],
      options?: Intl.DateTimeFormatOptions,
    ) {
      dtfConstructCount += 1;
      return new RealDateTimeFormat(locales, options);
    }) as unknown as typeof Intl.DateTimeFormat;
    vi.stubGlobal('Intl', { ...Intl, DateTimeFormat: SpyDateTimeFormat });

    const bd = await getOrComputeBreakdown(h.db, 'home-ultra', nowMs, true);
    expect(bd).not.toBeNull();
    expect(bd!.daily.length).toBeGreaterThanOrEqual(1);
    expect(dtfConstructCount).toBe(0);
  });
});
