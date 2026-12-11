import {
  BreakdownCycleSchema,
  RecentEventsResponseSchema,
  type BreakdownResponse,
  type NotificationEvent,
  type RecentEventItem,
  type RecentEventsResponse,
} from '@agy-fairshare/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultGroupConfig, toUtcIso } from '../src/defaults.js';
import { buildBumpStateVersionStatements } from '../src/state.js';
import {
  ADMIN_TOKEN,
  createServerTestHarness,
  HOME_PREFIX,
  insertTestSegment,
  makeEventId,
  makeTestUsageEvent,
  SAME_ORIGIN_HEADERS,
  type ServerTestHarness,
} from './test-helpers.js';

describe('7D-Cycle Breakdown, Period-over-Period Comparison & Cursor-Paginated Recent Events API', () => {
  let h: ServerTestHarness;

  beforeEach(() => {
    h = createServerTestHarness({ nowIso: '2026-12-08T18:00:00Z' });
  });

  afterEach(() => {
    h.close();
  });

  async function loginMemberWeb(webToken: string): Promise<string> {
    const res = await h.req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: webToken }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    return setCookie.split(';')[0];
  }

  function insertUsageEventRow(opts: {
    groupId?: string;
    eventId: string;
    userId: string;
    deviceId: string;
    os?: 'macos' | 'windows' | 'linux';
    clientApp?: 'antigravity-app' | 'antigravity-ide' | 'antigravity-cli' | 't3-code' | 'acp-other';
    model: string;
    poolId: 'gemini' | '3p';
    inputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    outputTokens?: number;
    apiUsd: number;
    quotaMultiplier: number;
    quotaUsd: number;
    eventTs: string;
  }) {
    insertTestSegment(h.db, {
      groupId: opts.groupId ?? 'home-ultra',
      userId: opts.userId,
      deviceId: opts.deviceId,
      os: opts.os ?? 'macos',
      ingestedAt: toUtcIso(h.getNowMs()),
      events: [
        {
          eventId: opts.eventId,
          eventTs: opts.eventTs,
          clientApp: opts.clientApp ?? 't3-code',
          model: opts.model,
          poolId: opts.poolId,
          inputTokens: opts.inputTokens ?? 1000,
          cacheReadTokens: opts.cacheReadTokens ?? 0,
          cacheCreationTokens: opts.cacheCreationTokens ?? 0,
          outputTokens: opts.outputTokens ?? 500,
          apiUsd: opts.apiUsd,
          quotaMultiplier: opts.quotaMultiplier,
          quotaUsd: opts.quotaUsd,
        },
      ],
    });
  }

  it('supports 7D cycle pagination (cycle=0,-1,-2), Day 1..7 alignment on non-hour-aligned reset_at, user_id in daily[], same_pace & full_cycle comparison, and rollover non-double-counting', async () => {
    expect(BreakdownCycleSchema.safeParse(0).success).toBe(true);
    expect(BreakdownCycleSchema.safeParse(-12).success).toBe(true);
    expect(BreakdownCycleSchema.safeParse(1).success).toBe(false);
    expect(BreakdownCycleSchema.safeParse(-13).success).toBe(false);

    const { aliceDeviceId, bobEnrollCode } = await h.seedGroupWithMembers('home-ultra');
    const bobEnroll = await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnrollCode,
        device_id: 'home-ultra-bob-mac',
        os: 'macos',
        agent_version: '2.1.0',
      }),
    });
    expect(bobEnroll.status).toBe(200);

    // Now = 2026-12-08T18:00:00Z
    // Set both pools 7d reset_at = 2026-12-13T14:23:10Z (non-hour-aligned!)
    // -> cycle=0:  [2026-12-06T14:23:10Z, 2026-12-13T14:23:10Z), elapsed = 2d 3h 36m 50s = 185810s
    // -> cycle=-1: [2026-11-29T14:23:10Z, 2026-12-06T14:23:10Z)
    //    same_pace window for cycle=0: [2026-11-29T14:23:10Z, 2026-12-01T18:00:00Z)
    // -> cycle=-2: [2026-11-22T14:23:10Z, 2026-11-29T14:23:10Z)
    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = '2026-12-13T14:23:10Z', observed_at = '2026-12-08T17:00:00Z'
         WHERE group_id = 'home-ultra' AND window_type = '7d'`,
      )
      .run();

    // --- Cycle 0 events ---
    // Exact rollover second (2026-12-06T14:23:10Z) -> belongs ONLY to cycle=0 Day 1 (NEVER cycle=-1!)
    insertUsageEventRow({
      eventId: makeEventId(1),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 3.0,
      quotaMultiplier: 1.0,
      quotaUsd: 3.0,
      eventTs: '2026-12-06T14:23:10Z', // Cycle 0 Day 1 start
    });
    // Cross-day boundary UTC hour 2026-12-07T14:00:00Z: 14:23:09Z -> Day 1, 14:23:10Z -> Day 2
    insertUsageEventRow({
      eventId: makeEventId(2),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 2.0,
      quotaMultiplier: 1.0,
      quotaUsd: 2.0,
      eventTs: '2026-12-07T14:23:09Z', // Cycle 0 Day 1 last second
    });
    insertUsageEventRow({
      eventId: makeEventId(3),
      userId: 'bob',
      deviceId: 'home-ultra-bob-mac',
      model: 'claude-sonnet-5-5',
      poolId: '3p',
      apiUsd: 6.0,
      quotaMultiplier: 1.0,
      quotaUsd: 6.0,
      eventTs: '2026-12-07T14:23:10Z', // Cycle 0 Day 2 first second
    });
    insertUsageEventRow({
      eventId: makeEventId(4),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-hydrogen',
      poolId: 'gemini',
      apiUsd: 4.0,
      quotaMultiplier: 1.0,
      quotaUsd: 4.0,
      eventTs: '2026-12-08T16:00:00Z', // Cycle 0 Day 3
    });

    // --- Cycle -1 events ---
    // Inside same_pace window (< 2026-12-01T18:00:00Z): Day 2
    insertUsageEventRow({
      eventId: makeEventId(11),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 5.0,
      quotaMultiplier: 1.0,
      quotaUsd: 5.0,
      eventTs: '2026-11-30T15:00:00Z', // Cycle -1 Day 2 (inside same_pace!)
    });
    // Outside same_pace window (>= 2026-12-01T18:00:00Z) but inside full cycle -1: Day 6
    insertUsageEventRow({
      eventId: makeEventId(12),
      userId: 'bob',
      deviceId: 'home-ultra-bob-mac',
      model: 'claude-sonnet-5-5',
      poolId: '3p',
      apiUsd: 12.0,
      quotaMultiplier: 1.0,
      quotaUsd: 12.0,
      eventTs: '2026-12-04T20:00:00Z', // Cycle -1 Day 6 (only in full_items & prev daily!)
    });
    // 1 second before rollover (2026-12-06T14:23:09Z) -> belongs to cycle=-1 Day 7
    insertUsageEventRow({
      eventId: makeEventId(13),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 1.5,
      quotaMultiplier: 1.0,
      quotaUsd: 1.5,
      eventTs: '2026-12-06T14:23:09Z', // Cycle -1 Day 7 last second
    });

    // --- Cycle -2 events ---
    insertUsageEventRow({
      eventId: makeEventId(21),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-carbon',
      poolId: 'gemini',
      apiUsd: 3.0,
      quotaMultiplier: 3.0,
      quotaUsd: 9.0,
      eventTs: '2026-11-25T10:00:00Z', // Cycle -2 Day 3
    });

    // 400 validation for invalid cycle values
    for (const bad of ['1', '-13', 'abc', '', '0.5', '-0']) {
      expect(
        (
          await h.req(`/v1/breakdown?group_id=home-ultra&cycle=${encodeURIComponent(bad)}`, {
            bearer: ADMIN_TOKEN,
          })
        ).status,
        `Expected 400 for cycle=${bad}`,
      ).toBe(400);
    }

    // 1. Default omitted cycle -> cycle=0 with same_pace comparison
    const c0Res = await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(c0Res.status).toBe(200);
    const c0 = (await c0Res.json()) as BreakdownResponse;
    expect(c0.cycle).toBe(0);
    expect(c0.min_cycle).toBe(-2);
    expect(c0.retention_days).toBe(30);
    expect(c0.window_start).toBe('2026-12-06T14:23:10Z');
    expect(c0.window_end).toBe('2026-12-08T18:00:00Z');
    expect(c0.cycle_end).toBe('2026-12-13T14:23:10Z');
    expect(c0.elapsed_seconds).toBe(185_810);
    expect(c0.duration_seconds).toBe(604_800);
    expect(c0.pools.gemini.cycle_start).toBe('2026-12-06T14:23:10Z');
    expect(c0.pools.gemini.cycle_end).toBe('2026-12-13T14:23:10Z');

    // Cycle 0 items: alice neon ($5 = $3 + $2), alice hydrogen ($4), bob claude ($6)
    expect(
      c0.items.find((i) => i.user_id === 'alice' && i.model === 'gemini-4-neon')?.quota_usd,
    ).toBeCloseTo(5.0, 2);
    expect(
      c0.items.find((i) => i.user_id === 'alice' && i.model === 'gemini-4-hydrogen')?.quota_usd,
    ).toBeCloseTo(4.0, 2);
    expect(
      c0.items.find((i) => i.user_id === 'bob' && i.model === 'claude-sonnet-5-5')?.quota_usd,
    ).toBeCloseTo(6.0, 2);

    // Cycle 0 daily[] has Day 1, Day 2, Day 3 with exact slot_start/slot_end & user_id!
    expect(c0.daily).toEqual([
      expect.objectContaining({
        day_index: 1,
        slot_start: '2026-12-06T14:23:10Z',
        slot_end: '2026-12-07T14:23:10Z',
        pool_id: 'gemini',
        user_id: 'alice',
        quota_usd: 5.0,
      }),
      expect.objectContaining({
        day_index: 2,
        slot_start: '2026-12-07T14:23:10Z',
        slot_end: '2026-12-08T14:23:10Z',
        pool_id: '3p',
        user_id: 'bob',
        quota_usd: 6.0,
      }),
      expect.objectContaining({
        day_index: 3,
        slot_start: '2026-12-08T14:23:10Z',
        slot_end: '2026-12-09T14:23:10Z',
        pool_id: 'gemini',
        user_id: 'alice',
        quota_usd: 4.0,
      }),
    ]);

    // Cycle 0 comparison: mode='same_pace', items has ONLY $5 (alice before 2026-12-01T18:00:00Z),
    // full_items has ALL $18.50 of cycle -1, daily has full Day 2, Day 6, Day 7!
    expect(c0.comparison).not.toBeNull();
    expect(c0.comparison!.cycle).toBe(-1);
    expect(c0.comparison!.mode).toBe('same_pace');
    expect(c0.comparison!.window_start).toBe('2026-11-29T14:23:10Z');
    expect(c0.comparison!.window_end).toBe('2026-12-01T18:00:00Z');
    expect(c0.comparison!.items).toHaveLength(1);
    expect(c0.comparison!.items[0]!.quota_usd).toBeCloseTo(5.0, 2);
    const fullSum = (c0.comparison!.full_items ?? []).reduce((acc, i) => acc + i.quota_usd, 0);
    expect(fullSum).toBeCloseTo(18.5, 2);
    expect(c0.comparison!.daily).toEqual([
      expect.objectContaining({
        day_index: 2,
        pool_id: 'gemini',
        user_id: 'alice',
        quota_usd: 5.0,
      }),
      expect.objectContaining({ day_index: 6, pool_id: '3p', user_id: 'bob', quota_usd: 12.0 }),
      expect.objectContaining({
        day_index: 7,
        pool_id: 'gemini',
        user_id: 'alice',
        quota_usd: 1.5,
      }),
    ]);

    // 2. Cycle -1: full_cycle comparison against Cycle -2, no full_items, rollover-second event NOT double-counted!
    const c1Res = await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', {
      bearer: ADMIN_TOKEN,
    });
    expect(c1Res.status).toBe(200);
    const c1 = (await c1Res.json()) as BreakdownResponse;
    expect(c1.cycle).toBe(-1);
    expect(c1.window_start).toBe('2026-11-29T14:23:10Z');
    expect(c1.window_end).toBe('2026-12-06T14:23:10Z');
    expect(c1.elapsed_seconds).toBe(604_800);
    const c1Total = c1.items.reduce((acc, i) => acc + i.quota_usd, 0);
    expect(c1Total).toBeCloseTo(18.5, 2); // Excludes 2026-12-06T14:23:10Z ($3)!
    expect(c1.comparison).not.toBeNull();
    expect(c1.comparison!.cycle).toBe(-2);
    expect(c1.comparison!.mode).toBe('full_cycle');
    expect(c1.comparison!.full_items).toBeUndefined();
    expect(c1.comparison!.items).toHaveLength(1);
    expect(c1.comparison!.items[0]!.quota_usd).toBeCloseTo(9.0, 2);
    expect(c1.comparison!.daily).toEqual([
      expect.objectContaining({
        day_index: 3,
        pool_id: 'gemini',
        user_id: 'alice',
        quota_usd: 9.0,
      }),
    ]);

    // 3. Cycle -2
    const c2Res = await h.req('/v1/breakdown?group_id=home-ultra&cycle=-2', {
      bearer: ADMIN_TOKEN,
    });
    expect(c2Res.status).toBe(200);
    const c2 = (await c2Res.json()) as BreakdownResponse;
    expect(c2.cycle).toBe(-2);
    expect(c2.items.reduce((acc, i) => acc + i.quota_usd, 0)).toBeCloseTo(9.0, 2);

    // 4. At min_cycle (-2) or below (clamped from -6 to -2): comparison is null!
    const cMinRes = await h.req('/v1/breakdown?group_id=home-ultra&cycle=-6', {
      bearer: ADMIN_TOKEN,
    });
    expect(cMinRes.status).toBe(200);
    const cMin = (await cMinRes.json()) as BreakdownResponse;
    expect(cMin.cycle).toBe(-2);
    expect(cMin.min_cycle).toBe(-2);
    expect(cMin.comparison).toBeNull();

    // Repeated out-of-range clamped cycle request hits breakdown_cache:c-6 instead of recomputing
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-6')).toBe(true);
    h.advanceNowMs(5_000);
    const cMinCachedRes = await h.req('/v1/breakdown?group_id=home-ultra&cycle=-6', {
      bearer: ADMIN_TOKEN,
    });
    expect(cMinCachedRes.status).toBe(200);
    const cMinCached = (await cMinCachedRes.json()) as BreakdownResponse;
    expect(cMinCached.computed_at).toBe(cMin.computed_at);
    expect(cMinCached.cycle).toBe(-2);

    // Verify per-cycle cache keys exist in config_kv
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-1')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-2')).toBe(true);

    // Explicit buildBumpStateVersionStatements(..., 'all') clears ALL breakdown_cache:c* keys
    await h.db.batch(
      buildBumpStateVersionStatements(h.db, 'home-ultra', toUtcIso(h.getNowMs()), 'all'),
    );
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-1')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-2')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-6')).toBe(false);
  });

  it('includes +120s clock-skew events ingested at now+60s immediately in GET /v1/breakdown?cycle=0 and GET /v1/events/recent?cycle=0 without poisoning cache', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();
    const skewedTs = toUtcIso(nowMs + 60_000); // +60s within +120s ingest skew tolerance
    const normalTs = toUtcIso(nowMs - 30_000);

    // Warm breakdown_cache:c0 BEFORE ingest
    const beforeBd = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(beforeBd.items).toHaveLength(0);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);

    // Live ingest with one normal event and one +60s clock-skewed event
    const ingRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: skewedTs,
        logs_flushed_until: skewedTs,
        agent_version: '2.1.0',
        is_backfill: false,
        events: [
          makeTestUsageEvent(101, 'gemini-4-neon', 1000, normalTs),
          makeTestUsageEvent(102, 'gemini-4-hydrogen', 2000, skewedTs),
        ],
      }),
    });
    expect(ingRes.status).toBe(200);
    const ingBody = (await ingRes.json()) as { accepted_count: number };
    expect(ingBody.accepted_count).toBe(2);

    // Live ingest bumped state_version -> breakdown_cache:c0 IMMEDIATELY recomputes & includes the +60s event!
    const bdRes = await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN });
    expect(bdRes.status).toBe(200);
    const bd = (await bdRes.json()) as BreakdownResponse;
    expect(bd.state_version).toBeGreaterThan(beforeBd.state_version);
    expect(bd.window_end).toBe(toUtcIso(nowMs)); // Reported window_end stays nowIso!
    expect(bd.items.map((i) => i.model).sort()).toEqual(['gemini-4-hydrogen', 'gemini-4-neon']);
    expect(bd.daily.every((d) => d.day_index >= 1 && d.day_index <= 7)).toBe(true);

    // GET /v1/events/recent?cycle=0 ALSO sees the +60s event AND cursor pagination across it works!
    const p1Res = await h.req('/v1/events/recent?group_id=home-ultra&cycle=0&limit=1', {
      bearer: ADMIN_TOKEN,
    });
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as RecentEventsResponse;
    expect(p1.window_end).toBe(toUtcIso(nowMs));
    expect(p1.events).toHaveLength(1);
    expect(p1.events[0]!.event_ts).toBe(skewedTs);
    expect(p1.has_more).toBe(true);
    expect(p1.next_cursor).toBeTruthy();

    const p2Res = await h.req(
      `/v1/events/recent?group_id=home-ultra&cycle=0&limit=1&cursor=${encodeURIComponent(p1.next_cursor!)}`,
      { bearer: ADMIN_TOKEN },
    );
    expect(p2Res.status).toBe(200);
    const p2 = (await p2Res.json()) as RecentEventsResponse;
    expect(p2.events).toHaveLength(1);
    expect(p2.events[0]!.event_ts).toBe(normalTs);
    expect(p2.has_more).toBe(false);
  });

  it('POST /v1/enroll immediately bumps state_version and invalidates state_cache', async () => {
    const { bobEnrollCode } = await h.seedGroupWithMembers('home-ultra');

    // Warm state_cache before Bob enrolls any device
    const s1Res = await h.req('/v1/state?group_id=home-ultra&user_id=alice', {
      bearer: ADMIN_TOKEN,
    });
    expect(s1Res.status).toBe(200);
    const s1 = (await s1Res.json()) as {
      state_version: number;
      members_online: Array<{ user_id: string; last_seen_at: string | null }>;
    };
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(true);
    expect(s1.members_online.find((m) => m.user_id === 'bob')?.last_seen_at).toBeNull();

    // Bob enrolls a device -> MUST immediately bump state_version and delete state_cache
    h.advanceNowMs(5_000);
    const enrollRes = await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnrollCode,
        device_id: 'home-ultra-bob-laptop',
        os: 'macos',
        agent_version: '2.1.0',
      }),
    });
    expect(enrollRes.status).toBe(200);
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(false);

    // Next /v1/state immediately sees higher state_version and Bob's newly enrolled device online!
    const s2Res = await h.req('/v1/state?group_id=home-ultra&user_id=alice', {
      bearer: ADMIN_TOKEN,
    });
    expect(s2Res.status).toBe(200);
    const s2 = (await s2Res.json()) as {
      state_version: number;
      members_online: Array<{ user_id: string; last_seen_at: string | null }>;
    };
    expect(s2.state_version).toBeGreaterThan(s1.state_version);
    expect(s2.members_online.find((m) => m.user_id === 'bob')?.last_seen_at).toBe(
      toUtcIso(h.getNowMs()),
    );
  });

  it('live POST /v1/ingest invalidates breakdown_cache:c0 via state_version while keeping historical breakdown_cache:c-1 cached until backfill', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Seed one historical event in cycle -1 so min_cycle <= -1
    insertUsageEventRow({
      eventId: makeEventId(499),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 1.0,
      quotaMultiplier: 1.0,
      quotaUsd: 1.0,
      eventTs: toUtcIso(h.getNowMs() - 10 * 86400_000),
    });

    // Warm cycle=0 and cycle=-1
    const c0Warm = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    const c1Warm = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-1')).toBe(true);

    // Live ingest bumps state_version -> cycle=0 recomputes immediately, cycle=-1 hits 3600s cache!
    const t1 = h.advanceNowMs(10_000);
    expect(
      (
        await h.req('/v1/ingest', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            client_sent_at: toUtcIso(t1),
            logs_flushed_until: toUtcIso(t1),
            agent_version: '2.1.0',
            is_backfill: false,
            events: [makeTestUsageEvent(501, 'gemini-4-neon', 20_000, toUtcIso(t1 - 2000))],
          }),
        })
      ).status,
    ).toBe(200);

    const c0AfterLive = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c0AfterLive.state_version).toBeGreaterThan(c0Warm.state_version);
    expect(c0AfterLive.items).toHaveLength(1);

    const c1AfterLive = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c1AfterLive.computed_at).toBe(c1Warm.computed_at);

    // Backfill ingest invalidates ALL breakdown_cache:c* keys including cycle=-1
    const t2 = h.advanceNowMs(10_000);
    expect(
      (
        await h.req('/v1/ingest', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            client_sent_at: toUtcIso(t2),
            logs_flushed_until: toUtcIso(t2),
            agent_version: '2.1.0',
            is_backfill: true,
            backfill_id: 'bf_invalidate_all_cycles',
            events: [
              makeTestUsageEvent(502, 'gemini-4-neon', 20_000, toUtcIso(t2 - 9 * 86400_000)),
            ],
          }),
        })
      ).status,
    ).toBe(200);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-1')).toBe(false);
  });

  it('paginates GET /v1/events/recent across 65 events with identical-timestamp tie-breaking, filters, cycle=-1 half-open exclusion, auth rules, and validation', async () => {
    const { bobWebToken, aliceDeviceToken, aliceDeviceId, bobEnrollCode } =
      await h.seedGroupWithMembers('home-ultra');
    await h.seedGroupWithMembers('other-group', 'pro_1x');

    // Enroll Bob's Linux device so we verify per-device OS mapping
    const bobEnrollRes = await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnrollCode,
        device_id: 'home-ultra-bob-linux',
        os: 'linux',
        agent_version: '2.1.0',
      }),
    });
    expect(bobEnrollRes.status).toBe(200);

    // Seed 65 events in home-ultra (all within current 7D cycle):
    // - 53 distinct timestamps (1 min apart)
    // - 12 events sharing IDENTICAL timestamp right across the page-1/page-2 boundary (indices 20..31!)
    const baseMs = h.getNowMs() - 60_000;
    const expectedIdsDesc: string[] = [];
    const seededRows: Array<{
      eventId: string;
      eventTs: string;
      userId: string;
      deviceId: string;
      poolId: 'gemini' | '3p';
      model: string;
      apiUsd: number;
      quotaMultiplier: number;
      quotaUsd: number;
    }> = [];

    for (let i = 0; i < 65; i++) {
      const tsOffsetSec = i >= 20 && i <= 31 ? 25 * 60 : i * 60;
      const eventTs = toUtcIso(baseMs - tsOffsetSec * 1000);
      const eventId = makeEventId(1000 + ((i * 37) % 100));
      const isBob = i % 3 === 0;
      const is3p = i % 4 === 0;
      const model = is3p ? 'claude-sonnet-5-5' : i % 2 === 0 ? 'gemini-4-carbon' : 'gemini-4-neon';
      const quotaMultiplier = model === 'gemini-4-carbon' ? 3.0 : 1.0;
      const apiUsd = 0.0025 * (i + 1);
      const quotaUsd = apiUsd * quotaMultiplier;

      seededRows.push({
        eventId,
        eventTs,
        userId: isBob ? 'bob' : 'alice',
        deviceId: isBob ? 'home-ultra-bob-linux' : aliceDeviceId,
        poolId: is3p ? '3p' : 'gemini',
        model,
        apiUsd,
        quotaMultiplier,
        quotaUsd,
      });

      insertUsageEventRow({
        eventId,
        userId: isBob ? 'bob' : 'alice',
        deviceId: isBob ? 'home-ultra-bob-linux' : aliceDeviceId,
        os: isBob ? 'linux' : 'macos',
        poolId: is3p ? '3p' : 'gemini',
        model,
        apiUsd,
        quotaMultiplier,
        quotaUsd,
        eventTs,
      });
    }

    seededRows.sort((a, b) =>
      a.eventTs === b.eventTs
        ? b.eventId.localeCompare(a.eventId)
        : b.eventTs.localeCompare(a.eventTs),
    );
    for (const r of seededRows) expectedIdsDesc.push(r.eventId);

    // 1. Unauthorized -> 401
    expect((await h.req('/v1/events/recent?group_id=home-ultra')).status).toBe(401);

    // 2. Cross-group member/device access -> 403
    expect(
      (await h.req('/v1/events/recent?group_id=other-group', { bearer: aliceDeviceToken })).status,
    ).toBe(403);

    // 3. Validation errors -> 400
    for (const badQuery of [
      'cycle=1',
      'cycle=-13',
      'cycle=abc',
      'limit=0',
      'limit=101',
      'limit=abc',
      'limit=10.5',
      'pool_id=openai',
      'user_id=',
      'cursor=not-valid-base64!!!',
      `cursor=${Buffer.from('{"event_ts":"bad","event_id":"123"}').toString('base64url')}`,
      `cursor=${Buffer.from('{"event_ts":"2026-12-08T17:00:00Z","event_id":"123"}').toString('base64url')}`,
      `cursor=${Buffer.from('{"group_id":"home-ultra","cycle":0,"user_id":null,"pool_id":null,"window_start":"2026-12-08T18:00:00Z","window_end":"2026-12-08T17:00:00Z","query_end":"2026-12-08T17:00:00Z","end_inclusive":true,"bucket_hour":"2026-12-08T17:00:00Z","event_ts":"2026-12-08T17:00:00Z","event_id":"123"}').toString('base64url')}`,
      `cursor=${Buffer.from('{"group_id":"home-ultra","cycle":-1,"user_id":null,"pool_id":null,"window_start":"2026-11-24T18:00:00Z","window_end":"2026-12-01T18:00:00Z","query_end":"2026-12-01T18:00:00Z","end_inclusive":false,"bucket_hour":"2026-11-30T17:00:00Z","event_ts":"2026-11-30T17:00:00Z","event_id":"123"}').toString('base64url')}&cycle=0`,
    ]) {
      const badRes = await h.req(`/v1/events/recent?group_id=home-ultra&${badQuery}`, {
        bearer: ADMIN_TOKEN,
      });
      expect(badRes.status, `Expected 400 for ${badQuery}`).toBe(400);
    }

    // 4. Paginate through all 65 events with limit=25 using Bob's non-admin web session!
    const bobCookie = await loginMemberWeb(bobWebToken);
    const collected: RecentEventItem[] = [];
    let cursor: string | null = null;
    const pageCounts: number[] = [];

    for (let page = 0; page < 5; page++) {
      const url = cursor
        ? `/v1/events/recent?group_id=home-ultra&cycle=0&limit=25&cursor=${encodeURIComponent(cursor)}`
        : '/v1/events/recent?group_id=home-ultra&cycle=0&limit=25';
      const res = await h.req(url, { cookie: bobCookie });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');

      const body = (await res.json()) as RecentEventsResponse;
      expect(RecentEventsResponseSchema.safeParse(body).success).toBe(true);
      expect(body.group_id).toBe('home-ultra');
      expect(body.cycle).toBe(0);

      collected.push(...body.events);
      pageCounts.push(body.events.length);

      if (page < 2) {
        expect(body.has_more).toBe(true);
        expect(body.next_cursor).toBeTruthy();
        cursor = body.next_cursor;
      } else {
        expect(body.has_more).toBe(false);
        expect(body.next_cursor).toBeNull();
        break;
      }
    }

    expect(pageCounts).toEqual([25, 25, 15]);
    expect(collected).toHaveLength(65);
    expect(collected.map((e) => e.event_id)).toEqual(expectedIdsDesc);
    expect(new Set(collected.map((e) => e.event_id)).size).toBe(65);

    const bobSample = collected.find((e) => e.user_id === 'bob')!;
    expect(bobSample.display_name).toBe('Bob');
    expect(bobSample.os).toBe('linux');

    const carbonSample = collected.find((e) => e.model === 'gemini-4-carbon')!;
    expect(carbonSample.quota_multiplier).toBe(3);

    // 5. Filter by user_id + pool_id + device bearer access
    const filteredRes = await h.req('/v1/events/recent?user_id=bob&pool_id=3p&limit=100', {
      bearer: aliceDeviceToken,
    });
    expect(filteredRes.status).toBe(200);
    const filtered = (await filteredRes.json()) as RecentEventsResponse;
    expect(filtered.cycle).toBe(0);
    const expectedBob3p = seededRows.filter((r) => r.userId === 'bob' && r.poolId === '3p');
    expect(filtered.events).toHaveLength(expectedBob3p.length);
    expect(filtered.events.every((e) => e.user_id === 'bob' && e.pool_id === '3p')).toBe(true);
    expect(filtered.has_more).toBe(false);
    expect(filtered.next_cursor).toBeNull();
  });

  it('freezes cycle window bounds inside GET /v1/events/recent cursor across cycle rollover', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Anchor 7D reset_at at 2026-12-08T16:00:00Z; query at 15:59:59Z (1s before rollover)
    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = '2026-12-08T16:00:00Z', observed_at = '2026-12-08T15:00:00Z'
         WHERE group_id = 'home-ultra' AND window_type = '7d'`,
      )
      .run();
    h.setNowMs(Date.parse('2026-12-08T15:59:59Z'));

    insertUsageEventRow({
      eventId: makeEventId(201),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 1,
      quotaMultiplier: 1,
      quotaUsd: 1,
      eventTs: '2026-12-08T15:59:58Z',
    });
    insertUsageEventRow({
      eventId: makeEventId(202),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 1,
      quotaMultiplier: 1,
      quotaUsd: 1,
      eventTs: '2026-12-08T15:30:00Z',
    });
    insertUsageEventRow({
      eventId: makeEventId(203),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 1,
      quotaMultiplier: 1,
      quotaUsd: 1,
      eventTs: '2026-12-08T15:00:00Z',
    });

    const p1Res = await h.req('/v1/events/recent?group_id=home-ultra&cycle=0&limit=2', {
      bearer: ADMIN_TOKEN,
    });
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as RecentEventsResponse;
    expect(p1.events.map((e) => e.event_id)).toEqual([makeEventId(201), makeEventId(202)]);
    expect(p1.has_more).toBe(true);
    expect(p1.window_start).toBe('2026-12-01T16:00:00Z');
    expect(p1.window_end).toBe('2026-12-08T15:59:59Z');

    // Advance clock past rollover (2026-12-08T16:00:05Z -> new cycle starts at 16:00:00Z)
    h.setNowMs(Date.parse('2026-12-08T16:00:05Z'));

    // Page 2 using next_cursor still freezes the original cycle bounds and returns event 203!
    const p2Res = await h.req(
      `/v1/events/recent?group_id=home-ultra&cycle=0&limit=2&cursor=${encodeURIComponent(p1.next_cursor!)}`,
      { bearer: ADMIN_TOKEN },
    );
    expect(p2Res.status).toBe(200);
    const p2 = (await p2Res.json()) as RecentEventsResponse;
    expect(p2.events.map((e) => e.event_id)).toEqual([makeEventId(203)]);
    expect(p2.has_more).toBe(false);
    expect(p2.window_start).toBe('2026-12-01T16:00:00Z');
    expect(p2.window_end).toBe('2026-12-08T15:59:59Z');
  });

  it('recomputes legacy breakdown_cache entries and formats pool_low alerts with countdown + UTC (zero group_timezone)', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();
    const nowIso = toUtcIso(nowMs);
    const futureValidUntil = toUtcIso(nowMs + 300_000);

    // Seed pre-upgrade breakdown_cache:c0 payload lacking cycle/min_cycle/pools
    const legacyPayload = {
      group_id: 'home-ultra',
      range: '7d',
      computed_at: nowIso,
      valid_until: futureValidUntil,
      items: [],
      daily: [],
      model_rates: { schema_version: '2.1.0', models: {} },
    };
    await h.db
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'breakdown_cache:c0', ?, ?)
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .bind(JSON.stringify(legacyPayload), nowIso)
      .run();

    const bdRes = await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', {
      bearer: ADMIN_TOKEN,
    });
    expect(bdRes.status).toBe(200);
    const bd = (await bdRes.json()) as BreakdownResponse;
    expect(bd.cycle).toBe(0);
    expect(bd.min_cycle).toBe(0);
    expect(bd.pools.gemini).toBeDefined();

    // Verify pool_low alert resetText uses countdown + compact UTC without group_timezone
    const cfg = createDefaultGroupConfig('Home Ultra', 'ultra_5x', 'home-ultra');
    cfg.notifiers.generic_webhook = {
      enabled: true,
      url_env: `${HOME_PREFIX}GENERIC_WEBHOOK_URL`,
    };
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

    const resetAt = '2026-12-10T08:50:00Z';
    const anchorRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: nowIso,
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 15,
            reset_at: resetAt,
            observed_at: nowIso,
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(anchorRes.status).toBe(200);
    expect(h.webhooks.length).toBeGreaterThanOrEqual(2);

    const genericHook = h.webhooks.find((w) => w.url.includes('generic'))!;
    const canonical = genericHook.body as NotificationEvent;
    expect(canonical.summary_markdown).toContain('后重置（2026-12-10 08:50 UTC）');
    expect(canonical.summary_markdown).toContain(`- Time (UTC): ${nowIso}`);
    expect(canonical.summary_markdown).not.toContain('Asia/Shanghai');

    const wecomHook = h.webhooks.find((w) => w.url.includes('wecom'))!;
    const wecomText = (wecomHook.body as { markdown: { content: string } }).markdown.content;
    expect(wecomText).toContain('后重置（2026-12-10 08:50 UTC）');
    expect(wecomText).toContain('时间（UTC）：2026-12-08 18:00 UTC');
  });

  it('P1 #2: GET /v1/events/recent enforces per-pool cycle bounds when both pools are selected and persists pool_bounds across cursor pages', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    // Now = 2026-12-08T18:00:00Z
    // Stagger the two pools' 7D cycles:
    // - gemini: reset_at = 2026-12-10T18:00:00Z
    //   -> cycle=0:  [2026-12-03T18:00:00Z, 2026-12-10T18:00:00Z)
    //   -> cycle=-1: [2026-11-26T18:00:00Z, 2026-12-03T18:00:00Z)
    // - 3p:     reset_at = 2026-12-14T18:00:00Z
    //   -> cycle=0:  [2026-12-07T18:00:00Z, 2026-12-14T18:00:00Z)
    //   -> cycle=-1: [2026-11-30T18:00:00Z, 2026-12-07T18:00:00Z)
    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = '2026-12-10T18:00:00Z', observed_at = '2026-12-08T17:00:00Z'
         WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '7d'`,
      )
      .run();
    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = '2026-12-14T18:00:00Z', observed_at = '2026-12-08T17:00:00Z'
         WHERE group_id = 'home-ultra' AND pool_id = '3p' AND window_type = '7d'`,
      )
      .run();

    // Events for cycle=0:
    // In-cycle 3p (2026-12-08T15:00:00Z >= 3p start 12-07T18:00Z)
    insertUsageEventRow({
      eventId: makeEventId(301),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'claude-sonnet-5-5',
      poolId: '3p',
      apiUsd: 1,
      quotaMultiplier: 1,
      quotaUsd: 1,
      eventTs: '2026-12-08T15:00:00Z',
    });
    // In-cycle gemini (2026-12-08T12:00:00Z >= gemini start 12-03T18:00Z)
    insertUsageEventRow({
      eventId: makeEventId(302),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 1,
      quotaMultiplier: 1,
      quotaUsd: 1,
      eventTs: '2026-12-08T12:00:00Z',
    });
    // OUT-OF-CYCLE 3p for cycle=0 (2026-12-05T12:00:00Z is inside gemini's cycle=0, BEFORE 3p's cycle=0 start!)
    // Also IN-CYCLE 3p for cycle=-1!
    insertUsageEventRow({
      eventId: makeEventId(303),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'claude-sonnet-5-5',
      poolId: '3p',
      apiUsd: 2,
      quotaMultiplier: 1,
      quotaUsd: 2,
      eventTs: '2026-12-05T12:00:00Z',
    });
    // In-cycle gemini for cycle=0 (2026-12-04T12:00:00Z >= gemini start 12-03T18:00Z)
    // Also OUT-OF-CYCLE gemini for cycle=-1 (>= gemini cycle=-1 end 12-03T18:00Z, inside 3p cycle=-1 envelope!)
    insertUsageEventRow({
      eventId: makeEventId(304),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 3,
      quotaMultiplier: 1,
      quotaUsd: 3,
      eventTs: '2026-12-04T12:00:00Z',
    });
    // In-cycle 3p for cycle=-1 (2026-12-01T10:00:00Z)
    insertUsageEventRow({
      eventId: makeEventId(305),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'claude-sonnet-5-5',
      poolId: '3p',
      apiUsd: 4,
      quotaMultiplier: 1,
      quotaUsd: 4,
      eventTs: '2026-12-01T10:00:00Z',
    });
    // In-cycle gemini for cycle=-1 (2026-11-28T10:00:00Z)
    // Also OUT-OF-CYCLE 3p if it were 3p — add a 3p event at 2026-11-28T09:00:00Z (< 3p cycle=-1 start 11-30T18:00Z)!
    insertUsageEventRow({
      eventId: makeEventId(306),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 5,
      quotaMultiplier: 1,
      quotaUsd: 5,
      eventTs: '2026-11-28T10:00:00Z',
    });
    insertUsageEventRow({
      eventId: makeEventId(307),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'claude-sonnet-5-5',
      poolId: '3p',
      apiUsd: 6,
      quotaMultiplier: 1,
      quotaUsd: 6,
      eventTs: '2026-11-28T09:00:00Z',
    });

    async function collectAllPages(query: string): Promise<string[]> {
      const ids: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const url = cursor
          ? `/v1/events/recent?group_id=home-ultra&${query}&limit=1&cursor=${encodeURIComponent(cursor)}`
          : `/v1/events/recent?group_id=home-ultra&${query}&limit=1`;
        const res = await h.req(url, { bearer: ADMIN_TOKEN });
        expect(res.status).toBe(200);
        const body = (await res.json()) as RecentEventsResponse;
        ids.push(...body.events.map((e) => e.event_id));
        if (!body.has_more) break;
        expect(body.next_cursor).toBeTruthy();
        cursor = body.next_cursor;
      }
      return ids;
    }

    // cycle=0 All-Pools paginated (limit=1) MUST NOT leak 303 (3p before 3p cycle start)!
    const c0All = await collectAllPages('cycle=0');
    const c0Gem = await collectAllPages('cycle=0&pool_id=gemini');
    const c03p = await collectAllPages('cycle=0&pool_id=3p');
    expect(c0All).toEqual([makeEventId(301), makeEventId(302), makeEventId(304)]);
    expect(c0Gem).toEqual([makeEventId(302), makeEventId(304)]);
    expect(c03p).toEqual([makeEventId(301)]);

    // cycle=-1 All-Pools paginated (limit=1) MUST NOT leak 304 (gemini >= gemini cycle=-1 end)
    // AND MUST NOT leak 307 (3p < 3p cycle=-1 start)!
    const c1All = await collectAllPages('cycle=-1');
    const c1Gem = await collectAllPages('cycle=-1&pool_id=gemini');
    const c13p = await collectAllPages('cycle=-1&pool_id=3p');
    expect(c1All).toEqual([makeEventId(303), makeEventId(305), makeEventId(306)]);
    expect(c1Gem).toEqual([makeEventId(306)]);
    expect(c13p).toEqual([makeEventId(303), makeEventId(305)]);

    // Tampered All-Pools cursor omitting pool_bounds must be rejected with 400
    const forgedCursor = Buffer.from(
      JSON.stringify({
        group_id: 'home-ultra',
        cycle: 0,
        user_id: null,
        pool_id: null,
        window_start: '2026-12-03T18:00:00Z',
        window_end: '2026-12-08T18:00:00Z',
        query_end: '2026-12-08T18:02:00Z',
        end_inclusive: true,
        bucket_hour: '2026-12-08T15:00:00Z',
        event_ts: '2026-12-08T15:00:00Z',
        event_id: makeEventId(301),
      }),
    ).toString('base64url');
    expect(
      (
        await h.req(
          `/v1/events/recent?group_id=home-ultra&cycle=0&cursor=${encodeURIComponent(forgedCursor)}`,
          { bearer: ADMIN_TOKEN },
        )
      ).status,
    ).toBe(400);
  });

  it('P1 #3: clamps +120s clock-skew queryEnd to half-open reset_at so boundary events are never double-counted across rollover', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const resetAt = '2026-12-08T18:00:00Z';
    const beforeRolloverMs = Date.parse('2026-12-08T17:59:30Z'); // 30s before reset_at
    const afterRolloverMs = Date.parse('2026-12-08T18:00:05Z'); // 5s after reset_at
    const lastSecBeforeReset = '2026-12-08T17:59:59Z'; // +29s skew, strictly < reset_at

    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = ?, observed_at = '2026-12-08T17:00:00Z'
         WHERE group_id = 'home-ultra' AND window_type = '7d'`,
      )
      .bind(resetAt)
      .run();
    h.setNowMs(beforeRolloverMs);

    // Ingest two clock-skewed events at reset_at - 1s and exact reset_at (both within +120s ingest skew)
    const ingRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: resetAt,
        logs_flushed_until: resetAt,
        agent_version: '2.1.0',
        is_backfill: false,
        events: [
          makeTestUsageEvent(401, 'gemini-4-neon', 10_000, lastSecBeforeReset),
          makeTestUsageEvent(402, 'gemini-4-hydrogen', 20_000, resetAt),
        ],
      }),
    });
    expect(ingRes.status).toBe(200);
    expect(((await ingRes.json()) as { accepted_count: number }).accepted_count).toBe(2);

    // Before rollover (17:59:30Z): cycle=0 MUST include 17:59:59Z (Day 7) and EXCLUDE exact reset_at (18:00:00Z)!
    const bdBefore = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(bdBefore.items.map((i) => i.model)).toEqual(['gemini-4-neon']);

    const evBefore = (await (
      await h.req('/v1/events/recent?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as RecentEventsResponse;
    expect(evBefore.events.map((e) => e.event_ts)).toEqual([lastSecBeforeReset]);

    // After rollover (18:00:05Z):
    // - new cycle=0 MUST include ONLY exact reset_at (18:00:00Z, Day 1)
    // - cycle=-1 MUST include ONLY 17:59:59Z (Day 7) and NEVER exact reset_at
    h.setNowMs(afterRolloverMs);
    const bdNewC0 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(bdNewC0.items.map((i) => i.model)).toEqual(['gemini-4-hydrogen']);

    const bdNewC1 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(bdNewC1.items.map((i) => i.model)).toEqual(['gemini-4-neon']);

    const evNewC0 = (await (
      await h.req('/v1/events/recent?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as RecentEventsResponse;
    expect(evNewC0.events.map((e) => e.event_ts)).toEqual([resetAt]);

    const evNewC1 = (await (
      await h.req('/v1/events/recent?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as RecentEventsResponse;
    expect(evNewC1.events.map((e) => e.event_ts)).toEqual([lastSecBeforeReset]);
  });

  it('P1 #4: clamps historical breakdown_cache:c-1 valid_until to soonest 7D rollover and invalidates all breakdown_cache:c* on 7D anchor shift', async () => {
    const { aliceDeviceId, aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const resetAt = '2026-12-08T18:10:00Z'; // 10 minutes after initial now (18:00:00Z)
    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = ?, observed_at = '2026-12-08T17:00:00Z'
         WHERE group_id = 'home-ultra' AND window_type = '7d'`,
      )
      .bind(resetAt)
      .run();

    // Seed one event in the soon-to-end current week (12-01T18:10Z .. 12-08T18:10Z)
    // and one event in the previous week (11-24T18:10Z .. 12-01T18:10Z)
    insertUsageEventRow({
      eventId: makeEventId(451),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 10,
      quotaMultiplier: 1,
      quotaUsd: 10,
      eventTs: '2026-12-05T12:00:00Z',
    });
    insertUsageEventRow({
      eventId: makeEventId(452),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-hydrogen',
      poolId: 'gemini',
      apiUsd: 4,
      quotaMultiplier: 1,
      quotaUsd: 4,
      eventTs: '2026-11-28T12:00:00Z',
    });

    // At 18:00:00Z (10m before reset_at), cycle=-1 cache valid_until MUST clamp to 18:10:00Z (NOT 19:00:00Z)!
    const c1Before = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c1Before.valid_until).toBe(resetAt);
    expect(c1Before.window_end).toBe('2026-12-01T18:10:00Z');
    expect(c1Before.items.map((i) => i.model)).toEqual(['gemini-4-hydrogen']);

    // Advance 10m + 5s past rollover -> cycle=-1 MUST expire and immediately serve the newly completed week!
    h.setNowMs(Date.parse('2026-12-08T18:10:05Z'));
    const c1AfterRollover = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c1AfterRollover.window_end).toBe(resetAt);
    expect(c1AfterRollover.items.map((i) => i.model)).toEqual(['gemini-4-neon']);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-1')).toBe(true);

    // Now send a 7D anchor that shifts/rolls over reset_at -> MUST immediately delete breakdown_cache:c-1!
    const anchorNowIso = toUtcIso(h.advanceNowMs(10_000));
    const shiftedResetAt = '2026-12-15T20:00:00Z';
    const anchorRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: anchorNowIso,
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 99,
            reset_at: shiftedResetAt,
            observed_at: anchorNowIso,
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(anchorRes.status).toBe(200);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-1')).toBe(false);
  });

  it('P1 #5a: mid-cycle accounting_started_at reset uses observed elapsed_seconds and compares matching time-of-week slice in same_pace', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    // Now = 2026-12-08T18:00:00Z (Day 5 of cycle)
    // reset_at = 2026-12-10T18:00:00Z -> cycleStart = 2026-12-03T18:00:00Z (5d elapsed from cycleStart)
    // Admin reset accounting 1h ago: accounting_started_at = 2026-12-08T17:00:00Z!
    // Expected:
    // - elapsed_seconds = 3600 (1h)
    // - same_pace slice in cycle -1: [2026-12-01T17:00:00Z, 2026-12-01T18:00:00Z)
    // - full_items in cycle -1: full [2026-11-26T18:00:00Z, 2026-12-03T18:00:00Z)
    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = '2026-12-10T18:00:00Z',
             accounting_started_at = '2026-12-08T17:00:00Z',
             observed_at = '2026-12-08T17:30:00Z'
         WHERE group_id = 'home-ultra' AND window_type = '7d'`,
      )
      .run();

    // Current cycle BEFORE accounting reset (excluded from cycle=0)
    insertUsageEventRow({
      eventId: makeEventId(511),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 50,
      quotaMultiplier: 1,
      quotaUsd: 50,
      eventTs: '2026-12-05T12:00:00Z',
    });
    // Current cycle AFTER accounting reset (included: $4 in last 1h)
    insertUsageEventRow({
      eventId: makeEventId(512),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 4,
      quotaMultiplier: 1,
      quotaUsd: 4,
      eventTs: '2026-12-08T17:30:00Z',
    });

    // Previous cycle BEFORE the matching 1h slice (excluded from same_pace items, included in full_items)
    insertUsageEventRow({
      eventId: makeEventId(513),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 30,
      quotaMultiplier: 1,
      quotaUsd: 30,
      eventTs: '2026-11-28T12:00:00Z',
    });
    // Previous cycle INSIDE the matching 1h slice [12-01T17:00Z, 12-01T18:00Z) (included in same_pace items: $2!)
    insertUsageEventRow({
      eventId: makeEventId(514),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 2,
      quotaMultiplier: 1,
      quotaUsd: 2,
      eventTs: '2026-12-01T17:20:00Z',
    });
    // Previous cycle AFTER the matching 1h slice (excluded from same_pace items, included in full_items)
    insertUsageEventRow({
      eventId: makeEventId(515),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 15,
      quotaMultiplier: 1,
      quotaUsd: 15,
      eventTs: '2026-12-02T12:00:00Z',
    });

    const bdRes = await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', {
      bearer: ADMIN_TOKEN,
    });
    expect(bdRes.status).toBe(200);
    const bd = (await bdRes.json()) as BreakdownResponse;
    expect(bd.elapsed_seconds).toBe(3600);
    expect(bd.pools.gemini.elapsed_seconds).toBe(3600);
    expect(bd.window_start).toBe('2026-12-08T17:00:00Z');
    expect(bd.items.reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(4, 2);

    expect(bd.comparison).not.toBeNull();
    expect(bd.comparison!.mode).toBe('same_pace');
    expect(bd.comparison!.window_start).toBe('2026-12-01T17:00:00Z');
    expect(bd.comparison!.window_end).toBe('2026-12-01T18:00:00Z');
    expect(bd.comparison!.items.reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(2, 2);
    expect((bd.comparison!.full_items ?? []).reduce((s, i) => s + i.quota_usd, 0)).toBeCloseTo(
      47,
      2,
    );
  });

  it('P1 #5b: returns comparison=null when previous cycle starts before retention_days cutoff to prevent truncated comparisons', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    // Seed an early usage event inside cycle -4 so cycles 0..-4 exist, while cycle -4 starts before 30d cutoff
    insertUsageEventRow({
      eventId: makeEventId(590),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 1,
      quotaMultiplier: 1,
      quotaUsd: 1,
      eventTs: '2026-11-05T12:00:00Z',
    });
    // Now = 2026-12-08T18:00:00Z; default retention_days = 30 -> cutoff = 2026-11-08T18:00:00Z
    // Set reset_at = 2026-12-09T18:00:00Z (6 days elapsed in cycle=0):
    // - cycle=0:  prev (-1) starts 13d ago (>= 30d cutoff) -> comparison non-null
    // - cycle=-1: prev (-2) starts 20d ago (>= 30d cutoff) -> comparison non-null
    // - cycle=-2: prev (-3) starts 27d ago (>= 30d cutoff) -> comparison non-null
    // - cycle=-3: prev (-4) starts 34d ago (<  30d cutoff) -> comparison MUST be null!
    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = '2026-12-09T18:00:00Z', observed_at = '2026-12-08T17:00:00Z'
         WHERE group_id = 'home-ultra' AND window_type = '7d'`,
      )
      .run();

    const c0 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c0.comparison).not.toBeNull();
    expect(c0.comparison!.cycle).toBe(-1);

    const c1 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c1.comparison).not.toBeNull();
    expect(c1.comparison!.cycle).toBe(-2);

    const c2 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-2', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c2.comparison).not.toBeNull();
    expect(c2.comparison!.cycle).toBe(-3);

    const c3 = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-3', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c3.cycle).toBe(-3);
    expect(c3.min_cycle).toBe(-4);
    expect(c3.comparison).toBeNull();

    // Also verify retention_days = 7 with 6 days elapsed: cycle=0 prev (-1) starts 13d ago < 7d cutoff -> comparison=null!
    const cfg = createDefaultGroupConfig('Home Ultra', 'ultra_5x', 'home-ultra');
    cfg.retention_days = 7;
    expect(
      (
        await h.req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: cfg }),
        })
      ).status,
    ).toBe(200);

    const c0ShortRet = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(c0ShortRet.retention_days).toBe(7);
    expect(c0ShortRet.min_cycle).toBe(-1);
    expect(c0ShortRet.comparison).toBeNull();
  });

  it('returns older pool_id=3p events on the very first page without empty pages even when > RECENT_EVENTS_SCAN_BUDGET newer Gemini-only segments exist, and paginates cleanly', async () => {
    const { aliceDeviceId, bobEnrollCode } = await h.seedGroupWithMembers('home-ultra');
    const bobEnroll = await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnrollCode,
        device_id: 'home-ultra-bob-mac',
        os: 'macos',
        agent_version: '2.1.0',
      }),
    });
    expect(bobEnroll.status).toBe(200);
    const bobDeviceId = 'home-ultra-bob-mac';

    // Now = 2026-12-08T18:00:00Z; set reset_at = 2026-12-10T18:00:00Z -> cycle=0 starts 2026-12-03T18:00:00Z
    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = '2026-12-10T18:00:00Z', observed_at = '2026-12-08T17:00:00Z'
         WHERE group_id = 'home-ultra' AND window_type = '7d'`,
      )
      .run();

    // Seed 5 older 3P segments ~2-3 days earlier across distinct hours (3 for alice, 2 for bob)
    const older3pSpecs = [
      { idx: 1, userId: 'alice', deviceId: aliceDeviceId, ts: '2026-12-05T10:15:00Z' },
      { idx: 2, userId: 'bob', deviceId: bobDeviceId, ts: '2026-12-05T14:20:00Z' },
      { idx: 3, userId: 'alice', deviceId: aliceDeviceId, ts: '2026-12-05T18:05:00Z' },
      { idx: 4, userId: 'bob', deviceId: bobDeviceId, ts: '2026-12-06T02:10:00Z' },
      { idx: 5, userId: 'alice', deviceId: aliceDeviceId, ts: '2026-12-06T04:45:00Z' },
    ] as const;
    for (const s of older3pSpecs) {
      insertUsageEventRow({
        eventId: makeEventId(900 + s.idx),
        userId: s.userId,
        deviceId: s.deviceId,
        model: 'claude-sonnet-4-6',
        poolId: '3p',
        apiUsd: 1.2,
        quotaMultiplier: 1.5,
        quotaUsd: 1.8,
        eventTs: s.ts,
      });
    }

    // Seed 264 (> RECENT_EVENTS_SCAN_BUDGET=240) recent Gemini-only segments across 55 newer hours
    const baseNewerMs = Date.parse('2026-12-06T11:00:00Z');
    let seq = 1000;
    for (let hOffset = 0; hOffset < 55; hOffset++) {
      const hourMs = baseNewerMs + hOffset * 3600 * 1000;
      for (let segIdx = 0; segIdx < 5; segIdx++) {
        seq += 1;
        const evTs = toUtcIso(hourMs + segIdx * 60_000);
        insertUsageEventRow({
          eventId: makeEventId(seq),
          userId: segIdx % 2 === 0 ? 'alice' : 'bob',
          deviceId: segIdx % 2 === 0 ? aliceDeviceId : bobDeviceId,
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 0.5,
          quotaMultiplier: 1,
          quotaUsd: 0.5,
          eventTs: evTs,
        });
      }
    }

    // 1) First page with pool_id=3p&limit=30 MUST immediately return all 5 3P events (no empty page!)
    const firstRes = await h.req(
      '/v1/events/recent?group_id=home-ultra&cycle=0&pool_id=3p&limit=30',
      {
        bearer: ADMIN_TOKEN,
      },
    );
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as RecentEventsResponse;
    expect(RecentEventsResponseSchema.safeParse(firstBody).success).toBe(true);
    expect(firstBody.events.map((e) => e.event_id)).toEqual([
      makeEventId(905),
      makeEventId(904),
      makeEventId(903),
      makeEventId(902),
      makeEventId(901),
    ]);
    expect(firstBody.has_more).toBe(false);
    expect(firstBody.next_cursor).toBeNull();

    // 2) Cursor pagination across pool_id=3p with limit=2 returns 2 -> 2 -> 1 without duplicates or gaps
    const collected3p: RecentEventItem[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const url = cursor
        ? `/v1/events/recent?group_id=home-ultra&cycle=0&pool_id=3p&limit=2&cursor=${encodeURIComponent(cursor)}`
        : '/v1/events/recent?group_id=home-ultra&cycle=0&pool_id=3p&limit=2';
      const pRes = await h.req(url, { bearer: ADMIN_TOKEN });
      expect(pRes.status).toBe(200);
      const pBody = (await pRes.json()) as RecentEventsResponse;
      collected3p.push(...pBody.events);
      if (!pBody.has_more) {
        expect(pBody.next_cursor).toBeNull();
        break;
      }
      expect(pBody.next_cursor).not.toBeNull();
      cursor = pBody.next_cursor;
    }
    expect(collected3p.map((e) => e.event_id)).toEqual([
      makeEventId(905),
      makeEventId(904),
      makeEventId(903),
      makeEventId(902),
      makeEventId(901),
    ]);

    // 3) Combined user_id + pool_id=3p uses SQL_RECENT_POOL_USER_HOURS and paginates cleanly
    const bobFirst = (await (
      await h.req('/v1/events/recent?group_id=home-ultra&cycle=0&user_id=bob&pool_id=3p&limit=1', {
        bearer: ADMIN_TOKEN,
      })
    ).json()) as RecentEventsResponse;
    expect(bobFirst.events.map((e) => e.event_id)).toEqual([makeEventId(904)]);
    expect(bobFirst.has_more).toBe(true);
    expect(bobFirst.next_cursor).not.toBeNull();

    const bobSecond = (await (
      await h.req(
        `/v1/events/recent?group_id=home-ultra&cycle=0&user_id=bob&pool_id=3p&limit=1&cursor=${encodeURIComponent(bobFirst.next_cursor!)}`,
        { bearer: ADMIN_TOKEN },
      )
    ).json()) as RecentEventsResponse;
    expect(bobSecond.events.map((e) => e.event_id)).toEqual([makeEventId(902)]);
    expect(bobSecond.has_more).toBe(false);
    expect(bobSecond.next_cursor).toBeNull();
  });
});
