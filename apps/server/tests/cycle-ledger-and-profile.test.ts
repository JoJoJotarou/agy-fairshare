import {
  UpdateMeProfileInputSchema,
  type BreakdownResponse,
  type GroupsListResponse,
  type MeProfile,
  type RecentEventsResponse,
} from '@agy-fairshare/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CYCLE_HISTORY_7D_KEY,
  reconcilePool7dCycleLedger,
  type Pool7dCycleLedger,
} from '../src/cycleHistory.js';
import { parseUserPreferences } from '../src/routes/profile.js';
import {
  ADMIN_TOKEN,
  createServerTestHarness,
  insertTestSegment,
  makeEventId,
  makeTestUsageEvent,
  SAME_ORIGIN_HEADERS,
  type ServerTestHarness,
} from './test-helpers.js';

describe('7D Cycle Ledger, Zero-Overlap Breakdown, and Self-Service Profile/Preferences Sync', () => {
  let h: ServerTestHarness;

  beforeEach(() => {
    h = createServerTestHarness({ nowIso: '2026-12-01T08:00:00Z' });
  });

  afterEach(() => {
    h.close();
  });

  async function loginSession(token: string, groupId?: string): Promise<string> {
    const res = await h.req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify(groupId ? { token, group_id: groupId } : { token }),
    });
    expect(res.status).toBe(200);
    return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  }

  async function post7dAnchor(
    deviceToken: string,
    poolId: 'gemini' | '3p',
    remainingPct: number,
    resetAt: string | null,
    observedAtIso: string,
  ) {
    const res = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: deviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: observedAtIso,
        anchors: [
          {
            pool_id: poolId,
            window_type: '7d',
            remaining_pct: remainingPct,
            reset_at: resetAt,
            observed_at: observedAtIso,
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
  }

  it('fresh group first cycle returns min_cycle === 0 and comparison === null (including boundary-hour cycle-0 usage)', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Unanchored fresh group -> min_cycle === 0, comparison === null, has_anchor === false
    const unanchoredBd = (await (
      await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(unanchoredBd.min_cycle).toBe(0);
    expect(unanchoredBd.cycle).toBe(0);
    expect(unanchoredBd.comparison).toBeNull();
    expect(unanchoredBd.pools.gemini.min_cycle).toBe(0);
    expect(unanchoredBd.pools.gemini.has_anchor).toBe(false);
    expect(unanchoredBd.pools['3p'].min_cycle).toBe(0);
    expect(unanchoredBd.pools['3p'].has_anchor).toBe(false);

    // Anchor gemini at non-hour-aligned reset_at: D1 07:05 -> D8 07:05
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      95,
      '2026-12-08T07:05:00Z',
      '2026-12-01T08:00:00Z',
    );

    // Ingest an event inside cycle 0 in the boundary hour (07:10:00Z >= 07:05:00Z, bucket_hour=07:00:00Z)
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-01T08:00:00Z',
      events: [
        {
          eventId: makeEventId(10),
          eventTs: '2026-12-01T07:10:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 3.0,
          quotaUsd: 3.0,
        },
      ],
    });

    // Must STILL have min_cycle === 0 and comparison === null (no false synthetic cycle -1!)
    const anchoredBd = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(anchoredBd.cycle).toBe(0);
    expect(anchoredBd.min_cycle).toBe(0);
    expect(anchoredBd.comparison).toBeNull();
    expect(anchoredBd.pools.gemini.has_anchor).toBe(true);
    expect(anchoredBd.pools.gemini.end_reason).toBe('active');
    expect(anchoredBd.pools.gemini.is_truncated).toBe(false);
    expect(anchoredBd.items[0]?.quota_usd).toBeCloseTo(3.0, 2);
  });

  it('guards dual-pool launch gap against false ghost synthetic cycle -1 while preserving genuine backfill', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Brand-new group: Gemini anchored at D1 02:07Z -> D8 02:07Z, 3P anchored ~9h later at D1 11:20Z -> D8 11:20Z
    h.setNowMs(Date.parse('2026-12-01T12:00:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      99,
      '2026-12-08T02:07:00Z',
      '2026-12-01T12:00:00Z',
    );
    await post7dAnchor(aliceDeviceToken, '3p', 99, '2026-12-08T11:20:00Z', '2026-12-01T12:00:00Z');

    // 3P launch-gap usage after Gemini started (02:07Z) but before 3P anchored (11:20Z),
    // including an event inside Gemini's start boundary hour (02:30Z >= 02:07Z) and one at 05:00Z
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-01T06:00:00Z',
      events: [
        {
          eventId: makeEventId(501),
          eventTs: '2026-12-01T02:30:00Z',
          model: 'claude-4.5-sonnet',
          poolId: '3p',
          inputTokens: 100,
          outputTokens: 50,
          apiUsd: 0.04,
          quotaUsd: 0.04,
        },
        {
          eventId: makeEventId(502),
          eventTs: '2026-12-01T05:00:00Z',
          model: 'claude-4.5-sonnet',
          poolId: '3p',
          inputTokens: 200,
          outputTokens: 100,
          apiUsd: 0.1,
          quotaUsd: 0.1,
        },
      ],
    });

    const launchGapBd = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(launchGapBd.cycle).toBe(0);
    expect(launchGapBd.min_cycle).toBe(0);
    expect(launchGapBd.pools.gemini.min_cycle).toBe(0);
    expect(launchGapBd.pools['3p'].min_cycle).toBe(0);
    expect(launchGapBd.comparison).toBeNull();

    // Genuine backfill strictly before group's earliest anchor (D1 02:07Z) still synthesizes cycle -1
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-01T12:05:00Z',
      events: [
        {
          eventId: makeEventId(503),
          eventTs: '2026-11-28T10:00:00Z',
          model: 'claude-4.5-sonnet',
          poolId: '3p',
          inputTokens: 500,
          outputTokens: 200,
          apiUsd: 1.5,
          quotaUsd: 1.5,
        },
      ],
    });
    h.db.sqlite
      .prepare(
        `DELETE FROM config_kv WHERE group_id = 'home-ultra' AND key LIKE 'breakdown_cache:%'`,
      )
      .run();

    const backfillBd = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(backfillBd.cycle).toBe(-1);
    expect(backfillBd.min_cycle).toBe(-1);
    expect(backfillBd.pools.gemini.min_cycle).toBe(0);
    expect(backfillBd.pools['3p'].min_cycle).toBe(-1);
    expect(backfillBd.pools['3p'].end_reason).toBe('synthetic');
    // Synthetic cycle -1 covers [2026-11-24T11:20Z, 2026-12-01T11:20Z): includes 1.50 backfill + 0.04 + 0.10 pre-anchor launch-gap events
    expect(backfillBd.items.reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(1.64, 2);
  });

  it('handles Day-4 early reset (D1 07:00 -> D4 14:00) with zero overlap, exact truncation metadata, and honest comparison', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Cycle 1 starts D1 07:00, scheduled end D8 07:00
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      98,
      '2026-12-08T07:00:00Z',
      '2026-12-01T08:00:00Z',
    );

    // Events in Cycle 1: $10 at D1 12:00, $5 at D4 13:59:59 (1s before early reset)
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-01T12:05:00Z',
      events: [
        {
          eventId: makeEventId(101),
          eventTs: '2026-12-01T12:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 10.0,
          quotaUsd: 10.0,
        },
      ],
    });
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-04T14:00:00Z',
      events: [
        {
          eventId: makeEventId(102),
          eventTs: '2026-12-04T13:59:59Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 5.0,
          quotaUsd: 5.0,
        },
      ],
    });

    // Early reset on Day 4 at 14:00 -> new reset_at = D11 14:00
    h.setNowMs(Date.parse('2026-12-04T14:05:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      99,
      '2026-12-11T14:00:00Z',
      '2026-12-04T14:05:00Z',
    );

    // Exact boundary event at D4 14:00:00 belongs ONLY to cycle=0, NEVER cycle=-1
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-04T14:05:00Z',
      events: [
        {
          eventId: makeEventId(103),
          eventTs: '2026-12-04T14:00:00Z',
          model: 'gemini-4-hydrogen',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 8.0,
          quotaUsd: 8.0,
        },
      ],
    });

    // Verify ledger persisted in config_kv
    const ledgerRow = h.db.sqlite
      .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
      .get(CYCLE_HISTORY_7D_KEY) as { value_json: string } | undefined;
    expect(ledgerRow).toBeDefined();
    const ledger = JSON.parse(ledgerRow!.value_json) as Pool7dCycleLedger;
    expect(ledger.pools.gemini).toEqual([
      expect.objectContaining({
        start_at: '2026-12-01T07:00:00Z',
        scheduled_end_at: '2026-12-08T07:00:00Z',
        ended_at: '2026-12-04T14:00:00Z',
        end_reason: 'early_reset',
      }),
      {
        start_at: '2026-12-04T14:00:00Z',
        scheduled_end_at: '2026-12-11T14:00:00Z',
        ended_at: null,
        end_reason: 'active',
      },
    ]);

    // At D5 14:00 (curElapsed = 1d < prevDuration 3d 7h = 284,400s): same_pace compares first 24h ($10)
    h.setNowMs(Date.parse('2026-12-05T14:00:00Z'));
    const c0Pace = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c0Pace.min_cycle).toBe(-1);
    expect(c0Pace.window_start).toBe('2026-12-04T14:00:00Z');
    expect(c0Pace.items.reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(8.0, 2);
    expect(c0Pace.comparison).not.toBeNull();
    expect(c0Pace.comparison!.mode).toBe('same_pace');
    expect(c0Pace.comparison!.compared_seconds).toBe(86_400);
    expect(c0Pace.comparison!.prev_duration_seconds).toBe(284_400);
    expect(c0Pace.comparison!.prev_truncated).toBe(true);
    expect(c0Pace.comparison!.items.reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(10.0, 2);
    expect((c0Pace.comparison!.full_items ?? []).reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(
      15.0,
      2,
    );

    // Cycle -1 exact bounds and truncation metadata
    const c1 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c1.window_start).toBe('2026-12-01T07:00:00Z');
    expect(c1.window_end).toBe('2026-12-04T14:00:00Z');
    expect(c1.duration_seconds).toBe(284_400);
    expect(c1.pools.gemini.end_reason).toBe('early_reset');
    expect(c1.pools.gemini.scheduled_end).toBe('2026-12-08T07:00:00Z');
    expect(c1.pools.gemini.is_truncated).toBe(true);
    expect(c1.items.reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(15.0, 2);
    expect(c1.comparison).toBeNull();

    // Recent events enforce strict half-open boundary at D4 14:00:00Z
    const ev0 = (await (
      await h.req('/v1/events/recent?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as RecentEventsResponse;
    expect(ev0.events.map((e) => e.event_id)).toEqual([makeEventId(103)]);

    const evPrev = (await (
      await h.req('/v1/events/recent?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as RecentEventsResponse;
    expect(evPrev.events.map((e) => e.event_id)).toEqual([makeEventId(102), makeEventId(101)]);

    // At D9 14:00 (curElapsed = 5d > prevDuration 3d 7h): mode switches to truncated_overlap
    h.setNowMs(Date.parse('2026-12-09T14:00:00Z'));
    const c0Overlap = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c0Overlap.comparison).not.toBeNull();
    expect(c0Overlap.comparison!.mode).toBe('truncated_overlap');
    expect(c0Overlap.comparison!.compared_seconds).toBe(284_400);
    expect(c0Overlap.comparison!.prev_duration_seconds).toBe(284_400);
    expect(c0Overlap.comparison!.prev_truncated).toBe(true);
  });

  it('expiry + 8h idle gap preserves full [D1 07:00, D8 07:00) previous cycle without chopping hours, and ±2m jitter updates in-place', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Cycle 1: [D1 07:00, D8 07:00)
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      90,
      '2026-12-08T07:00:00Z',
      '2026-12-01T08:00:00Z',
    );
    // Usage during first 8h of Cycle 1 (D1 08:00) that used to get chopped off!
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-01T08:05:00Z',
      events: [
        {
          eventId: makeEventId(201),
          eventTs: '2026-12-01T08:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 12.0,
          quotaUsd: 12.0,
        },
      ],
    });

    // Cycle 1 expires at D8 07:00; 8h idle gap; new cycle starts at D8 15:00 -> reset_at D15 15:00
    h.setNowMs(Date.parse('2026-12-08T15:05:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      99,
      '2026-12-15T15:00:00Z',
      '2026-12-08T15:05:00Z',
    );

    // Minor +2m jitter on D10 without remaining jump -> must NOT split a fake cycle!
    h.setNowMs(Date.parse('2026-12-10T12:00:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      95,
      '2026-12-15T15:02:00Z',
      '2026-12-10T12:00:00Z',
    );

    const ledgerRow = h.db.sqlite
      .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
      .get(CYCLE_HISTORY_7D_KEY) as { value_json: string };
    const ledger = JSON.parse(ledgerRow.value_json) as Pool7dCycleLedger;
    expect(ledger.pools.gemini).toEqual([
      expect.objectContaining({
        start_at: '2026-12-01T07:00:00Z',
        scheduled_end_at: '2026-12-08T07:00:00Z',
        ended_at: '2026-12-08T07:00:00Z',
        end_reason: 'expired',
      }),
      {
        start_at: '2026-12-08T15:00:00Z',
        scheduled_end_at: '2026-12-15T15:02:00Z',
        ended_at: null,
        end_reason: 'active',
      },
    ]);

    const c1 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c1.window_start).toBe('2026-12-01T07:00:00Z');
    expect(c1.window_end).toBe('2026-12-08T07:00:00Z');
    expect(c1.pools.gemini.end_reason).toBe('expired');
    expect(c1.pools.gemini.is_truncated).toBe(false);
    expect(c1.pools.gemini.duration_seconds).toBe(604_800);
    expect(c1.items.reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(12.0, 2);

    // Pure ledger jitter unit check: when prevClosed ended right at D8 07:00 and active jitter moves -2m,
    // active.start_at stays clamped >= prevClosed.ended_at (zero overlap!)
    const jitterClamp = reconcilePool7dCycleLedger(
      [
        {
          start_at: '2026-12-01T07:00:00Z',
          scheduled_end_at: '2026-12-08T07:00:00Z',
          ended_at: '2026-12-08T07:00:00Z',
          end_reason: 'expired',
        },
        {
          start_at: '2026-12-08T07:00:00Z',
          scheduled_end_at: '2026-12-15T07:00:00Z',
          ended_at: null,
          end_reason: 'active',
        },
      ],
      {
        prevResetAt: '2026-12-15T07:00:00Z',
        prevRemainingPct: 80,
        nextResetAt: '2026-12-15T06:58:00Z',
        nextRemainingPct: 78,
        observedAtIso: '2026-12-10T12:00:00Z',
        nowMs: Date.parse('2026-12-10T12:00:00Z'),
      },
    );
    expect(jitterClamp.changed).toBe(true);
    expect(jitterClamp.next).toHaveLength(2);
    expect(jitterClamp.next[1]!.start_at).toBe('2026-12-08T07:00:00Z');
    expect(jitterClamp.next[1]!.scheduled_end_at).toBe('2026-12-15T06:58:00Z');
  });

  it('dual-pool 9h misalignment keeps top-level window_start..window_end non-overlapping across cycle=0 and cycle=-1 and handles manual 7D reset', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Seed two cycles for both pools with 9h misalignment:
    // - gemini: D-6 07:00..D1 07:00 (expired), D1 07:00..D8 07:00 (active)
    // - 3p:     D-6 16:00..D1 16:00 (expired), D1 16:00..D8 16:00 (active)
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      85,
      '2026-12-01T07:00:00Z',
      '2026-11-26T08:00:00Z',
    );
    await post7dAnchor(aliceDeviceToken, '3p', 85, '2026-12-01T16:00:00Z', '2026-11-26T17:00:00Z');

    h.setNowMs(Date.parse('2026-12-03T18:00:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      90,
      '2026-12-08T07:00:00Z',
      '2026-12-03T18:00:00Z',
    );
    await post7dAnchor(aliceDeviceToken, '3p', 90, '2026-12-08T16:00:00Z', '2026-12-03T18:00:00Z');

    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-03T18:00:00Z',
      events: [
        {
          eventId: makeEventId(301),
          eventTs: '2026-12-02T10:00:00Z',
          model: 'claude-sonnet-5-5',
          poolId: '3p',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 6.0,
          quotaUsd: 6.0,
        },
      ],
    });

    const c0 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    const c1 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;

    // Top-level tracks primary anchored pool (gemini), so cycle -1 ends EXACTLY where cycle 0 starts!
    expect(c0.window_start).toBe('2026-12-01T07:00:00Z');
    expect(c0.cycle_end).toBe('2026-12-08T07:00:00Z');
    expect(c1.window_start).toBe('2026-11-24T07:00:00Z');
    expect(c1.window_end).toBe('2026-12-01T07:00:00Z');
    expect(c1.window_end <= c0.window_start).toBe(true);

    // Individual pool meta still preserves 3p's 9h offset and queries 3p usage accurately
    expect(c0.pools['3p'].cycle_start).toBe('2026-12-01T16:00:00Z');
    expect(c0.pools['3p'].cycle_end).toBe('2026-12-08T16:00:00Z');
    expect(c1.pools['3p'].cycle_start).toBe('2026-11-24T16:00:00Z');
    expect(c1.pools['3p'].cycle_end).toBe('2026-12-01T16:00:00Z');
    expect(c0.items.find((i) => i.pool_id === '3p')?.quota_usd).toBeCloseTo(6.0, 2);

    // Admin manual 7D reset splits active cycle at nowIso with end_reason = 'manual_reset' and invalidates caches
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-1')).toBe(true);
    h.setNowMs(Date.parse('2026-12-04T10:00:00Z'));
    const resetRes = await h.req('/v1/admin/windows/gemini/7d/reset?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(resetRes.status).toBe(200);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-1')).toBe(false);

    const afterManual = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(afterManual.pools.gemini.end_reason).toBe('manual_reset');
    expect(afterManual.pools.gemini.is_truncated).toBe(true);
    expect(afterManual.pools.gemini.cycle_start).toBe('2026-12-01T07:00:00Z');
    expect(afterManual.pools.gemini.cycle_end).toBe('2026-12-04T10:00:00Z');
  });

  it('supports GET/PATCH /v1/me/profile, hydrates /v1/groups me, invalidates caches on rename, rejects self-escalation & unknown preference keys, enforces 403 on removed member, and persists operator prefs & global name in persons', async () => {
    expect(
      parseUserPreferences(
        JSON.stringify({ display_timezone: 'Asia/Shanghai', locale: 'en', theme: 'dark' }),
      ),
    ).toEqual({ locale: 'en', theme: 'dark' });

    expect(
      UpdateMeProfileInputSchema.safeParse({
        display_name: 'NewName',
        google_email: 'evil@gmail.com',
      }).success,
    ).toBe(false);
    expect(
      UpdateMeProfileInputSchema.safeParse({
        preferences: { display_timezone: 'Asia/Shanghai' },
      }).success,
    ).toBe(false);

    const { bobWebToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    const bobCookie = await loginSession(bobWebToken);
    const opCookie = await loginSession(ADMIN_TOKEN);

    // Seed an event for Bob so we can verify /v1/events/recent & /v1/state & /v1/dashboard reflect rename
    insertTestSegment(h.db, {
      userId: 'bob',
      deviceId: aliceDeviceId, // FK check requires existing device; let's enroll bob's device or use bob's user_id via enroll
      ingestedAt: '2026-12-01T08:00:00Z',
      events: [],
    });
    // Actually insertTestSegment requires device_id belonging to group, let's check with an event via alice or enroll bob
    const { bobEnrollCode } = await (async () => {
      const res = await h.req('/v1/admin/members/bob/enroll-code?group_id=home-ultra', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ ttl_minutes: 60 }),
      });
      expect(res.status).toBe(200);
      return { bobEnrollCode: ((await res.json()) as { enroll_code: string }).enroll_code };
    })();
    const bobEnrollRes = await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnrollCode,
        device_id: 'bob-mac-1',
        os: 'macos',
        agent_version: '2.1.0',
      }),
    });
    expect(bobEnrollRes.status).toBe(200);
    const bobDevToken = ((await bobEnrollRes.json()) as { device_token: string }).device_token;

    await h.req('/v1/ingest', {
      method: 'POST',
      bearer: bobDevToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: '2026-12-01T08:00:00Z',
        logs_flushed_until: '2026-12-01T08:00:00Z',
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(701, 'gemini-4-neon', 5000, '2026-12-01T07:50:00Z')],
      }),
    });

    // 1. Hydrated GET /v1/groups and GET /v1/me/profile for Bob
    const gBob = (await (
      await h.req('/v1/groups', { cookie: bobCookie })
    ).json()) as GroupsListResponse;
    expect(gBob.me).toMatchObject({
      user_id: 'bob',
      display_name: 'Bob',
      role: 'member',
      is_operator: false,
      status: 'active',
      share_pct: 50,
      preferences: { locale: null, theme: null },
    });
    expect(typeof gBob.me.joined_at).toBe('string');

    const meRes = await h.req('/v1/me/profile', { cookie: bobCookie });
    expect(meRes.status).toBe(200);
    expect((await meRes.json()) as MeProfile).toEqual(gBob.me);

    // 2. Warm caches before preference update & rename
    expect((await h.req('/v1/state?group_id=home-ultra', { cookie: bobCookie })).status).toBe(200);
    expect((await h.req('/v1/breakdown?group_id=home-ultra', { cookie: bobCookie })).status).toBe(
      200,
    );
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);

    // 3. Reject self-escalation fields & unknown preference keys (including display_timezone) with 400; reject missing CSRF / device token with 403
    for (const badPayload of [
      { google_email: 'hacker@gmail.com' },
      { role: 'admin' },
      { status: 'paused' },
      { share_weight: 0.99 },
      { display_name: '   ' },
      { display_name: 'x'.repeat(33) },
      { preferences: { display_timezone: 'Asia/Shanghai' } },
      { preferences: { display_timezone: null } },
      { preferences: { theme: 'neon' } },
      { preferences: { locale: 'fr' } },
      { preferences: { unknown_key: 123 } },
    ]) {
      const badRes = await h.req('/v1/me/profile', {
        method: 'PATCH',
        cookie: bobCookie,
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify(badPayload),
      });
      expect(badRes.status, `Expected 400 for ${JSON.stringify(badPayload)}`).toBe(400);
    }

    expect(
      (
        await h.req('/v1/me/profile', {
          method: 'PATCH',
          cookie: bobCookie,
          body: JSON.stringify({ display_name: 'NoCsrf' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.req('/v1/me/profile', {
          method: 'PATCH',
          bearer: bobDevToken,
          body: JSON.stringify({ display_name: 'DeviceToken' }),
        })
      ).status,
    ).toBe(403);
    expect((await h.req('/v1/me/profile')).status).toBe(401);

    // 4. Preferences-only PATCH persists in config_kv and does NOT invalidate state_cache / breakdown_cache
    const prefRes = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie: bobCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({
        preferences: { locale: 'en', theme: 'dark' },
      }),
    });
    expect(prefRes.status).toBe(200);
    const prefBody = (await prefRes.json()) as MeProfile;
    expect(prefBody.preferences).toEqual({
      locale: 'en',
      theme: 'dark',
    });
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);

    // Explicit null resets locale back to auto while keeping theme
    const resetLocaleRes = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie: bobCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ preferences: { locale: null } }),
    });
    expect(resetLocaleRes.status).toBe(200);
    expect(((await resetLocaleRes.json()) as MeProfile).preferences).toEqual({
      locale: null,
      theme: 'dark',
    });

    // 5. Rename self bumps state_version, invalidates state_cache & breakdown_cache:*, and propagates everywhere
    const renameRes = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie: bobCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ display_name: 'Bobby Zhang' }),
    });
    expect(renameRes.status).toBe(200);
    expect(((await renameRes.json()) as MeProfile).display_name).toBe('Bobby Zhang');
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(false);

    const gAfter = (await (
      await h.req('/v1/groups', { cookie: bobCookie })
    ).json()) as GroupsListResponse;
    expect(gAfter.me.display_name).toBe('Bobby Zhang');
    expect(gAfter.me.preferences).toEqual({
      locale: null,
      theme: 'dark',
    });

    const dashAfter = (await (
      await h.req('/v1/dashboard?group_id=home-ultra', { cookie: bobCookie })
    ).json()) as { state: { members_online: Array<{ user_id: string; display_name: string }> } };
    expect(dashAfter.state.members_online.find((m) => m.user_id === 'bob')?.display_name).toBe(
      'Bobby Zhang',
    );

    const evAfter = (await (
      await h.req('/v1/events/recent?group_id=home-ultra', { cookie: bobCookie })
    ).json()) as RecentEventsResponse;
    expect(evAfter.events[0]?.display_name).toBe('Bobby Zhang');

    // 6. Removed member rejected with 403 (simulate mid-request removal after session auth)
    const origPrepare = h.db.prepare.bind(h.db);
    let flippedToRemoved = false;
    h.db.prepare = ((sql: string) => {
      if (!flippedToRemoved && sql.includes('SELECT m.user_id, m.person_id, m.display_name')) {
        flippedToRemoved = true;
        h.db.sqlite
          .prepare(
            `UPDATE members SET status = 'removed' WHERE group_id = 'home-ultra' AND user_id = 'bob'`,
          )
          .run();
      }
      return origPrepare(sql);
    }) as typeof h.db.prepare;
    const removedPatchRes = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie: bobCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ display_name: 'ShouldFail' }),
    });
    h.db.prepare = origPrepare;
    expect(removedPatchRes.status).toBe(403);

    // 7. Operator preferences & global display_name persisted in persons (even without group_id!)
    const opPatchNoGroup = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie: opCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({
        preferences: { locale: 'zh-CN', theme: 'light' },
      }),
    });
    expect(opPatchNoGroup.status).toBe(200);
    expect(((await opPatchNoGroup.json()) as MeProfile).preferences).toEqual({
      locale: 'zh-CN',
      theme: 'light',
    });
    const opPersonRow = h.db.sqlite
      .prepare(`SELECT prefs_json FROM persons WHERE person_id = 'operator'`)
      .get() as { prefs_json: string } | undefined;
    expect(opPersonRow).toBeDefined();
    expect(JSON.parse(opPersonRow!.prefs_json)).toEqual({
      locale: 'zh-CN',
      theme: 'light',
    });

    const opRenameUnbound = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie: opCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ display_name: 'Op Global' }),
    });
    expect(opRenameUnbound.status).toBe(200);
    expect(await opRenameUnbound.json()).toMatchObject({
      person_id: 'operator',
      display_name: 'Op Global',
      operator_named: true,
    });

    const opRenameBound = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie: opCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ group_id: 'home-ultra', display_name: 'Alice Admin' }),
    });
    expect(opRenameBound.status).toBe(200);
    const opBoundProfile = (await opRenameBound.json()) as MeProfile;
    expect(opBoundProfile.person_id).toBe('operator');
    expect(opBoundProfile.user_id).toBe('alice');
    expect(opBoundProfile.display_name).toBe('Alice Admin');
    expect(opBoundProfile.is_operator).toBe(true);
    expect(opBoundProfile.operator_named).toBe(true);
    expect(opBoundProfile.preferences).toEqual({
      locale: 'zh-CN',
      theme: 'light',
    });

    const opGetBound = (await (
      await h.req('/v1/me/profile?group_id=home-ultra', { cookie: opCookie })
    ).json()) as MeProfile;
    expect(opGetBound.display_name).toBe('Alice Admin');
  });

  it('absorbs <=60s first-event anchor jitter without phantom synthetic cycles, cleans unlearned expired cap_cycles orphans, and sets awaiting_new_cycle on expired windows', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Anchor Gemini cycle 1: 2026-12-07T02:07:13Z -> 2026-12-14T02:07:13Z
    h.setNowMs(Date.parse('2026-12-07T03:00:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      99,
      '2026-12-14T02:07:13Z',
      '2026-12-07T02:10:00Z',
    );

    // Earliest event occurred 2 seconds BEFORE Google anchor start (02:07:11Z vs 02:07:13Z)
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-07T02:15:00Z',
      events: [
        {
          eventId: makeEventId(701),
          eventTs: '2026-12-07T02:07:11Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 1.5,
          quotaUsd: 1.5,
        },
      ],
    });

    // Insert an unlearned (p_post_pct = 0, finalized_at = NULL) live cap_cycles row for cycle 1
    h.db.sqlite
      .prepare(
        `INSERT INTO cap_cycles (
           group_id, pool_id, window_type, cycle_start_at, cycle_end_at,
           trust_start_at, p_trust_pct, prior_cap_usd, prior_rel_sd, prior_source,
           cap_usd, rel_sd, u_post_usd, p_post_pct, pre_trust_gap_pct,
           deviation_pct, finalized_at, updated_at
         ) VALUES (
           'home-ultra', 'gemini', '7d', '2026-12-07T02:07:13Z', '2026-12-14T02:07:13Z',
           '2026-12-13T12:00:00Z', 80, 2400, 0.01, 'preset',
           2400, 0.01, 0, 0, 0, NULL, NULL, '2026-12-13T12:00:00Z'
         )`,
      )
      .run();

    // Advance just past expiry (before new anchor arrives): awaiting_new_cycle must be true for expired gemini 7d,
    // and false for never-anchored 3p 7d!
    h.setNowMs(Date.parse('2026-12-14T02:10:00Z'));
    const expiredDash = (await (
      await h.req('/v1/dashboard?group_id=home-ultra', { bearer: ADMIN_TOKEN })
    ).json()) as {
      state: {
        pools: Record<
          'gemini' | '3p',
          { w7d: { idle: boolean; reset_at: string | null; awaiting_new_cycle?: boolean } }
        >;
      };
    };
    expect(expiredDash.state.pools.gemini.w7d.reset_at).toBeNull();
    expect(expiredDash.state.pools.gemini.w7d.awaiting_new_cycle).toBe(true);
    expect(expiredDash.state.pools['3p'].w7d.reset_at).toBeNull();
    expect(expiredDash.state.pools['3p'].w7d.awaiting_new_cycle).toBe(false);

    // Once > 15m elapses after expiry without a new anchor or new usage, awaiting_new_cycle MUST
    // clear back to false so idle pools do not stay in fast-poll / syncing state forever.
    h.setNowMs(Date.parse('2026-12-14T02:23:00Z'));
    const staleExpiredDash = (await (
      await h.req('/v1/dashboard?group_id=home-ultra', { bearer: ADMIN_TOKEN })
    ).json()) as typeof expiredDash;
    expect(staleExpiredDash.state.pools.gemini.w7d.idle).toBe(true);
    expect(staleExpiredDash.state.pools.gemini.w7d.awaiting_new_cycle).toBe(false);

    // New Gemini 7D anchor arrives -> rollover finalizes cycle 1 and MUST remove the unlearned cap_cycles orphan row
    h.setNowMs(Date.parse('2026-12-14T02:13:04Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      99,
      '2026-12-21T02:07:13Z',
      '2026-12-14T02:10:58Z',
    );
    // Second sample in new cycle -> dashboard exposes recent_remaining_series from cal4 median_ring
    h.setNowMs(Date.parse('2026-12-14T02:20:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      96.5,
      '2026-12-21T02:07:13Z',
      '2026-12-14T02:19:50Z',
    );
    const rolledDash = (await (
      await h.req('/v1/dashboard?group_id=home-ultra', { bearer: ADMIN_TOKEN })
    ).json()) as {
      state: {
        pools: {
          gemini: {
            w7d: { recent_remaining_series?: Array<{ at: string; pct: number }> };
          };
        };
      };
    };
    expect(rolledDash.state.pools.gemini.w7d.recent_remaining_series).toEqual([
      { at: '2026-12-14T02:10:58Z', pct: 99 },
      { at: '2026-12-14T02:19:50Z', pct: 96.5 },
    ]);

    const remainingOrphan = h.db.sqlite
      .prepare(
        `SELECT cycle_start_at, finalized_at FROM cap_cycles
         WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '7d'`,
      )
      .all();
    expect(remainingOrphan).toHaveLength(0);

    // Gemini single-pool breakdown MUST have min_cycle === -1 (NO phantom -2 synthetic cycle from 2s drift!)
    const geminiBd = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&pool_id=gemini&cycle=0', {
        bearer: ADMIN_TOKEN,
      })
    ).json()) as BreakdownResponse;
    expect(geminiBd.min_cycle).toBe(-1);
    expect(geminiBd.pools.gemini.min_cycle).toBe(-1);
    expect(geminiBd.pools.gemini.cycle_start).toBe('2026-12-14T02:07:13Z');

    // Genuine earlier usage > 60s before start (02:05:00Z) DOES synthesize cycle -2
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-14T02:14:00Z',
      events: [
        {
          eventId: makeEventId(702),
          eventTs: '2026-12-07T02:05:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 2.0,
          quotaUsd: 2.0,
        },
      ],
    });
    h.db.sqlite
      .prepare(
        `DELETE FROM config_kv WHERE group_id = 'home-ultra' AND key LIKE 'breakdown_cache%'`,
      )
      .run();

    const withRealHistoryBd = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&pool_id=gemini&cycle=0', {
        bearer: ADMIN_TOKEN,
      })
    ).json()) as BreakdownResponse;
    expect(withRealHistoryBd.min_cycle).toBe(-2);
  });

  it('decouples single-pool breakdown (?pool_id=gemini|3p) and all-pools rolling calendar breakdown (?mode=calendar) plus mode-guarded recent events cursors', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Staggered dual-pool schedules:
    // Gemini rolled over at 12/14 02:07:13Z -> cycle 0 is [12/14 02:07:13Z, 12/21 02:07:13Z), cycle -1 is [12/07 02:07:13Z, 12/14 02:07:13Z)
    // 3P is still on its first cycle: cycle 0 is [12/07 11:20:20Z, 12/14 11:20:20Z), min_cycle === 0
    h.setNowMs(Date.parse('2026-12-07T12:00:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      90,
      '2026-12-14T02:07:13Z',
      '2026-12-07T12:00:00Z',
    );
    await post7dAnchor(aliceDeviceToken, '3p', 95, '2026-12-14T11:20:20Z', '2026-12-07T12:00:00Z');

    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-10T10:00:00Z',
      events: [
        {
          eventId: makeEventId(801),
          eventTs: '2026-12-10T09:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 100.0,
          quotaUsd: 100.0,
        },
        {
          eventId: makeEventId(802),
          eventTs: '2026-12-10T09:05:00Z',
          model: 'claude-4.5-sonnet',
          poolId: '3p',
          inputTokens: 1000,
          outputTokens: 200,
          apiUsd: 25.0,
          quotaUsd: 25.0,
        },
      ],
    });

    h.setNowMs(Date.parse('2026-12-14T02:30:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      99,
      '2026-12-21T02:07:13Z',
      '2026-12-14T02:20:00Z',
    );
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: '2026-12-14T02:25:00Z',
      events: [
        {
          eventId: makeEventId(803),
          eventTs: '2026-12-14T02:15:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 500,
          outputTokens: 100,
          apiUsd: 4.0,
          quotaUsd: 4.0,
        },
      ],
    });

    // 1. Single-pool Gemini: cycle=-1 returns $100 Gemini ONLY, min_cycle=-1, both pools metadata present
    const gPrev = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&pool_id=gemini&cycle=-1', {
        bearer: ADMIN_TOKEN,
      })
    ).json()) as BreakdownResponse;
    expect(gPrev.mode).toBe('cycle');
    expect(gPrev.pool_id).toBe('gemini');
    expect(gPrev.cycle).toBe(-1);
    expect(gPrev.min_cycle).toBe(-1);
    expect(gPrev.pools.gemini.cycle_start).toBe('2026-12-07T02:07:13Z');
    expect(gPrev.pools['3p'].end_reason).toBe('active');
    expect(gPrev.items).toHaveLength(1);
    expect(gPrev.items[0]?.pool_id).toBe('gemini');
    expect(gPrev.items[0]?.quota_usd).toBeCloseTo(100.0, 2);

    // 2. Single-pool 3P: min_cycle=0, cycle=0 returns $25 3P ONLY with comparison=null (NOT Gemini's comparison!)
    const pCurr = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&pool_id=3p&cycle=0', {
        bearer: ADMIN_TOKEN,
      })
    ).json()) as BreakdownResponse;
    expect(pCurr.mode).toBe('cycle');
    expect(pCurr.pool_id).toBe('3p');
    expect(pCurr.cycle).toBe(0);
    expect(pCurr.min_cycle).toBe(0);
    expect(pCurr.comparison).toBeNull();
    expect(pCurr.items).toHaveLength(1);
    expect(pCurr.items[0]?.pool_id).toBe('3p');
    expect(pCurr.items[0]?.quota_usd).toBeCloseTo(25.0, 2);

    // 3. All-pools calendar mode: aligned rolling 7D [12/07 03:00Z, 12/14 03:00Z), includes BOTH $104 Gemini + $25 3P
    const calRes = await h.req('/v1/breakdown?group_id=home-ultra&mode=calendar&cycle=0', {
      bearer: ADMIN_TOKEN,
    });
    expect(calRes.status).toBe(200);
    const calBd = (await calRes.json()) as BreakdownResponse;
    expect(calBd.mode).toBe('calendar');
    expect(calBd.pool_id).toBeNull();
    expect(calBd.window_start).toBe('2026-12-07T03:00:00Z');
    expect(calBd.cycle_end).toBe('2026-12-14T03:00:00Z');
    expect(calBd.pools.gemini.cycle_start).toBe('2026-12-07T03:00:00Z');
    expect(calBd.pools['3p'].cycle_start).toBe('2026-12-07T03:00:00Z');
    expect(calBd.valid_until <= '2026-12-14T03:00:00Z').toBe(true);
    expect(calBd.items.reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(129.0, 2);

    // Second request hits cache cleanly
    const calCached = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&mode=calendar&cycle=0', {
        bearer: ADMIN_TOKEN,
      })
    ).json()) as BreakdownResponse;
    expect(calCached.computed_at).toBe(calBd.computed_at);

    // Invalid combination on /v1/breakdown: mode=calendar + pool_id -> 400
    const badCombo = await h.req('/v1/breakdown?group_id=home-ultra&mode=calendar&pool_id=gemini', {
      bearer: ADMIN_TOKEN,
    });
    expect(badCombo.status).toBe(400);

    // 4. Recent events calendar mode supports pool_id filter + mode-guarded cursor validation
    const evPage1 = (await (
      await h.req('/v1/events/recent?group_id=home-ultra&mode=calendar&cycle=0&limit=1', {
        bearer: ADMIN_TOKEN,
      })
    ).json()) as RecentEventsResponse;
    expect(evPage1.mode).toBe('calendar');
    expect(evPage1.window_start).toBe('2026-12-07T03:00:00Z');
    expect(evPage1.events).toHaveLength(1);
    expect(evPage1.has_more).toBe(true);
    expect(evPage1.next_cursor).toBeTruthy();

    // Passing calendar cursor to cycle mode MUST return 400
    const crossMode = await h.req(
      `/v1/events/recent?group_id=home-ultra&mode=cycle&cycle=0&limit=1&cursor=${encodeURIComponent(evPage1.next_cursor!)}`,
      { bearer: ADMIN_TOKEN },
    );
    expect(crossMode.status).toBe(400);

    // Passing calendar cursor to calendar mode succeeds
    const evPage2 = (await (
      await h.req(
        `/v1/events/recent?group_id=home-ultra&mode=calendar&cycle=0&limit=1&cursor=${encodeURIComponent(evPage1.next_cursor!)}`,
        { bearer: ADMIN_TOKEN },
      )
    ).json()) as RecentEventsResponse;
    expect(evPage2.mode).toBe('calendar');
    expect(evPage2.events).toHaveLength(1);
    expect(evPage2.events[0]?.event_id).not.toBe(evPage1.events[0]?.event_id);

    // pool_id filter works in calendar mode on /v1/events/recent
    const cal3pEv = (await (
      await h.req('/v1/events/recent?group_id=home-ultra&mode=calendar&pool_id=3p&cycle=0', {
        bearer: ADMIN_TOKEN,
      })
    ).json()) as RecentEventsResponse;
    expect(cal3pEv.mode).toBe('calendar');
    expect(cal3pEv.events).toHaveLength(1);
    expect(cal3pEv.events[0]?.pool_id).toBe('3p');
  });

  it('prevents 7D same-second early_reset cycle_start_at collision deadlock after transient +8.5h spike', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');

    // 1. Active Gemini 7D cycle: [2026-12-14T02:07:13Z, 2026-12-21T02:07:13Z)
    h.setNowMs(Date.parse('2026-12-14T02:10:00Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      99,
      '2026-12-21T02:07:13Z',
      '2026-12-14T02:10:00Z',
    );

    // 2. Transient 100% / +8.5h spike at 10:39:57Z opens a fake early_reset cycle starting at 10:40:01Z
    h.setNowMs(Date.parse('2026-12-14T10:39:57Z'));
    await post7dAnchor(
      aliceDeviceToken,
      'gemini',
      100,
      '2026-12-21T10:40:01Z',
      '2026-12-14T10:39:57Z',
    );

    // 3. Four seconds later (obsMs === fakeStartMs = 10:40:01Z), real anchor returns -> early_reset rollback
    h.setNowMs(Date.parse('2026-12-14T10:40:01Z'));
    const rollbackRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: '2026-12-14T10:40:01Z',
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 93.76,
            reset_at: '2026-12-21T02:07:13Z',
            observed_at: '2026-12-14T10:40:01Z',
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(rollbackRes.status).toBe(200);
    const rollbackBody = (await rollbackRes.json()) as {
      updated_windows: number;
      ignored_out_of_order: number;
    };
    expect(rollbackBody.updated_windows).toBe(1);
    expect(rollbackBody.ignored_out_of_order).toBe(0);

    // Verify ledger, quota_windows, and cal4 all align on 10:40:02Z (strictly > closed fake cycle 10:40:01Z)
    const ledgerRow = h.db.sqlite
      .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = ?`)
      .get(CYCLE_HISTORY_7D_KEY) as { value_json: string };
    const ledger = JSON.parse(ledgerRow.value_json) as Pool7dCycleLedger;
    const geminiEntries = ledger.pools.gemini;
    expect(geminiEntries).toHaveLength(3);
    expect(geminiEntries[1]?.start_at).toBe('2026-12-14T10:40:01Z');
    expect(geminiEntries[1]?.ended_at).toBe('2026-12-14T10:40:02Z');
    expect(geminiEntries[1]?.cal_finalized).toBe(true);
    expect(geminiEntries[2]?.start_at).toBe('2026-12-14T10:40:02Z');
    expect(geminiEntries[2]?.ended_at).toBeNull();

    const winAfterRollback = h.db.sqlite
      .prepare(
        `SELECT remaining_pct, accounting_started_at FROM quota_windows
         WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '7d'`,
      )
      .get() as { remaining_pct: number; accounting_started_at: string };
    expect(winAfterRollback.remaining_pct).toBeCloseTo(93.76, 2);
    expect(winAfterRollback.accounting_started_at).toBe('2026-12-14T10:40:02Z');

    const calAfterRollback = JSON.parse(
      (
        h.db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'cal4:gemini:7d'`,
          )
          .get() as { value_json: string }
      ).value_json,
    ) as { cycle_start_at: string | null };
    expect(calAfterRollback.cycle_start_at).toBe('2026-12-14T10:40:02Z');

    // 4. Subsequent 7D anchor in the active cycle MUST be accepted and update remaining_pct!
    h.setNowMs(Date.parse('2026-12-14T10:45:00Z'));
    const nextRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: '2026-12-14T10:45:00Z',
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 91.2,
            reset_at: '2026-12-21T02:07:13Z',
            observed_at: '2026-12-14T10:45:00Z',
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(nextRes.status).toBe(200);
    const nextBody = (await nextRes.json()) as {
      updated_windows: number;
      ignored_out_of_order: number;
    };
    expect(nextBody.updated_windows).toBe(1);
    expect(nextBody.ignored_out_of_order).toBe(0);

    const winAfterNext = h.db.sqlite
      .prepare(
        `SELECT remaining_pct, accounting_started_at FROM quota_windows
         WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '7d'`,
      )
      .get() as { remaining_pct: number; accounting_started_at: string };
    expect(winAfterNext.remaining_pct).toBeCloseTo(91.2, 2);
    expect(winAfterNext.accounting_started_at).toBe('2026-12-14T10:40:02Z');
  });

  it('self-heals pre-existing cal4/quota_windows cycle_start_at collision against active unfinalized 7D tail while still rejecting late finalized anchors', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Seed the exact pre-fix corrupted state where cal4.cycle_start_at and quota_windows.accounting_started_at
    // collided at 10:40:01Z with a closed & finalized fake cycle while the active tail starts at 10:40:02Z.
    const corruptedLedger: Pool7dCycleLedger = {
      version: 1,
      rev: 5,
      pools: {
        gemini: [
          {
            start_at: '2026-12-14T02:07:13Z',
            scheduled_end_at: '2026-12-21T02:07:13Z',
            ended_at: '2026-12-14T10:40:01Z',
            end_reason: 'early_reset',
            accounting_start_at: '2026-12-14T02:07:13Z',
            cal_cycle_start_at: '2026-12-14T02:07:13Z',
            cal_finalized: true,
          },
          {
            start_at: '2026-12-14T10:40:01Z',
            scheduled_end_at: '2026-12-21T10:40:01Z',
            ended_at: '2026-12-14T10:40:02Z',
            end_reason: 'early_reset',
            accounting_start_at: '2026-12-14T10:40:01Z',
            cal_cycle_start_at: '2026-12-14T10:40:01Z',
            cal_finalized: true,
          },
          {
            start_at: '2026-12-14T10:40:02Z',
            scheduled_end_at: '2026-12-21T02:07:13Z',
            ended_at: null,
            end_reason: 'active',
          },
        ],
        '3p': [
          {
            start_at: '2026-12-07T11:20:20Z',
            scheduled_end_at: '2026-12-14T11:20:20Z',
            ended_at: '2026-12-14T11:20:20Z',
            end_reason: 'expired',
            accounting_start_at: '2026-12-07T11:20:20Z',
            cal_cycle_start_at: '2026-12-07T11:20:20Z',
            cal_finalized: true,
          },
        ],
      },
    };

    h.db.sqlite
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', ?, ?, '2026-12-14T10:40:02Z')
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(CYCLE_HISTORY_7D_KEY, JSON.stringify(corruptedLedger));

    h.db.sqlite
      .prepare(
        `UPDATE quota_windows
         SET remaining_pct = 93.76, reset_at = '2026-12-21T02:07:13Z',
             accounting_started_at = '2026-12-14T10:40:01Z', source = 't3_cache',
             observed_at = '2026-12-14T10:40:01Z', updated_at = '2026-12-14T10:40:01Z'
         WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '7d'`,
      )
      .run();

    h.db.sqlite
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'cal4:gemini:7d', ?, '2026-12-14T10:40:02Z')
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(
        JSON.stringify({
          version: 4,
          rev: 4,
          cycle_start_at: '2026-12-14T10:40:01Z',
          cycle_end_at: '2026-12-21T02:07:13Z',
          is_full_cycle: false,
          trust_start_at: null,
          p_trust_pct: null,
          trust_start_by_device: {},
          device_anchors: {
            [aliceDeviceId]: {
              remaining_pct: 93.76,
              reset_at: '2026-12-21T02:07:13Z',
              observed_at_ms: Date.parse('2026-12-14T10:40:01Z'),
              source: 't3_cache',
            },
          },
          median_ring: [
            { observed_at_ms: Date.parse('2026-12-14T10:40:01Z'), remaining_pct: 93.76 },
          ],
          last_calibrated_step: 0,
          last_sample: null,
          drop_alert: null,
          prev_final_cap_usd: null,
          last_eval_at_ms: null,
          fin_token: null,
        }),
      );

    // Also insert a finalized cap_cycles row at the colliding 10:40:01Z key to verify self-heal runs before cap_cycles guard
    h.db.sqlite
      .prepare(
        `INSERT INTO cap_cycles (
           group_id, pool_id, window_type, cycle_start_at, cycle_end_at,
           prior_cap_usd, prior_rel_sd, prior_source, cap_usd, rel_sd,
           u_post_usd, p_post_pct, pre_trust_gap_pct, finalized_at, updated_at
         ) VALUES (
           'home-ultra', 'gemini', '7d', '2026-12-14T10:40:01Z', '2026-12-14T10:40:02Z',
           2400, 0.15, 'preset', 2400, 0.15, 0, 0, 0, '2026-12-14T10:40:02Z', '2026-12-14T10:40:02Z'
         )`,
      )
      .run();

    // 1. Incoming anchor for the active Gemini 7D cycle self-heals to 10:40:02Z and updates remaining_pct
    h.setNowMs(Date.parse('2026-12-14T10:45:00Z'));
    const healRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: '2026-12-14T10:45:00Z',
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 89.4,
            reset_at: '2026-12-21T02:07:13Z',
            observed_at: '2026-12-14T10:45:00Z',
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(healRes.status).toBe(200);
    const healBody = (await healRes.json()) as {
      updated_windows: number;
      ignored_out_of_order: number;
    };
    expect(healBody.updated_windows).toBe(1);
    expect(healBody.ignored_out_of_order).toBe(0);

    const healedWin = h.db.sqlite
      .prepare(
        `SELECT remaining_pct, accounting_started_at FROM quota_windows
         WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '7d'`,
      )
      .get() as { remaining_pct: number; accounting_started_at: string };
    expect(healedWin.remaining_pct).toBeCloseTo(89.4, 2);
    expect(healedWin.accounting_started_at).toBe('2026-12-14T10:40:02Z');

    const healedCal = JSON.parse(
      (
        h.db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'cal4:gemini:7d'`,
          )
          .get() as { value_json: string }
      ).value_json,
    ) as { cycle_start_at: string | null };
    expect(healedCal.cycle_start_at).toBe('2026-12-14T10:40:02Z');

    // 2. Genuine late anchor belonging to closed & finalized 3P 7D cycle is STILL rejected
    h.db.sqlite
      .prepare(
        `UPDATE quota_windows
         SET remaining_pct = 40, reset_at = '2026-12-14T11:20:20Z',
             accounting_started_at = '2026-12-07T11:20:20Z', source = 't3_cache',
             observed_at = '2026-12-14T11:19:00Z', updated_at = '2026-12-14T11:19:00Z'
         WHERE group_id = 'home-ultra' AND pool_id = '3p' AND window_type = '7d'`,
      )
      .run();

    h.setNowMs(Date.parse('2026-12-14T11:25:00Z'));
    const late3pRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: '2026-12-14T11:25:00Z',
        anchors: [
          {
            pool_id: '3p',
            window_type: '7d',
            remaining_pct: 38,
            reset_at: '2026-12-14T11:20:20Z',
            observed_at: '2026-12-14T11:25:00Z',
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(late3pRes.status).toBe(200);
    const late3pBody = (await late3pRes.json()) as {
      updated_windows: number;
      ignored_out_of_order: number;
    };
    expect(late3pBody.updated_windows).toBe(0);
    expect(late3pBody.ignored_out_of_order).toBe(1);
  });
});
