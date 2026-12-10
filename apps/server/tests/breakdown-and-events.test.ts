import {
  BreakdownRangeSchema,
  RecentEventsResponseSchema,
  type BreakdownResponse,
  type RecentEventItem,
  type RecentEventsResponse,
} from '@agy-fairshare/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  formatUtcDateInTimezone,
  getLocalMidnightMs,
  getNextLocalMidnightMs,
  toUtcIso,
} from '../src/defaults.js';
import { buildBumpStateVersionStatements } from '../src/state.js';
import {
  ADMIN_TOKEN,
  createServerTestHarness,
  insertTestSegment,
  makeEventId,
  makeTestUsageEvent,
  SAME_ORIGIN_HEADERS,
  type ServerTestHarness,
} from './test-helpers.js';

describe('Breakdown Time Ranges & Cursor-Paginated Recent Events API', () => {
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

  it('supports 5h, today, 7d, and 30d breakdown ranges with Asia/Shanghai timezone boundaries, 400 validation, and per-range cache invalidation', async () => {
    expect(BreakdownRangeSchema.options).toEqual(['5h', 'today', '7d', '30d']);

    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Now = 2026-12-08T18:00:00Z -> Asia/Shanghai = 2026-12-09 02:00:00
    // Local today midnight = 2026-12-09 00:00:00+08:00 = 2026-12-08T16:00:00Z
    // Local 30d start (29 days ago) = 2026-11-10 00:00:00+08:00 = 2026-11-09T16:00:00Z
    // Rolling 5h start = 2026-12-08T13:00:00Z

    // 1. Inside 5h & today (2026-12-08T17:00:00Z)
    insertUsageEventRow({
      eventId: makeEventId(1),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-neon',
      poolId: 'gemini',
      apiUsd: 1.0,
      quotaMultiplier: 1.0,
      quotaUsd: 1.0,
      eventTs: '2026-12-08T17:00:00Z',
    });
    // 2. Inside 5h (4h ago = 14:00Z), BEFORE local midnight (16:00Z) -> in 5h/7d/30d, NOT in today!
    insertUsageEventRow({
      eventId: makeEventId(2),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-hydrogen',
      poolId: 'gemini',
      apiUsd: 2.0,
      quotaMultiplier: 1.0,
      quotaUsd: 2.0,
      eventTs: '2026-12-08T14:00:00Z',
    });
    // 3. 3 days ago -> in 7d & 30d, NOT in 5h or today
    insertUsageEventRow({
      eventId: makeEventId(3),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'claude-sonnet-5-5',
      poolId: '3p',
      apiUsd: 4.0,
      quotaMultiplier: 1.0,
      quotaUsd: 4.0,
      eventTs: '2026-12-05T10:00:00Z',
    });
    // 4. 20 days ago -> in 30d ONLY
    insertUsageEventRow({
      eventId: makeEventId(4),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-carbon',
      poolId: 'gemini',
      apiUsd: 5.0,
      quotaMultiplier: 3.0,
      quotaUsd: 15.0,
      eventTs: '2026-11-18T12:00:00Z',
    });
    // 5. Just before 30d boundary (2026-11-09T15:59:59Z = 2026-11-09 23:59:59+08:00) -> excluded from all
    insertUsageEventRow({
      eventId: makeEventId(5),
      userId: 'alice',
      deviceId: aliceDeviceId,
      model: 'gemini-4-argon',
      poolId: 'gemini',
      apiUsd: 9.0,
      quotaMultiplier: 1.0,
      quotaUsd: 9.0,
      eventTs: '2026-11-09T15:59:59Z',
    });

    // Invalid range -> 400
    expect(
      (await h.req('/v1/breakdown?group_id=home-ultra&range=1y', { bearer: ADMIN_TOKEN })).status,
    ).toBe(400);
    expect(
      (await h.req('/v1/breakdown?group_id=home-ultra&range=', { bearer: ADMIN_TOKEN })).status,
    ).toBe(400);

    // Default omitted range -> '7d'
    const bd7dRes = await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(bd7dRes.status).toBe(200);
    const bd7d = (await bd7dRes.json()) as BreakdownResponse;
    expect(bd7d.range).toBe('7d');
    expect(bd7d.window_start).toBe('2026-12-01T18:00:00Z');
    expect(bd7d.window_end).toBe('2026-12-08T18:00:00Z');
    expect(bd7d.items.map((i) => i.model).sort()).toEqual([
      'claude-sonnet-5-5',
      'gemini-4-hydrogen',
      'gemini-4-neon',
    ]);

    // 5h range
    const bd5hRes = await h.req('/v1/breakdown?group_id=home-ultra&range=5h', {
      bearer: ADMIN_TOKEN,
    });
    expect(bd5hRes.status).toBe(200);
    const bd5h = (await bd5hRes.json()) as BreakdownResponse;
    expect(bd5h.range).toBe('5h');
    expect(bd5h.window_start).toBe('2026-12-08T13:00:00Z');
    expect(bd5h.window_end).toBe('2026-12-08T18:00:00Z');
    expect(bd5h.items.map((i) => i.model).sort()).toEqual(['gemini-4-hydrogen', 'gemini-4-neon']);

    // today range (Asia/Shanghai midnight = 2026-12-08T16:00:00Z)
    const bdTodayRes = await h.req('/v1/breakdown?group_id=home-ultra&range=today', {
      bearer: ADMIN_TOKEN,
    });
    expect(bdTodayRes.status).toBe(200);
    const bdToday = (await bdTodayRes.json()) as BreakdownResponse;
    expect(bdToday.range).toBe('today');
    expect(bdToday.window_start).toBe('2026-12-08T16:00:00Z');
    expect(bdToday.window_end).toBe('2026-12-08T18:00:00Z');
    expect(bdToday.items.map((i) => i.model)).toEqual(['gemini-4-neon']);

    // 30d range (29 days ago midnight in Asia/Shanghai = 2026-11-09T16:00:00Z)
    const bd30dRes = await h.req('/v1/breakdown?group_id=home-ultra&range=30d', {
      bearer: ADMIN_TOKEN,
    });
    expect(bd30dRes.status).toBe(200);
    const bd30d = (await bd30dRes.json()) as BreakdownResponse;
    expect(bd30d.range).toBe('30d');
    expect(bd30d.window_start).toBe('2026-11-09T16:00:00Z');
    expect(bd30d.window_end).toBe('2026-12-08T18:00:00Z');
    expect(bd30d.items.map((i) => i.model).sort()).toEqual([
      'claude-sonnet-5-5',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-4-neon',
    ]);

    // Verify per-range cache keys in config_kv
    expect(h.hasKv('home-ultra', 'breakdown_cache')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:5h')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:today')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:30d')).toBe(true);

    // Warm state_cache too
    expect((await h.req('/v1/state?group_id=home-ultra', { bearer: ADMIN_TOKEN })).status).toBe(
      200,
    );
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(true);

    // 5h-only anchor invalidates state_cache ONLY, preserving ALL breakdown_cache* keys
    const t1 = h.advanceNowMs(10_000);
    const a5 = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(t1),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 80,
            reset_at: toUtcIso(t1 + 4 * 3600_000),
            observed_at: toUtcIso(t1),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(a5.status).toBe(200);
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:5h')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:today')).toBe(true);
    expect(h.hasKv('home-ultra', 'breakdown_cache:30d')).toBe(true);

    // Backfill ingest invalidates ALL breakdown_cache* keys across ranges
    const t2 = h.advanceNowMs(10_000);
    const ingRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(t2),
        logs_flushed_until: toUtcIso(t2),
        agent_version: '2.1.0',
        is_backfill: true,
        backfill_id: 'bf_ranges_invalidate_test',
        events: [makeTestUsageEvent(99, 'gemini-4-neon', 1000, toUtcIso(t2 - 5000))],
      }),
    });
    expect(ingRes.status).toBe(200);
    expect(h.hasKv('home-ultra', 'breakdown_cache')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:5h')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:today')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:30d')).toBe(false);

    // Also test explicit buildBumpStateVersionStatements(..., 'all')
    await h.req('/v1/breakdown?group_id=home-ultra&range=5h', { bearer: ADMIN_TOKEN });
    await h.req('/v1/breakdown?group_id=home-ultra&range=today', { bearer: ADMIN_TOKEN });
    await h.req('/v1/breakdown?group_id=home-ultra&range=30d', { bearer: ADMIN_TOKEN });
    await h.req('/v1/breakdown?group_id=home-ultra&range=7d', { bearer: ADMIN_TOKEN });
    await h.db.batch(buildBumpStateVersionStatements(h.db, 'home-ultra', toUtcIso(t2), 'all'));
    expect(h.hasKv('home-ultra', 'breakdown_cache')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:5h')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:today')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:30d')).toBe(false);

    // Local midnight cache boundary: at 2026-12-08T15:58:00Z (23:58:00 Asia/Shanghai),
    // today's valid_until clamps to 2026-12-08T16:00:00Z so crossing midnight refreshes immediately.
    h.setNowMs(Date.parse('2026-12-08T15:58:00Z'));
    const preMidnightRes = await h.req('/v1/breakdown?group_id=home-ultra&range=today', {
      bearer: ADMIN_TOKEN,
    });
    expect(preMidnightRes.status).toBe(200);
    const preMidnight = (await preMidnightRes.json()) as BreakdownResponse;
    expect(preMidnight.window_start).toBe('2026-12-07T16:00:00Z');
    expect(preMidnight.valid_until).toBe('2026-12-08T16:00:00Z');

    h.setNowMs(Date.parse('2026-12-08T16:01:00Z'));
    const postMidnightRes = await h.req('/v1/breakdown?group_id=home-ultra&range=today', {
      bearer: ADMIN_TOKEN,
    });
    expect(postMidnightRes.status).toBe(200);
    const postMidnight = (await postMidnightRes.json()) as BreakdownResponse;
    expect(postMidnight.window_start).toBe('2026-12-08T16:00:00Z');
  });

  it('paginates GET /v1/events/recent across 65 events with identical-timestamp tie-breaking, filters, auth rules, and validation', async () => {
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

    // Seed 65 events in home-ultra:
    // - 55 distinct timestamps (1 min apart)
    // - 10 additional events sharing IDENTICAL timestamp right across the page-1/page-2 boundary (indices 20..31!)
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
      // Events 20..31 (12 events total) share the exact same timestamp!
      const tsOffsetSec = i >= 20 && i <= 31 ? 25 * 60 : i * 60;
      const eventTs = toUtcIso(baseMs - tsOffsetSec * 1000);
      // Mix event_id prefixes so lexicographical order is non-trivial across ties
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
      'range=invalid',
      'limit=0',
      'limit=101',
      'limit=abc',
      'limit=10.5',
      'pool_id=openai',
      'user_id=',
      'cursor=not-valid-base64!!!',
      `cursor=${Buffer.from('{"event_ts":"bad","event_id":"123"}').toString('base64url')}`,
      `cursor=${Buffer.from('{"event_ts":"2026-12-08T17:00:00Z","event_id":"123"}').toString('base64url')}`,
      `cursor=${Buffer.from('{"event_ts":"2026-12-08T17:00:00Z","event_id":"123","window_start":"2026-12-08T18:00:00Z","window_end":"2026-12-08T17:00:00Z","range":"today"}').toString('base64url')}`,
      `cursor=${Buffer.from('{"event_ts":"2026-12-08T17:00:00Z","event_id":"123","window_start":"2026-12-08T16:00:00Z","window_end":"2026-12-08T18:00:00Z","range":"7d"}').toString('base64url')}&range=today`,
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
        ? `/v1/events/recent?group_id=home-ultra&range=5h&limit=25&cursor=${encodeURIComponent(cursor)}`
        : '/v1/events/recent?group_id=home-ultra&range=5h&limit=25';
      const res = await h.req(url, { cookie: bobCookie });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');

      const body = (await res.json()) as RecentEventsResponse;
      expect(RecentEventsResponseSchema.safeParse(body).success).toBe(true);
      expect(body.group_id).toBe('home-ultra');
      expect(body.range).toBe('5h');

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

    // Check display_name, os, quota_multiplier mapping on Alice & Bob events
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
    expect(filtered.range).toBe('7d');
    const expectedBob3p = seededRows.filter((r) => r.userId === 'bob' && r.poolId === '3p');
    expect(filtered.events).toHaveLength(expectedBob3p.length);
    expect(filtered.events.every((e) => e.user_id === 'bob' && e.pool_id === '3p')).toBe(true);
    expect(filtered.has_more).toBe(false);
    expect(filtered.next_cursor).toBeNull();
  });

  it('resolves DST spring-forward midnight skip (America/Santiago 2026-09-06 -> 04:00:00Z) in getLocalMidnightMs and getNextLocalMidnightMs', () => {
    // In America/Santiago, 2026-09-05 23:59:59 (UTC-4, 2026-09-06T03:59:59Z) jumps to 2026-09-06 01:00:00 (UTC-3, 2026-09-06T04:00:00Z)
    const duringDayMs = Date.parse('2026-09-06T12:00:00Z');
    const resolvedMidnightMs = getLocalMidnightMs(duringDayMs, 'America/Santiago');
    expect(new Date(resolvedMidnightMs).toISOString()).toBe('2026-09-06T04:00:00.000Z');
    expect(formatUtcDateInTimezone(toUtcIso(resolvedMidnightMs), 'America/Santiago')).toBe(
      '2026-09-06',
    );
    expect(formatUtcDateInTimezone(toUtcIso(resolvedMidnightMs - 1000), 'America/Santiago')).toBe(
      '2026-09-05',
    );

    // Pre-midnight on 2026-09-05 local (2026-09-06T03:30:00Z is 2026-09-05 23:30 in Santiago)
    const beforeSkipMs = Date.parse('2026-09-06T03:30:00Z');
    const nextMidnightMs = getNextLocalMidnightMs(beforeSkipMs, 'America/Santiago');
    expect(new Date(nextMidnightMs).toISOString()).toBe('2026-09-06T04:00:00.000Z');

    // Backward DST rollback across midnight (Antarctica/Casey 2010-03-05 starts at 2010-03-04T13:00Z,
    // rolls back to March 4 at 15:00Z, then restarts March 5 at 16:00Z): must pick FIRST start (13:00Z)
    const caseyMar5Ms = Date.parse('2010-03-05T06:00:00Z');
    expect(new Date(getLocalMidnightMs(caseyMar5Ms, 'Antarctica/Casey', 0)).toISOString()).toBe(
      '2010-03-04T13:00:00.000Z',
    );
    const caseyMar4Ms = Date.parse('2010-03-04T12:00:00Z');
    expect(new Date(getNextLocalMidnightMs(caseyMar4Ms, 'Antarctica/Casey')).toISOString()).toBe(
      '2010-03-04T13:00:00.000Z',
    );
  });

  it('excludes +2s future-skewed events across local midnight from today breakdown and daily[]', async () => {
    // 2026-12-08T15:59:59Z = 2026-12-08 23:59:59 in Asia/Shanghai (local day 2026-12-08)
    h.setNowMs(Date.parse('2026-12-08T15:59:59Z'));
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');

    // Ingest one event inside today (15:59:50Z -> local 2026-12-08) and one +2s across midnight (16:00:01Z -> local 2026-12-09)
    const ingRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: '2026-12-08T15:59:59Z',
        logs_flushed_until: '2026-12-08T15:59:59Z',
        agent_version: '2.1.0',
        is_backfill: false,
        events: [
          makeTestUsageEvent(101, 'gemini-4-neon', 1000, '2026-12-08T15:59:50Z'),
          makeTestUsageEvent(102, 'gemini-4-hydrogen', 2000, '2026-12-08T16:00:01Z'),
        ],
      }),
    });
    expect(ingRes.status).toBe(200);

    const bdRes = await h.req('/v1/breakdown?group_id=home-ultra&range=today', {
      bearer: ADMIN_TOKEN,
    });
    expect(bdRes.status).toBe(200);
    const bd = (await bdRes.json()) as BreakdownResponse;
    expect(bd.window_start).toBe('2026-12-07T16:00:00Z');
    expect(bd.window_end).toBe('2026-12-08T15:59:59Z');
    expect(bd.items.map((i) => i.model)).toEqual(['gemini-4-neon']);
    expect(bd.daily.map((d) => d.day)).toEqual(['2026-12-08']);
  });

  it('freezes window bounds inside GET /v1/events/recent cursor across local midnight', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // 2026-12-08T15:59:59Z = 1 second before Asia/Shanghai midnight (2026-12-08T16:00:00Z)
    h.setNowMs(Date.parse('2026-12-08T15:59:59Z'));

    // Seed 3 events in local 2026-12-08 (between 14:00Z and 15:59:58Z)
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

    // Page 1 fetched 1s before midnight with limit=2 -> has_more: true
    const p1Res = await h.req('/v1/events/recent?group_id=home-ultra&range=today&limit=2', {
      bearer: ADMIN_TOKEN,
    });
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as RecentEventsResponse;
    expect(p1.events.map((e) => e.event_id)).toEqual([makeEventId(201), makeEventId(202)]);
    expect(p1.has_more).toBe(true);
    expect(p1.next_cursor).toBeTruthy();
    expect(p1.window_start).toBe('2026-12-07T16:00:00Z');
    expect(p1.window_end).toBe('2026-12-08T15:59:59Z');

    // Advance clock past midnight (2026-12-08T16:00:05Z -> new today starts at 16:00:00Z)
    h.setNowMs(Date.parse('2026-12-08T16:00:05Z'));

    // Page 2 using next_cursor still freezes the original window and returns the remaining row!
    const p2Res = await h.req(
      `/v1/events/recent?group_id=home-ultra&range=today&limit=2&cursor=${encodeURIComponent(p1.next_cursor!)}`,
      { bearer: ADMIN_TOKEN },
    );
    expect(p2Res.status).toBe(200);
    const p2 = (await p2Res.json()) as RecentEventsResponse;
    expect(p2.events.map((e) => e.event_id)).toEqual([makeEventId(203)]);
    expect(p2.has_more).toBe(false);
    expect(p2.next_cursor).toBeNull();
    expect(p2.window_start).toBe('2026-12-07T16:00:00Z');
    expect(p2.window_end).toBe('2026-12-08T15:59:59Z');
  });

  it('recomputes legacy breakdown_cache entries missing range/window_start/window_end', async () => {
    await h.seedGroupWithMembers('home-ultra');
    const nowIso = toUtcIso(h.getNowMs());
    const futureValidUntil = toUtcIso(h.getNowMs() + 300_000);

    // Seed pre-upgrade breakdown_cache payload lacking range, window_start, and window_end
    const legacyPayload = {
      group_id: 'home-ultra',
      computed_at: nowIso,
      valid_until: futureValidUntil,
      items: [],
      daily: [],
      model_rates: { schema_version: '2.1.0', models: {} },
    };
    await h.db
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'breakdown_cache:today', ?, ?)
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .bind(JSON.stringify(legacyPayload), nowIso)
      .run();

    const res = await h.req('/v1/breakdown?group_id=home-ultra&range=today', {
      bearer: ADMIN_TOKEN,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BreakdownResponse;
    expect(body.range).toBe('today');
    expect(body.window_start).toBe('2026-12-08T16:00:00Z');
    expect(body.window_end).toBe('2026-12-08T18:00:00Z');
  });
});
