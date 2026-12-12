import { NotificationEventSchema } from '@agy-fairshare/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runScheduledCleanup } from '../src/app.js';
import { cal3KvKey, deserializeCalV3State } from '../src/calEstimator.js';
import { CRON_CAL_FINALIZE_CURSOR_KEY } from '../src/calibration.js';
import { CYCLE_HISTORY_5H_KEY, parsePool5hCycleLedger } from '../src/cycleHistory.js';
import { createDefaultGroupConfig, groupNotifierEnvPrefix, toUtcIso } from '../src/defaults.js';
import {
  buildAlertDedupeKey,
  evaluateStrictAlertTransition,
  hasEnabledNotifierChannel,
  runInstantUserAlerts,
  runPoolLowAlerts,
} from '../src/notify.js';
import type { NotificationEvent } from '../src/types.js';
import {
  ADMIN_TOKEN,
  createServerTestHarness,
  HOME_PREFIX,
  insertTestSegment,
  makeEventId,
  makeTestUsageEvent,
  type ServerTestHarness,
} from './test-helpers.js';

describe('Cron, Retention Pruning, Cache Invalidation & Alert Delivery', () => {
  let h: ServerTestHarness;

  beforeEach(() => {
    h = createServerTestHarness({ nowIso: '2026-12-07T14:30:00Z' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    h.close();
  });

  it('Cron stays strictly <= 40 D1 calls, cleans sessions & enroll codes first, and prunes archived groups', async () => {
    await h.seedGroupWithMembers('home-ultra');
    await h.seedGroupWithMembers('old-archived', 'pro_1x');

    const archCfg = createDefaultGroupConfig('Archived', 'pro_1x', 'old-archived');
    archCfg.retention_days = 7;
    await h.req('/v1/admin/config?group_id=old-archived', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ group_config: archCfg }),
    });
    h.db.sqlite
      .prepare(`UPDATE groups SET status = 'archived' WHERE group_id = 'old-archived'`)
      .run();

    h.db.sqlite
      .prepare(
        `INSERT INTO web_sessions (session_hash, person_id, group_id, user_id, auth_method, credential_hash, expires_at)
         VALUES ('exp_sess', 'operator', 'home-ultra', 'alice', 'member_link', 'h', '2026-12-01T00:00:00Z')`,
      )
      .run();
    h.db.sqlite
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'enroll:deadbeef', '{"user_id":"alice","expires_at":"2026-12-01T00:00:00Z"}', '2026-12-01T00:00:00Z')`,
      )
      .run();

    insertTestSegment(h.db, {
      groupId: 'old-archived',
      userId: 'alice',
      deviceId: 'old-archived-alice-mac',
      ingestedAt: '2026-11-27T00:00:00Z',
      events: [
        {
          eventId: makeEventId(99000),
          eventTs: '2026-11-27T00:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 100,
          outputTokens: 100,
          apiUsd: 0.01,
          quotaUsd: 0.01,
        },
      ],
    });
    h.db.sqlite.exec('BEGIN');
    for (let s = 0; s < 25; s++) {
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: 'home-ultra-alice-mac',
        batchId: `home-ultra-alice-mac:batch_${s}`,
        ingestedAt: '2026-10-01T00:00:00Z',
        events: Array.from({ length: 100 }, (_, i) => ({
          eventId: makeEventId(10_000 + s * 100 + i),
          eventTs: '2026-10-01T00:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini' as const,
          inputTokens: 100,
          outputTokens: 100,
          apiUsd: 0.01,
          quotaUsd: 0.01,
        })),
      });
    }
    h.db.sqlite.exec('COMMIT');

    h.db.queryCount = 0;
    const stats = await runScheduledCleanup(h.db, h.getNowMs());
    expect(h.db.queryCount).toBeLessThanOrEqual(40);
    expect(stats.d1_calls).toBeLessThanOrEqual(40);
    expect(stats.pruned_sessions).toBe(1);
    expect(stats.pruned_enroll_codes).toBe(1);
    expect(stats.pruned_events).toBe(2501);

    const archivedRemaining = h.db.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM usage_segments WHERE group_id = 'old-archived'`)
      .get() as { cnt: number };
    expect(archivedRemaining.cnt).toBe(0);
    const archivedRollups = h.db.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM usage_rollups WHERE group_id = 'old-archived'`)
      .get() as { cnt: number };
    expect(archivedRollups.cnt).toBe(0);
  });

  it('Cron json_valid() guard survives corrupted enroll:* row and step-5 anti-starvation prunes short retention groups', async () => {
    await h.seedGroupWithMembers('home-ultra');
    await h.seedGroupWithMembers('short-ret', 'pro_1x');

    const shortCfg = createDefaultGroupConfig('Short', 'pro_1x', 'short-ret');
    shortCfg.retention_days = 7;
    await h.req('/v1/admin/config?group_id=short-ret', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ group_config: shortCfg }),
    });

    h.db.sqlite
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'enroll:corrupted_row', '{not-valid-json', '2026-12-01T00:00:00Z'),
                ('home-ultra', 'enroll:valid_expired', '{"user_id":"alice","expires_at":"2026-12-01T00:00:00Z"}', '2026-12-01T00:00:00Z')`,
      )
      .run();

    h.db.sqlite.exec('BEGIN');
    for (let s = 0; s < 8000; s++) {
      insertTestSegment(h.db, {
        groupId: 'home-ultra',
        userId: 'alice',
        deviceId: 'home-ultra-alice-mac',
        batchId: `home-ultra-alice-mac:huge_${s}`,
        ingestedAt: '2026-10-01T00:00:00Z',
        events: [
          {
            eventId: makeEventId(50_000 + s),
            eventTs: '2026-10-01T00:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            inputTokens: 10,
            outputTokens: 10,
            apiUsd: 0.01,
            quotaUsd: 0.01,
          },
        ],
      });
    }
    insertTestSegment(h.db, {
      groupId: 'short-ret',
      userId: 'alice',
      deviceId: 'short-ret-alice-mac',
      ingestedAt: '2026-11-27T00:00:00Z',
      events: Array.from({ length: 10 }, (_, i) => ({
        eventId: makeEventId(90_000 + i),
        eventTs: '2026-11-27T00:00:00Z',
        model: 'gemini-4-neon',
        poolId: 'gemini' as const,
        inputTokens: 10,
        outputTokens: 10,
        apiUsd: 0.01,
        quotaUsd: 0.01,
      })),
    });
    h.db.sqlite.exec('COMMIT');

    h.db.queryCount = 0;
    const cronStats = await runScheduledCleanup(h.db, h.getNowMs());
    expect(cronStats.d1_calls).toBeLessThanOrEqual(40);
    expect(h.db.queryCount).toBeLessThanOrEqual(40);
    expect(cronStats.pruned_enroll_codes).toBe(1);

    const shortRem = h.db.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM usage_segments WHERE group_id = 'short-ret'`)
      .get() as { cnt: number };
    expect(shortRem.cnt).toBe(0);
    const shortRollRem = h.db.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM usage_rollups WHERE group_id = 'short-ret'`)
      .get() as { cnt: number };
    expect(shortRollRem.cnt).toBe(0);
  });

  it('Cron reserves finalization budget and rotates cursor so 10 active groups with cleanup backlog all finalize within bounded runs', async () => {
    const groupIds = Array.from({ length: 10 }, (_, i) => `grp-${String(i + 1).padStart(2, '0')}`);
    const t0 = Date.parse('2026-12-01T10:00:00Z');
    h.setNowMs(t0);

    for (let idx = 0; idx < groupIds.length; idx++) {
      const gid = groupIds[idx]!;
      const token = await h.createGroupAndDevice(gid, 'ultra_5x');

      // Seed expired segments (>30d old) so cleanup has real work on every group
      insertTestSegment(h.db, {
        groupId: gid,
        userId: 'alice',
        deviceId: `${gid}-dev`,
        batchId: `${gid}-dev:old`,
        ingestedAt: '2026-10-01T00:00:00Z',
        events: [
          {
            eventId: makeEventId(70_000 + idx),
            eventTs: '2026-10-01T00:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 1.0,
            quotaUsd: 1.0,
          },
        ],
      });

      // Establish initial v2 baseline at 10:05 (100% remaining), then $80 spend at 12:00 -> 60% at 12:55 (true cap $200)
      h.setNowMs(Date.parse('2026-12-01T10:05:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: token,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T10:05:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: '2026-12-01T15:00:00Z',
              observed_at: '2026-12-01T10:05:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Seed closed 5h cycle [10:00, 15:00] with $80 spend at P=40pp -> true cap $200
      insertTestSegment(h.db, {
        groupId: gid,
        userId: 'alice',
        deviceId: `${gid}-dev`,
        batchId: `${gid}-dev:c1`,
        ingestedAt: '2026-12-01T12:00:00Z',
        events: [
          {
            eventId: makeEventId(80_000 + idx),
            eventTs: '2026-12-01T12:00:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 80.0,
            quotaUsd: 80.0,
          },
        ],
      });

      h.setNowMs(Date.parse('2026-12-01T13:00:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: token,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T13:00:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 60.0,
              reset_at: '2026-12-01T15:00:00Z',
              observed_at: '2026-12-01T12:55:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });

      // Roll over at 15:10 while device logs are still behind 15:00 (14:55) so Cycle 1 stays pending
      h.setNowMs(Date.parse('2026-12-01T15:10:00Z'));
      await h.req('/v1/anchor', {
        method: 'POST',
        bearer: token,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: '2026-12-01T14:55:00Z',
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: 100.0,
              reset_at: '2026-12-01T20:10:00Z',
              observed_at: '2026-12-01T15:10:00Z',
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });
      // Advance device flush watermark past cycle end (15:00 + 2m) so cron can finalize each group
      h.db.sqlite
        .prepare(
          `UPDATE devices SET logs_flushed_until = '2026-12-01T15:05:00Z'
           WHERE group_id = ?`,
        )
        .run(gid);
      h.setNowMs(t0);
    }

    // Run cron after 24h grace: every run must stay <= 40 D1 calls, never starve finalization,
    // persist the rotating cursor, and finalize all 10 groups within <= 10 runs.
    const cronMs = Date.parse('2026-12-02T16:00:00Z');
    let totalFinalized = 0;
    let totalPruned = 0;
    let sawCursor = false;

    for (let run = 0; run < 10; run++) {
      h.db.queryCount = 0;
      const stats = await runScheduledCleanup(h.db, cronMs + run * 60_000);
      expect(h.db.queryCount).toBeLessThanOrEqual(40);
      expect(stats.d1_calls).toBeLessThanOrEqual(40);
      totalFinalized += stats.finalized_cal_cycles;
      totalPruned += stats.pruned_events;
      if (run === 0) {
        expect(stats.finalized_cal_cycles).toBeGreaterThanOrEqual(1);
        const cursorRow = h.db.sqlite
          .prepare(`SELECT value_json FROM global_kv WHERE key = ?`)
          .get(CRON_CAL_FINALIZE_CURSOR_KEY) as { value_json: string } | undefined;
        expect(cursorRow).toBeDefined();
        sawCursor = true;
      }
    }

    expect(sawCursor).toBe(true);
    expect(totalFinalized).toBe(10);
    expect(totalPruned).toBe(10);

    for (const gid of groupIds) {
      const ledger = parsePool5hCycleLedger(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = ? AND key = ?`)
            .get(gid, CYCLE_HISTORY_5H_KEY) as { value_json: string }
        ).value_json,
      );
      expect(ledger.pools.gemini[0]?.cal_finalized).toBe(true);
      const cal = deserializeCalV3State(
        (
          h.db.sqlite
            .prepare(`SELECT value_json FROM config_kv WHERE group_id = ? AND key = ?`)
            .get(gid, cal3KvKey('gemini', '5h')) as { value_json: string }
        ).value_json,
        '5h',
      );
      expect(cal.prev_final_cap_usd).toBeCloseTo(200, 0);
      const finalizedRow = h.db.sqlite
        .prepare(
          `SELECT cap_usd, finalized_at FROM cap_cycles
           WHERE group_id = ? AND pool_id = 'gemini' AND window_type = '5h' AND finalized_at IS NOT NULL`,
        )
        .get(gid) as { cap_usd: number; finalized_at: string } | undefined;
      expect(finalizedRow).toBeDefined();
      expect(finalizedRow!.cap_usd).toBeCloseTo(200, 0);
    }
  });

  it('Cron enforces PK-prefix retention on cap_points (7d 8 cycles, 5h 48h), cap_cycles (7d 400d, 5h 14d), and cleans legacy cal:*/cal2:* keys', async () => {
    await h.seedGroupWithMembers('home-ultra');
    const nowIso = '2026-12-07T14:30:00Z';
    h.setNowMs(Date.parse(nowIso));

    // Seed old and recent cap_cycles + cap_points rows for both 7d and 5h
    const insertCycle = h.db.sqlite.prepare(
      `INSERT INTO cap_cycles (
         group_id, pool_id, window_type, cycle_start_at, cycle_end_at, trust_start_at, p_trust_pct,
         prior_cap_usd, prior_rel_sd, prior_source, cap_usd, rel_sd, u_post_usd, p_post_pct,
         pre_trust_gap_pct, deviation_pct, finalized_at, updated_at
       ) VALUES ('home-ultra', 'gemini', ?, ?, ?, NULL, NULL, 1000, 0.5, 'preset', 1000, 0.1, 100, 10, 0, 0, ?, ?)`,
    );
    // 7d cycles: >400d old (pruned) vs 300d old (kept)
    insertCycle.run(
      '7d',
      '2025-10-01T00:00:00Z',
      '2025-10-08T00:00:00Z',
      '2025-10-09T00:00:00Z',
      nowIso,
    );
    insertCycle.run(
      '7d',
      '2026-02-15T00:00:00Z',
      '2026-02-22T00:00:00Z',
      '2026-02-23T00:00:00Z',
      nowIso,
    );
    // 5h cycles: >14d old (pruned) vs 5d old (kept)
    insertCycle.run(
      '5h',
      '2026-11-20T00:00:00Z',
      '2026-11-20T05:00:00Z',
      '2026-11-21T05:00:00Z',
      nowIso,
    );
    insertCycle.run(
      '5h',
      '2026-12-02T10:00:00Z',
      '2026-12-02T15:00:00Z',
      '2026-12-03T15:00:00Z',
      nowIso,
    );

    const insertPoint = h.db.sqlite.prepare(
      `INSERT INTO cap_points (
         group_id, pool_id, window_type, cycle_start_at, point_at,
         cap_usd, rel_sd, p_used_pct, p_post_pct, u_post_usd,
         syncing_pct, pre_trust_gap_pct, alert, not_joined_count
       ) VALUES ('home-ultra', 'gemini', ?, ?, ?, 1000, 0.1, 10, 10, 100, 0, 0, 0, 0)`,
    );
    // 7d points: >8 cycles (60d old -> pruned) vs 4 cycles (28d old -> kept)
    insertPoint.run('7d', '2026-10-01T00:00:00Z', '2026-10-01T01:00:00Z');
    insertPoint.run('7d', '2026-11-10T00:00:00Z', '2026-11-10T01:00:00Z');
    // 5h points: >48h old (pruned) vs 12h old (kept)
    insertPoint.run('5h', '2026-12-05T00:00:00Z', '2026-12-05T00:10:00Z');
    insertPoint.run('5h', '2026-12-07T02:00:00Z', '2026-12-07T02:10:00Z');

    // Seed legacy cal:* and cal2:* keys alongside active cal3:* key
    h.db.sqlite
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'cal:gemini:5h', '{"legacy":1}', ?),
                ('home-ultra', 'cal2:gemini:5h', '{"version":2}', ?),
                ('home-ultra', 'cal2:gemini:rho', '{"n":3}', ?),
                ('home-ultra', 'cal2:roster_changed_at', '{"updated_at":"2026-12-01T00:00:00Z"}', ?),
                ('home-ultra', 'cal3:gemini:5h', '{"version":3,"rev":1}', ?)`,
      )
      .run(nowIso, nowIso, nowIso, nowIso, nowIso);

    h.db.queryCount = 0;
    const stats = await runScheduledCleanup(h.db, h.getNowMs());
    expect(stats.d1_calls).toBeLessThanOrEqual(40);
    expect(h.db.queryCount).toBeLessThanOrEqual(40);
    expect(stats.pruned_legacy_cal_keys).toBe(4);
    expect(stats.pruned_cap_points).toBe(2);
    expect(stats.pruned_cap_cycles).toBe(2);

    // Active cal3:* preserved; legacy cal:* and cal2:* removed
    expect(h.hasKv('home-ultra', 'cal3:gemini:5h')).toBe(true);
    expect(h.hasKv('home-ultra', 'cal2:gemini:5h')).toBe(false);
    expect(h.hasKv('home-ultra', 'cal2:gemini:rho')).toBe(false);
    expect(h.hasKv('home-ultra', 'cal:gemini:5h')).toBe(false);

    // Recent rows survived
    const remCycles = h.db.sqlite
      .prepare(
        `SELECT window_type, cycle_start_at FROM cap_cycles WHERE group_id = 'home-ultra' ORDER BY window_type, cycle_start_at`,
      )
      .all() as Array<{ window_type: string; cycle_start_at: string }>;
    expect(remCycles).toEqual([
      { window_type: '5h', cycle_start_at: '2026-12-02T10:00:00Z' },
      { window_type: '7d', cycle_start_at: '2026-02-15T00:00:00Z' },
    ]);
    const remPoints = h.db.sqlite
      .prepare(
        `SELECT window_type, cycle_start_at FROM cap_points WHERE group_id = 'home-ultra' ORDER BY window_type, cycle_start_at`,
      )
      .all() as Array<{ window_type: string; cycle_start_at: string }>;
    expect(remPoints).toEqual([
      { window_type: '5h', cycle_start_at: '2026-12-07T02:00:00Z' },
      { window_type: '7d', cycle_start_at: '2026-11-10T00:00:00Z' },
    ]);
  });

  it('hard-deleting a member cleans up alert:<uid>:* in config_kv', async () => {
    await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();

    await h.req('/v1/admin/members?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ user_id: 'carol', display_name: 'Carol', share_weight: 0.2 }),
    });
    h.db.sqlite
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'alert:carol:gemini:5h', '{"window_key":"w","last_level":"WARN_80","last_pct":81,"last_notified_at":null,"rev":1}', ?)`,
      )
      .run(toUtcIso(nowMs));

    const delCarol = await h.req('/v1/admin/members/carol?group_id=home-ultra', {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    expect(delCarol.status).toBe(200);
    expect(((await delCarol.json()) as { deleted: boolean }).deleted).toBe(true);
    expect(
      h.db.sqlite
        .prepare(
          `SELECT key FROM config_kv WHERE group_id = 'home-ultra' AND key >= 'alert:carol:' AND key < 'alert:carol;'`,
        )
        .get(),
    ).toBeUndefined();
  });

  it('5h anchor invalidates state_cache while 7d anchor deletes breakdown_cache:c0', async () => {
    const deviceToken = await h.createGroupAndDevice('home-ultra');

    expect((await h.req('/v1/state?group_id=home-ultra', { bearer: ADMIN_TOKEN })).status).toBe(
      200,
    );
    const bdWarm = await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(bdWarm.status).toBe(200);
    const bdWarmJson = (await bdWarm.json()) as { computed_at: string };

    expect(h.hasKv('home-ultra', 'state_cache')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);

    let nowMs = h.advanceNowMs(10_000);
    const a5h = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: deviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 70,
            reset_at: toUtcIso(nowMs + 3 * 3600_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(a5h.status).toBe(200);
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);

    // 5h anchor bumped state_version, so cycle=0 breakdown recomputes on next read (checkVersionOnCache=true)
    const bdAfter5h = (await (
      await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN })
    ).json()) as { computed_at: string };
    expect(bdAfter5h.computed_at).not.toBe(bdWarmJson.computed_at);

    await h.req('/v1/state?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    nowMs = h.advanceNowMs(10_000);
    await h.req('/v1/anchor', {
      method: 'POST',
      bearer: deviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 80,
            reset_at: toUtcIso(nowMs + 5 * 86400_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(false);

    await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);
    nowMs = h.advanceNowMs(10_000);
    const mixed = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: deviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 65,
            reset_at: toUtcIso(nowMs + 3 * 3600_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 85,
            reset_at: toUtcIso(nowMs + 5 * 86400_000),
            observed_at: toUtcIso(nowMs - 60_000),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(mixed.status).toBe(200);
    const mixedJson = (await mixed.json()) as {
      updated_windows: number;
      ignored_out_of_order: number;
    };
    expect(mixedJson.updated_windows).toBe(1);
    expect(mixedJson.ignored_out_of_order).toBe(1);
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);
  });

  it('silently strips legacy group_timezone and emits canonical notification payload & human webhooks in UTC (zero-timezone model)', async () => {
    await h.seedGroupWithMembers('home-ultra');

    // Legacy client sending group_timezone on create or config update is silently stripped (no 400!)
    const legacyCreate = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'legacy-tz',
        name: 'Legacy TZ',
        group_timezone: 'Asia/Shanghai',
        initial_member: { user_id: 'owner', display_name: 'Owner', role: 'admin' },
      }),
    });
    expect(legacyCreate.status).toBe(201);
    const legacyCreatedBody = (await legacyCreate.json()) as {
      group: { group_id: string; group_timezone?: string };
    };
    expect(legacyCreatedBody.group.group_timezone).toBeUndefined();

    // Seed legacy D1 config_kv row containing group_timezone and verify GET /v1/admin/overview strips it
    const rawLegacyCfg = {
      ...createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra'),
      group_timezone: 'Asia/Shanghai',
      notifiers: {
        generic_webhook: {
          enabled: true,
          url_env: `${HOME_PREFIX}GENERIC_WEBHOOK_URL`,
        },
        wecom_webhook: {
          enabled: true,
          webhook_url_env: `${HOME_PREFIX}WECOM_WEBHOOK_URL`,
        },
      },
    };
    await h.db
      .prepare(
        `UPDATE config_kv SET value_json = ? WHERE group_id = 'home-ultra' AND key = 'group_config'`,
      )
      .bind(JSON.stringify(rawLegacyCfg))
      .run();

    const overviewRes = await h.req('/v1/admin/overview?group_id=home-ultra', {
      bearer: ADMIN_TOKEN,
    });
    expect(overviewRes.status).toBe(200);
    const overviewBody = (await overviewRes.json()) as {
      group_config: Record<string, unknown>;
    };
    expect(overviewBody.group_config.group_timezone).toBeUndefined();

    // PUT /v1/admin/config with legacy group_timezone also succeeds and strips it
    expect(
      (
        await h.req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: rawLegacyCfg }),
        })
      ).status,
    ).toBe(200);

    const testRes = await h.req('/v1/admin/notify-test?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(testRes.status).toBe(200);
    expect(h.webhooks).toHaveLength(2);

    const genericHook = h.webhooks.find((w) => w.url.includes('generic'))!;
    const payload = genericHook.body as NotificationEvent;
    const parsed = NotificationEventSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    expect(Object.keys(payload).sort()).toEqual(Object.keys(NotificationEventSchema.shape).sort());
    expect(payload.created_at).toBe('2026-12-07T14:30:00Z');
    expect(payload.summary_markdown).toContain('- Time (UTC): 2026-12-07T14:30:00Z');
    expect(payload.summary_markdown).not.toContain('Local Time');
    expect(payload.summary_markdown).not.toContain('Asia/Shanghai');

    const wecomHook = h.webhooks.find((w) => w.url.includes('wecom'))!;
    const wecomContent = (wecomHook.body as { markdown: { content: string } }).markdown.content;
    expect(wecomContent).toContain('时间（UTC）：2026-12-07 14:30 UTC');
    expect(wecomContent).not.toContain('Asia/Shanghai');
  });

  it('stable anchorless cycle_id prevents duplicate WARN_80 spam; backfill sets last_notified_at; OVER_REPEAT requires new spend; CAS prevents double-send', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const cfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    cfg.notifiers.wecom_webhook = {
      enabled: true,
      webhook_url_env: `${HOME_PREFIX}WECOM_WEBHOOK_URL`,
    };
    expect(
      (
        await h.req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: cfg }),
        })
      ).status,
    ).toBe(200);

    let nowMs = h.getNowMs();
    await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        events: [makeTestUsageEvent(701, 'gemini-4-carbon', 1_000_000, toUtcIso(nowMs - 30_000))],
      }),
    });
    expect(h.webhooks).toHaveLength(1);

    nowMs = h.advanceNowMs(60_000);
    await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        events: [makeTestUsageEvent(702, 'gemini-4-neon', 66_667, toUtcIso(nowMs - 5_000))],
      }),
    });
    expect(h.webhooks).toHaveLength(1);

    const kvRow = h.db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'alert:alice:gemini:5h'`,
      )
      .get() as { value_json: string } | undefined;
    expect(kvRow).toBeDefined();

    const fairness = cfg.fairness;
    const bfTrans = evaluateStrictAlertTransition({
      progressPct: 105,
      status: 'OVER_100',
      tailBorrowOpen: false,
      windowKey: 'win-1',
      prevState: undefined,
      fairness,
      nowMs,
      isBackfill: true,
      acceptedDeltaQuotaUsd: 0,
    });
    expect(bfTrans.shouldNotify).toBe(false);
    expect(bfTrans.nextState.last_pct).toBe(105);
    expect(bfTrans.nextState.last_notified_at).toBe(toUtcIso(nowMs));

    const noSpendRepeat = evaluateStrictAlertTransition({
      progressPct: 105,
      status: 'OVER_100',
      tailBorrowOpen: false,
      windowKey: 'win-1',
      prevState: bfTrans.nextState,
      fairness,
      nowMs: nowMs + 20 * 60_000,
      isBackfill: false,
      acceptedDeltaQuotaUsd: 0,
    });
    expect(noSpendRepeat.shouldNotify).toBe(false);

    h.webhooks.length = 0;
    h.db.sqlite
      .prepare(`DELETE FROM config_kv WHERE group_id = 'home-ultra' AND key LIKE 'alert:%'`)
      .run();
    const mockFetch: typeof fetch = async (input, init) => {
      h.webhooks.push({
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response('ok', { status: 200 });
    };
    const [a1, a2] = await Promise.all([
      runInstantUserAlerts(
        h.db,
        h.env,
        'home-ultra',
        'alice',
        ['gemini'],
        cfg,
        nowMs,
        false,
        mockFetch,
      ),
      runInstantUserAlerts(
        h.db,
        h.env,
        'home-ultra',
        'alice',
        ['gemini'],
        cfg,
        nowMs,
        false,
        mockFetch,
      ),
    ]);
    expect(a1.length + a2.length).toBe(1);
    expect(h.webhooks).toHaveLength(1);
  });

  it('all-channel failure rolls back alert baseline and emits stable dedupe_key without :r<rev>', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();

    const alertCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    alertCfg.notifiers = {
      generic_webhook: { enabled: true, url_env: `${HOME_PREFIX}GENERIC_WEBHOOK_URL` },
    };
    expect(
      (
        await h.req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: alertCfg }),
        })
      ).status,
    ).toBe(200);

    await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(9201, 'gemini-4-carbon', 1_000_000, toUtcIso(nowMs - 10_000))],
      }),
    });

    h.db.sqlite
      .prepare(`DELETE FROM config_kv WHERE group_id = 'home-ultra' AND key LIKE 'alert:%'`)
      .run();
    const failTriggered = await runInstantUserAlerts(
      h.db,
      h.env,
      'home-ultra',
      'alice',
      ['gemini'],
      alertCfg,
      nowMs,
      false,
      async () => new Response('Bad Gateway', { status: 502 }),
    );
    expect(failTriggered).toHaveLength(0);
    const rolledBackRow = h.db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'alert:alice:gemini:5h'`,
      )
      .get();
    expect(rolledBackRow).toBeUndefined();

    const deliveredPayloads: NotificationEvent[] = [];
    const retryTriggered = await runInstantUserAlerts(
      h.db,
      h.env,
      'home-ultra',
      'alice',
      ['gemini'],
      alertCfg,
      nowMs,
      false,
      async (_input, init) => {
        deliveredPayloads.push(JSON.parse(String(init?.body)) as NotificationEvent);
        return new Response('ok', { status: 200 });
      },
    );
    expect(retryTriggered).toHaveLength(1);
    expect(deliveredPayloads).toHaveLength(1);
    expect(deliveredPayloads[0].dedupe_key).not.toMatch(/:r\d+$/);
    expect(deliveredPayloads[0].dedupe_key).toContain(':WARN_80');
    expect(
      buildAlertDedupeKey('home-ultra', 'alice', 'gemini', '5h', 'win1', 'OVER_REPEAT', 2),
    ).toBe('home-ultra:alice:gemini:5h:win1:OVER_REPEAT:step2');
  });

  it('hasEnabledNotifierChannel short-circuits runPoolLowAlerts and runInstantUserAlerts with 0 D1 queries and 0 KV writes', async () => {
    const deviceToken = await h.createGroupAndDevice('home-ultra');
    const cfg = createDefaultGroupConfig('Home', 'pro_1x', 'home-ultra');
    cfg.fairness.pool_low_thresholds_pct = [50, 20];
    const emptyEnv = { DB: h.db, ADMIN_TOKENS: ADMIN_TOKEN };

    expect(hasEnabledNotifierChannel(cfg, emptyEnv)).toBe(false);

    const missingSecretCfg = structuredClone(cfg);
    missingSecretCfg.notifiers = {
      generic_webhook: {
        enabled: true,
        url_env: `${groupNotifierEnvPrefix('home-ultra')}GENERIC_WEBHOOK_URL`,
      },
    };
    expect(hasEnabledNotifierChannel(missingSecretCfg, emptyEnv)).toBe(false);
    expect(hasEnabledNotifierChannel(missingSecretCfg, h.env)).toBe(true);

    const nowMs = h.getNowMs();
    await h.req('/v1/anchor', {
      method: 'POST',
      bearer: deviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 15,
            reset_at: toUtcIso(nowMs + 3 * 3600_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });

    const alertRows = h.db.sqlite
      .prepare(`SELECT key FROM config_kv WHERE group_id = 'home-ultra' AND key LIKE 'alert:%'`)
      .all();
    expect(alertRows).toHaveLength(0);

    const prepareSpy = vi.spyOn(h.db, 'prepare');
    const poolRes = await runPoolLowAlerts(h.db, emptyEnv, 'home-ultra', ['gemini'], cfg, nowMs);
    const userRes = await runInstantUserAlerts(
      h.db,
      emptyEnv,
      'home-ultra',
      'alice',
      ['gemini'],
      cfg,
      nowMs,
      false,
    );
    expect(poolRes).toEqual([]);
    expect(userRes).toEqual([]);
    expect(prepareSpy).not.toHaveBeenCalled();

    prepareSpy.mockRestore();
    const laterRes = await runPoolLowAlerts(
      h.db,
      h.env,
      'home-ultra',
      ['gemini'],
      missingSecretCfg,
      nowMs,
      async (input, init) => {
        h.webhooks.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return new Response('ok', { status: 200 });
      },
    );
    expect(laterRes).toHaveLength(1);
    expect(h.webhooks).toHaveLength(1);
  });

  it('30s reset_at jitter and backward/cumulative drift do NOT double-fire pool_low or personal alerts; true rollover fires again', async () => {
    const deviceToken = await h.createGroupAndDevice('home-drift');
    const prefix = groupNotifierEnvPrefix('home-drift');
    h.env[`${prefix}GENERIC_WEBHOOK_URL`] = 'https://home-drift.generic.test/hook';

    const cfg = createDefaultGroupConfig('Drift', 'pro_1x', 'home-drift');
    cfg.fairness.pool_low_thresholds_pct = [50];
    cfg.fairness.pool_low_pct = 50;
    cfg.notifiers = {
      generic_webhook: { enabled: true, url_env: `${prefix}GENERIC_WEBHOOK_URL` },
    };
    expect(
      (
        await h.req('/v1/admin/config?group_id=home-drift', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: cfg }),
        })
      ).status,
    ).toBe(200);

    const t0 = h.getNowMs() + 3 * 3600_000;
    const postAnchor = async (remainingPct: number, resetAtMs: number) => {
      const nowMs = h.getNowMs();
      const r = await h.req('/v1/anchor', {
        method: 'POST',
        bearer: deviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: toUtcIso(nowMs),
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: remainingPct,
              reset_at: toUtcIso(resetAtMs),
              observed_at: toUtcIso(nowMs),
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });
      expect(r.status).toBe(200);
    };
    const postIngest = async (eventNum: number, outTok: number) => {
      const nowMs = h.getNowMs();
      const r = await h.req('/v1/ingest', {
        method: 'POST',
        bearer: deviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          client_sent_at: toUtcIso(nowMs),
          logs_flushed_until: toUtcIso(nowMs),
          agent_version: '2.1.0',
          is_backfill: false,
          events: [
            {
              schema_version: '2.1.0',
              event_id: makeEventId(eventNum),
              os: 'macos',
              client_app: 't3-code',
              model: 'gemini-4-neon',
              input_tokens: 0,
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
              output_tokens: outTok,
              event_ts: toUtcIso(nowMs - 2_000),
            },
          ],
        }),
      });
      expect(r.status).toBe(200);
    };

    // Initial anchor at T + 30s (remaining 20%, consistent with $24 / $30 preset = 80% used) -> pool_low fires (1); ingest 80% -> WARN_80 fires (2)
    await postAnchor(20, t0 + 30_000);
    expect(h.webhooks).toHaveLength(1);
    await postIngest(100, 1_600_000);
    expect(h.webhooks).toHaveLength(2);

    // Backward jitter (+30s -> 0s -> -35s) MUST NOT re-fire pool_low or WARN_80
    h.advanceNowMs(30_000);
    await postAnchor(19, t0);
    await postIngest(101, 20_000);
    expect(h.webhooks).toHaveLength(2);

    h.advanceNowMs(30_000);
    await postAnchor(18, t0 - 35_000);
    await postIngest(102, 20_000);
    expect(h.webhooks).toHaveLength(2);

    // Cumulative forward drift (0s -> +40s -> +80s), including skipped ingest at +40s, MUST NOT re-fire
    h.advanceNowMs(30_000);
    await postAnchor(17, t0);
    h.advanceNowMs(30_000);
    await postAnchor(16, t0 + 40_000);
    h.advanceNowMs(30_000);
    await postAnchor(15, t0 + 80_000);
    await postIngest(103, 20_000);
    expect(h.webhooks).toHaveLength(2);

    // True rollover (T -> T + 5h) MUST fire both pool_low and personal alerts again
    h.advanceNowMs(5 * 3600_000);
    await postAnchor(20, t0 + 5 * 3600_000);
    expect(h.webhooks).toHaveLength(3);
    await postIngest(104, 1_600_000);
    expect(h.webhooks).toHaveLength(4);
  });
});
