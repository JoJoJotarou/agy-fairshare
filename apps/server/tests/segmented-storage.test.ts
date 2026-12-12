import { type BreakdownResponse, type RecentEventsResponse } from '@agy-fairshare/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runScheduledCleanup } from '../src/app.js';
import { toUtcIso } from '../src/defaults.js';
import { buildInitGroupStatements } from '../src/state.js';
import {
  floorUtcHour,
  queryBreakdownWindow,
  queryDualWindowPoolTotals,
  splitTimeRangeByHour,
} from '../src/storage/usageStore.js';
import {
  ADMIN_TOKEN,
  createServerTestHarness,
  insertTestSegment,
  makeEventId,
  makeTestUsageEvent,
  type ServerTestHarness,
} from './test-helpers.js';

describe('Segmented Storage, Atomic Nano-USD Rollups, Cache & Anchor Hardening', () => {
  let h: ServerTestHarness;

  beforeEach(() => {
    h = createServerTestHarness({ nowIso: '2026-12-08T15:30:00Z' });
  });

  afterEach(() => {
    h.close();
  });

  it('1. splitTimeRangeByHour and queryDualWindowPoolTotals enforce exact second-level bounds and +120s clock-skew visibility', async () => {
    // Open vs closed :00:00Z boundary checks
    const openClosed = splitTimeRangeByHour({
      startIso: '2026-12-08T10:00:00Z',
      startInclusive: false,
      endIso: '2026-12-08T12:00:00Z',
      endInclusive: true,
    });
    expect(openClosed.empty).toBe(false);
    expect(openClosed.fullStartHour).toBe('2026-12-08T11:00:00Z');
    expect(openClosed.fullEndHourExclusive).toBe('2026-12-08T12:00:00Z');
    expect(openClosed.hasFullHours).toBe(true);
    expect(openClosed.edgeHours).toEqual(['2026-12-08T10:00:00Z', '2026-12-08T12:00:00Z']);

    const closedOpen = splitTimeRangeByHour({
      startIso: '2026-12-08T10:00:00Z',
      startInclusive: true,
      endIso: '2026-12-08T12:00:00Z',
      endInclusive: false,
    });
    expect(closedOpen.fullStartHour).toBe('2026-12-08T10:00:00Z');
    expect(closedOpen.fullEndHourExclusive).toBe('2026-12-08T12:00:00Z');
    expect(closedOpen.edgeHours).toEqual([]);

    const sameHour = splitTimeRangeByHour({
      startIso: '2026-12-08T10:00:00Z',
      startInclusive: true,
      endIso: '2026-12-08T10:59:59Z',
      endInclusive: true,
    });
    expect(sameHour.hasFullHours).toBe(false);
    expect(sameHour.edgeHours).toEqual(['2026-12-08T10:00:00Z']);

    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    // Seed events straddling:
    // - 7d left edge: 2026-12-01T15:29:59Z (out), 2026-12-01T15:30:00Z (in 7d)
    // - interior hour: 2026-12-05T12:00:00Z (in 7d)
    // - 5h left edge: 2026-12-08T10:29:59Z (out 5h, in 7d), 2026-12-08T10:30:00Z (in 5h & 7d)
    // - obs5 exact :00:00Z boundary: 2026-12-08T14:00:00Z (NOT > obs5), 2026-12-08T14:00:01Z (> obs5)
    // - +90s clock-skew future event: 2026-12-08T15:31:30Z (right-open -> MUST count immediately!)
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      events: [
        {
          eventId: makeEventId(1),
          eventTs: '2026-12-01T15:29:59Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 100,
          quotaUsd: 100,
        },
        {
          eventId: makeEventId(2),
          eventTs: '2026-12-01T15:30:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.5,
          quotaUsd: 1.5,
        },
        {
          eventId: makeEventId(3),
          eventTs: '2026-12-05T12:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 2.5,
          quotaUsd: 2.5,
        },
        {
          eventId: makeEventId(4),
          eventTs: '2026-12-08T10:29:59Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 3.0,
          quotaUsd: 3.0,
        },
        {
          eventId: makeEventId(5),
          eventTs: '2026-12-08T10:30:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 4.0,
          quotaUsd: 4.0,
        },
        {
          eventId: makeEventId(6),
          eventTs: '2026-12-08T14:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 5.0,
          quotaUsd: 5.0,
        },
        {
          eventId: makeEventId(7),
          eventTs: '2026-12-08T14:00:01Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 6.0,
          quotaUsd: 6.0,
        },
      ],
    });

    // Also ingest a +90s future clock-skew event via POST /v1/ingest
    const skewIng = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: '2026-12-08T15:30:00Z',
        logs_flushed_until: '2026-12-08T15:30:00Z',
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(8, 'gemini-4-neon', 200_000, '2026-12-08T15:31:30Z')], // $3.00
      }),
    });
    expect(skewIng.status).toBe(200);

    const totals = await queryDualWindowPoolTotals(h.db, 'home-ultra', 'gemini', {
      start7dIso: '2026-12-01T15:30:00Z',
      start5hIso: '2026-12-08T10:30:00Z',
      obs7dIso: '2026-12-08T14:00:00Z',
      obs5hIso: '2026-12-08T14:00:00Z',
    });
    expect(totals).toHaveLength(1);
    // 7d = 1.5 + 2.5 + 3.0 + 4.0 + 5.0 + 6.0 + 3.0 = 25.0
    expect(totals[0]!.quota_usd_7d).toBeCloseTo(25.0, 6);
    // 5h = 4.0 + 5.0 + 6.0 + 3.0 = 18.0
    expect(totals[0]!.quota_usd_5h).toBeCloseTo(18.0, 6);
    // > 14:00:00Z = 6.0 + 3.0 = 9.0 (14:00:00Z exact is excluded!)
    expect(totals[0]!.quota_usd_after_5h_obs).toBeCloseTo(9.0, 6);

    // /v1/state counts the +90s clock-skew event immediately
    const stateRes = await h.req('/v1/state?group_id=home-ultra&user_id=alice', {
      bearer: ADMIN_TOKEN,
    });
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      pools: { gemini: { w5h: { user_quota_usd: number }; w7d: { user_quota_usd: number } } };
    };
    expect(stateJson.pools.gemini.w5h.user_quota_usd).toBeCloseTo(18.0, 2);
    expect(stateJson.pools.gemini.w7d.user_quota_usd).toBeCloseTo(25.0, 2);
  });

  it('2. computes accurate Day 1..7 cycle daily[] for non-hour-aligned reset_at (14:23:10Z) without double-counting items[] and includes user_id', async () => {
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

    // Now = 2026-12-08T16:00:00Z
    // Set gemini 7d reset_at = 2026-12-10T14:23:10Z -> cycle_start = 2026-12-03T14:23:10Z
    // Day 5 = [2026-12-07T14:23:10Z, 2026-12-08T14:23:10Z)
    // Day 6 = [2026-12-08T14:23:10Z, 2026-12-09T14:23:10Z)
    await h.db
      .prepare(
        `UPDATE quota_windows
         SET reset_at = '2026-12-10T14:23:10Z', observed_at = '2026-12-08T15:00:00Z'
         WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '7d'`,
      )
      .run();

    // Interior UTC hour 2026-12-08T14:00:00Z crosses Day 5 -> Day 6 boundary at 14:23:10Z!
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      events: [
        {
          eventId: makeEventId(11),
          eventTs: '2026-12-08T14:23:09Z', // Day 5
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 3.0,
          quotaUsd: 3.0,
        },
        {
          eventId: makeEventId(12),
          eventTs: '2026-12-08T14:23:10Z', // Day 6
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 7.0,
          quotaUsd: 7.0,
        },
      ],
    });
    // Bob in whole-cycle-day interior hour (15:00Z -> Day 6)
    insertTestSegment(h.db, {
      userId: 'bob',
      deviceId: 'home-ultra-bob-mac',
      events: [
        {
          eventId: makeEventId(13),
          eventTs: '2026-12-08T15:10:00Z', // Day 6
          model: 'gemini-4-hydrogen',
          poolId: 'gemini',
          apiUsd: 4.5,
          quotaUsd: 4.5,
        },
      ],
    });

    const res = await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', {
      bearer: ADMIN_TOKEN,
    });
    expect(res.status).toBe(200);
    const bd = (await res.json()) as BreakdownResponse;
    // items[] must NOT double count cross-day boundary hour
    const aliceNeon = bd.items.find((i) => i.user_id === 'alice' && i.model === 'gemini-4-neon')!;
    expect(aliceNeon.step_count).toBe(2);
    expect(aliceNeon.quota_usd).toBeCloseTo(10.0, 2);

    expect(bd.daily).toEqual([
      expect.objectContaining({
        day_index: 5,
        slot_start: '2026-12-07T14:23:10Z',
        slot_end: '2026-12-08T14:23:10Z',
        pool_id: 'gemini',
        user_id: 'alice',
        quota_usd: 3.0,
      }),
      expect.objectContaining({
        day_index: 6,
        slot_start: '2026-12-08T14:23:10Z',
        slot_end: '2026-12-09T14:23:10Z',
        pool_id: 'gemini',
        user_id: 'alice',
        quota_usd: 7.0,
      }),
      expect.objectContaining({
        day_index: 6,
        slot_start: '2026-12-08T14:23:10Z',
        slot_end: '2026-12-09T14:23:10Z',
        pool_id: 'gemini',
        user_id: 'bob',
        quota_usd: 4.5,
      }),
    ]);
  });

  it('3. handles concurrent same-hour overlapping multi-device dedupe, duplicate zero-write optimization, and 100-hour batch under D1 limits', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    // Enroll a 2nd device for alice
    const codeRes = await h.req('/v1/admin/members/alice/enroll-code?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    const { enroll_code } = (await codeRes.json()) as { enroll_code: string };
    const dev2Res = await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code,
        device_id: 'home-ultra-alice-linux',
        os: 'linux',
        agent_version: '2.1.0',
      }),
    });
    expect(dev2Res.status).toBe(200);
    const aliceLinuxToken = ((await dev2Res.json()) as { device_token: string }).device_token;

    const nowMs = h.getNowMs();
    const tHour = '2026-12-08T15:10:00Z';

    // Concurrent overlapping ingest on same hour by two devices of the SAME user
    const [r1, r2] = await Promise.all([
      h.req('/v1/ingest', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          batch_id: 'batch_mac_01',
          client_sent_at: toUtcIso(nowMs),
          logs_flushed_until: toUtcIso(nowMs),
          agent_version: '2.1.0',
          is_backfill: false,
          events: [
            makeTestUsageEvent(101, 'gemini-4-neon', 100_000, tHour),
            makeTestUsageEvent(102, 'gemini-4-neon', 100_000, tHour),
            makeTestUsageEvent(103, 'gemini-4-neon', 100_000, tHour),
          ],
        }),
      }),
      h.req('/v1/ingest', {
        method: 'POST',
        bearer: aliceLinuxToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          batch_id: 'batch_linux_01',
          client_sent_at: toUtcIso(nowMs),
          logs_flushed_until: toUtcIso(nowMs),
          agent_version: '2.1.0',
          is_backfill: false,
          events: [
            makeTestUsageEvent(102, 'gemini-4-neon', 100_000, tHour),
            makeTestUsageEvent(103, 'gemini-4-neon', 100_000, tHour),
            makeTestUsageEvent(104, 'gemini-4-neon', 100_000, tHour),
          ],
        }),
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const b1 = (await r1.json()) as { accepted_count: number; duplicate_count: number };
    const b2 = (await r2.json()) as { accepted_count: number; duplicate_count: number };
    expect(b1.accepted_count + b2.accepted_count).toBe(4);
    expect(b1.duplicate_count + b2.duplicate_count).toBe(2);

    const rollupRow = h.db.sqlite
      .prepare(
        `SELECT step_count, quota_nano_usd FROM usage_rollups WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND bucket_hour = '2026-12-08T15:00:00Z'`,
      )
      .get() as { step_count: number; quota_nano_usd: number };
    expect(rollupRow.step_count).toBe(4);
    expect(rollupRow.quota_nano_usd).toBe(4 * 1_500_000_000); // 4 * $1.50

    // Duplicate retry with same batch_id within 60s without advancing logs_flushed_until skips state_version & devices write!
    const verBefore = (
      h.db.sqlite
        .prepare(
          `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
        )
        .get() as { value_json: string }
    ).value_json;
    const seenBefore = (
      h.db.sqlite
        .prepare(`SELECT last_seen_at FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`)
        .get(aliceDeviceId) as { last_seen_at: string }
    ).last_seen_at;

    h.advanceNowMs(10_000);
    const dupRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        batch_id: 'batch_mac_01',
        client_sent_at: toUtcIso(h.getNowMs()),
        logs_flushed_until: toUtcIso(nowMs), // <= stored logs_flushed_until
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(101, 'gemini-4-neon', 100_000, tHour)],
      }),
    });
    expect(dupRes.status).toBe(200);
    expect(((await dupRes.json()) as { accepted_count: number }).accepted_count).toBe(0);
    const verAfter = (
      h.db.sqlite
        .prepare(
          `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
        )
        .get() as { value_json: string }
    ).value_json;
    const seenAfter = (
      h.db.sqlite
        .prepare(`SELECT last_seen_at FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`)
        .get(aliceDeviceId) as { last_seen_at: string }
    ).last_seen_at;
    expect(verAfter).toBe(verBefore);
    expect(seenAfter).toBe(seenBefore);

    // 100-event batch spanning 100 distinct hours stays within D1 statement/param budgets!
    const events100Hours = Array.from({ length: 100 }, (_, i) =>
      makeTestUsageEvent(
        2000 + i,
        i % 2 === 0 ? 'gemini-4-neon' : 'claude-sonnet-5-5',
        10_000,
        toUtcIso(h.getNowMs() - (i + 1) * 3600_000),
      ),
    );
    const multiHourRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(h.getNowMs()),
        logs_flushed_until: toUtcIso(h.getNowMs()),
        agent_version: '2.1.0',
        is_backfill: true,
        backfill_id: 'bf_100hours_batch',
        events: events100Hours,
      }),
    });
    expect(multiHourRes.status).toBe(200);
    expect(((await multiHourRes.json()) as { accepted_count: number }).accepted_count).toBe(100);
  });

  it('4. paginates GET /v1/events/recent losslessly across >32 segments in one hour and rejects tampered cursors', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();

    // Seed 40 separate segments in the SAME hour (15:00Z, exceeding batchSize=32!)
    // plus 5 segments in an earlier hour (14:00Z).
    const allIds: Array<{ id: string; ts: string }> = [];
    for (let i = 0; i < 40; i++) {
      const ts = toUtcIso(Date.parse('2026-12-08T15:00:00Z') + i * 30_000);
      const id = makeEventId(3000 + ((i * 17) % 100));
      allIds.push({ id, ts });
      insertTestSegment(h.db, {
        userId: 'alice',
        deviceId: aliceDeviceId,
        batchId: `${aliceDeviceId}:seg_${String(i).padStart(2, '0')}`,
        events: [
          {
            eventId: id,
            eventTs: ts,
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 0.1,
            quotaUsd: 0.1,
          },
        ],
      });
    }
    for (let i = 0; i < 5; i++) {
      const ts = toUtcIso(Date.parse('2026-12-08T14:10:00Z') + i * 60_000);
      const id = makeEventId(4000 + i);
      allIds.push({ id, ts });
      insertTestSegment(h.db, {
        userId: 'alice',
        deviceId: aliceDeviceId,
        batchId: `${aliceDeviceId}:old_${i}`,
        events: [
          {
            eventId: id,
            eventTs: ts,
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 0.1,
            quotaUsd: 0.1,
          },
        ],
      });
    }
    // Add an event far in the future (+180s > +120s clock-skew tolerance) that MUST be excluded via seg.min_ts > effectiveEndIso
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:future_seg`,
      events: [
        {
          eventId: makeEventId(9999),
          eventTs: toUtcIso(nowMs + 180_000),
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 0.1,
          quotaUsd: 0.1,
        },
      ],
    });

    allIds.sort((a, b) => (a.ts === b.ts ? b.id.localeCompare(a.id) : b.ts.localeCompare(a.ts)));

    const collected: string[] = [];
    let cursor: string | null = null;
    for (let p = 0; p < 10; p++) {
      const url = cursor
        ? `/v1/events/recent?group_id=home-ultra&cycle=0&limit=15&cursor=${encodeURIComponent(cursor)}`
        : '/v1/events/recent?group_id=home-ultra&cycle=0&limit=15';
      const res = await h.req(url, { bearer: ADMIN_TOKEN });
      expect(res.status).toBe(200);
      const body = (await res.json()) as RecentEventsResponse;
      collected.push(...body.events.map((e) => e.event_id));
      if (!body.has_more) {
        expect(body.next_cursor).toBeNull();
        break;
      }
      cursor = body.next_cursor;
      if (p === 0) {
        // Tampered filter mismatch -> 400
        expect(
          (
            await h.req(
              `/v1/events/recent?group_id=home-ultra&cycle=0&user_id=bob&cursor=${encodeURIComponent(cursor!)}`,
              { bearer: ADMIN_TOKEN },
            )
          ).status,
        ).toBe(400);
        expect(
          (
            await h.req(
              `/v1/events/recent?group_id=home-ultra&cycle=0&pool_id=3p&cursor=${encodeURIComponent(cursor!)}`,
              { bearer: ADMIN_TOKEN },
            )
          ).status,
        ).toBe(400);
      }
    }

    expect(collected).toEqual(allIds.map((x) => x.id));
  });

  it('5. executes atomic backfill rollback with zero-drift nano-USD rebuild, multi-chunk has_more, and empty-hour cleanup', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();

    // Seed 45 distinct hours of backfill segments (> BACKFILL_MAX_SEGMENTS_PER_CHUNK = 40)
    // + 1 live segment sharing hour 0 with backfill!
    const hour0 = '2026-12-08T14:00:00Z';
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:live_h0`,
      events: [
        {
          eventId: makeEventId(5001),
          eventTs: '2026-12-08T14:10:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.234567891,
          quotaUsd: 1.234567891,
        },
      ],
    });
    for (let hr = 0; hr < 45; hr++) {
      const ts = toUtcIso(Date.parse(hour0) - hr * 3600_000 + 300_000);
      insertTestSegment(h.db, {
        userId: 'alice',
        deviceId: aliceDeviceId,
        batchId: `${aliceDeviceId}:bf_h${String(hr).padStart(2, '0')}`,
        backfillId: 'bf_multichunk_test',
        events: [
          {
            eventId: makeEventId(5100 + hr),
            eventTs: ts,
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 2.0,
            quotaUsd: 2.0,
          },
        ],
      });
    }

    // Chunk 1 deletes bounded chunk of 40 segments -> has_more = true
    const rb1 = await h.req('/v1/backfill/bf_multichunk_test', {
      method: 'DELETE',
      bearer: aliceDeviceToken,
    });
    expect(rb1.status).toBe(200);
    const j1 = (await rb1.json()) as { deleted_count: number; has_more: boolean };
    expect(j1.deleted_count).toBe(40);
    expect(j1.has_more).toBe(true);

    // Chunk 2 deletes remaining 5 segments -> has_more = false
    const rb2 = await h.req('/v1/backfill/bf_multichunk_test', {
      method: 'DELETE',
      bearer: aliceDeviceToken,
    });
    expect(rb2.status).toBe(200);
    const j2 = (await rb2.json()) as { deleted_count: number; has_more: boolean };
    expect(j2.deleted_count).toBe(5);
    expect(j2.has_more).toBe(false);

    // Hour 0 still has exact nano-USD from live_h0 ONLY (1.234567891 USD = 1_234_567_891 nano-USD)
    const rH0 = h.db.sqlite
      .prepare(
        `SELECT quota_nano_usd, step_count FROM usage_rollups WHERE group_id = 'home-ultra' AND bucket_hour = ?`,
      )
      .get(hour0) as { quota_nano_usd: number; step_count: number };
    expect(rH0.step_count).toBe(1);
    expect(rH0.quota_nano_usd).toBe(1_234_567_891);

    // Emptied hours (hr >= 1) have 0 rollup rows left!
    const emptiedRollups = h.db.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt FROM usage_rollups WHERE group_id = 'home-ultra' AND bucket_hour < ?`,
      )
      .get(hour0) as { cnt: number };
    expect(emptiedRollups.cnt).toBe(0);
    expect(nowMs).toBeGreaterThan(0);
  });

  it('6. enforces 6-condition anchor no-op gate, 7d anchor full-cache invalidation, state_version fast cache, and differentiated cycle breakdown TTLs', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Warm cycle=0 (300s TTL + state_version check) and cycle=-1 (3600s TTL) + state_cache
    h.setNowMs(Date.parse('2026-12-09T10:00:00Z'));
    // Seed historical cycle -1 event so cycle=-1 exists
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      ingestedAt: toUtcIso(h.getNowMs()),
      events: [
        {
          eventId: makeEventId(6990),
          eventTs: '2026-11-30T10:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 1000,
          outputTokens: 100,
          apiUsd: 1.0,
          quotaUsd: 1.0,
        },
      ],
    });
    for (const c of [0, -1]) {
      const wRes = await h.req(`/v1/breakdown?group_id=home-ultra&cycle=${c}`, {
        bearer: ADMIN_TOKEN,
      });
      expect(wRes.status).toBe(200);
      const wBody = (await wRes.json()) as BreakdownResponse;
      expect(
        Math.round((Date.parse(wBody.valid_until) - Date.parse(wBody.computed_at)) / 1000),
      ).toBe(c === 0 ? 300 : 3600);
    }
    expect((await h.req('/v1/state?group_id=home-ultra', { bearer: ADMIN_TOKEN })).status).toBe(
      200,
    );

    const reset5h = toUtcIso(h.getNowMs() + 3 * 3600_000);
    const reset7d = toUtcIso(h.getNowMs() + 5 * 86400_000);

    // Initial anchor (condition 1: observed_at === null) -> mandatory write
    // 7d rolled over/set accounting_started_at -> triggers 'all' (deletes state_cache + breakdown_cache:c0 AND breakdown_cache:c-1)
    const a1 = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(h.getNowMs()),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 90,
            reset_at: reset5h,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 95,
            reset_at: reset7d,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(((await a1.json()) as { updated_windows: number }).updated_windows).toBe(2);
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(false);
    expect(h.hasKv('home-ultra', 'breakdown_cache:c-1')).toBe(false);

    // Re-warm state_cache + breakdown_cache:c0
    expect((await h.req('/v1/state?group_id=home-ultra', { bearer: ADMIN_TOKEN })).status).toBe(
      200,
    );
    expect(
      (await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })).status,
    ).toBe(200);

    // No-op anchor within 180s (all 6 conditions hold): updated_windows=0, state_cache preserved, state_version unchanged, devices unchanged!
    const verBeforeNoop = (
      h.db.sqlite
        .prepare(
          `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
        )
        .get() as { value_json: string }
    ).value_json;
    h.advanceNowMs(30_000);
    const noopRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(h.getNowMs()),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 90.005, // < 0.01 diff
            reset_at: reset5h,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(((await noopRes.json()) as { updated_windows: number }).updated_windows).toBe(0);
    expect(h.hasKv('home-ultra', 'state_cache')).toBe(true);
    expect(
      (
        h.db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .get() as { value_json: string }
      ).value_json,
    ).toBe(verBeforeNoop);

    // Condition 6: usage strictly after winRow.observed_at -> MUST write even when remaining_pct unchanged!
    h.advanceNowMs(10_000);
    await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(h.getNowMs()),
        logs_flushed_until: toUtcIso(h.getNowMs()),
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(6001, 'gemini-4-neon', 50_000, toUtcIso(h.getNowMs() - 1000))],
      }),
    });

    // Live ingest bumped state_version -> /v1/state & /v1/breakdown?cycle=0 recompute immediately (0s staleness!),
    // while /v1/breakdown?cycle=-1 keeps 3600s TTL!
    const stateAfterIng = await h.req('/v1/state?group_id=home-ultra&user_id=alice', {
      bearer: ADMIN_TOKEN,
    });
    const stateBody = (await stateAfterIng.json()) as {
      pools: { gemini: { w5h: { user_quota_usd: number } } };
    };
    expect(stateBody.pools.gemini.w5h.user_quota_usd).toBeCloseTo(0.75, 2);

    const bdC0AfterIng = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=0', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(bdC0AfterIng.items.length).toBe(1);
    expect(
      Math.round(
        (Date.parse(bdC0AfterIng.valid_until) - Date.parse(bdC0AfterIng.computed_at)) / 1000,
      ),
    ).toBe(300);

    h.advanceNowMs(10_000);
    const afterUsageAnchor = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(h.getNowMs()),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 90.0,
            reset_at: reset5h,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(((await afterUsageAnchor.json()) as { updated_windows: number }).updated_windows).toBe(
      1,
    );

    // Condition 4: admin /reset sets accounting_started_at > observed_at -> next unchanged anchor MUST write!
    h.advanceNowMs(10_000);
    expect(
      (
        await h.req('/v1/admin/windows/gemini/5h/reset?group_id=home-ultra', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(200);
    h.advanceNowMs(10_000);
    const postResetAnchor = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(h.getNowMs()),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 90.0,
            reset_at: reset5h,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(((await postResetAnchor.json()) as { updated_windows: number }).updated_windows).toBe(1);

    // Verify historical cycle=-1 TTL = 3600s and condition 5 (pending_end !== null forces write) + heartbeat exceptions on no-op
    const bdPrev = (await (
      await h.req('/v1/breakdown?group_id=home-ultra&cycle=-1', { bearer: ADMIN_TOKEN })
    ).json()) as BreakdownResponse;
    expect(
      Math.round((Date.parse(bdPrev.valid_until) - Date.parse(bdPrev.computed_at)) / 1000),
    ).toBe(3600);

    // Trigger pending_end on gemini:5h (drop 10% after > 240s)
    h.advanceNowMs(5 * 60_000);
    const pendingStartAnchor = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(h.getNowMs()),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 80.0,
            reset_at: reset5h,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(((await pendingStartAnchor.json()) as { updated_windows: number }).updated_windows).toBe(
      1,
    );

    // No-op anchor on 3p:5h 30s later skips redundant device write (< 180s heartbeat throttle),
    // then after >= 180s updates devices.logs_flushed_until and settles matured gemini:5h ring sample
    // without requiring a redundant quota_windows write on an unchanged gemini:5h anchor!
    await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(h.getNowMs()),
        anchors: [
          {
            pool_id: '3p',
            window_type: '5h',
            remaining_pct: 100,
            reset_at: reset5h,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    h.advanceNowMs(30_000);
    const noopWithinThrottleRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(h.getNowMs()),
        anchors: [
          {
            pool_id: '3p',
            window_type: '5h',
            remaining_pct: 100,
            reset_at: reset5h,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(
      ((await noopWithinThrottleRes.json()) as { updated_windows: number }).updated_windows,
    ).toBe(0);

    h.advanceNowMs(3 * 60_000);
    const advancedFlushIso = toUtcIso(h.getNowMs());
    await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: advancedFlushIso,
        anchors: [
          {
            pool_id: '3p',
            window_type: '5h',
            remaining_pct: 100,
            reset_at: reset5h,
            observed_at: advancedFlushIso,
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    const devFlushRow = h.db.sqlite
      .prepare(
        `SELECT logs_flushed_until FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`,
      )
      .get(aliceDeviceId) as { logs_flushed_until: string };
    expect(devFlushRow.logs_flushed_until).toBe(advancedFlushIso);
    h.advanceNowMs(10_000);
    const unchangedGeminiAnchor = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(h.getNowMs()),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 80.0,
            reset_at: reset5h,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(
      ((await unchangedGeminiAnchor.json()) as { updated_windows: number }).updated_windows,
    ).toBe(0);

    // >= 180s elapsed on no-op anchor updates devices.last_seen_at!
    h.advanceNowMs(185_000);
    const heartbeatRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(h.getNowMs()),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 80.0,
            reset_at: reset5h,
            observed_at: toUtcIso(h.getNowMs()),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(((await heartbeatRes.json()) as { updated_windows: number }).updated_windows).toBe(0);
    const devSeenRow = h.db.sqlite
      .prepare(`SELECT last_seen_at FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`)
      .get(aliceDeviceId) as { last_seen_at: string };
    expect(devSeenRow.last_seen_at).toBe(toUtcIso(h.getNowMs()));
  });

  it('7. Cron uses strict floorUtcHour cutoff on WITHOUT ROWID tables and DELETE /v1/admin/groups/:id removes segments & rollups', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    // Set nowMs to 2026-12-08T15:30:00Z, retention_days = 30 -> cutoffIso = 2026-11-08T15:30:00Z -> cutoffHour = 2026-11-08T15:00:00Z!
    // Hour 14:00:00Z (< cutoffHour) MUST be pruned; Hour 15:00:00Z (== cutoffHour) MUST be kept!
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:prune_14`,
      events: [
        {
          eventId: makeEventId(7001),
          eventTs: '2026-11-08T14:59:59Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.0,
          quotaUsd: 1.0,
        },
      ],
    });
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:keep_15`,
      events: [
        {
          eventId: makeEventId(7002),
          eventTs: '2026-11-08T15:40:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 2.0,
          quotaUsd: 2.0,
        },
      ],
    });

    const stats = await runScheduledCleanup(h.db, h.getNowMs());
    expect(stats.pruned_events).toBe(1);

    const remainingSegs = h.db.sqlite
      .prepare(`SELECT bucket_hour FROM usage_segments WHERE group_id = 'home-ultra'`)
      .all() as Array<{ bucket_hour: string }>;
    expect(remainingSegs.map((r) => r.bucket_hour)).toEqual(['2026-11-08T15:00:00Z']);

    const remainingRolls = h.db.sqlite
      .prepare(`SELECT bucket_hour FROM usage_rollups WHERE group_id = 'home-ultra'`)
      .all() as Array<{ bucket_hour: string }>;
    expect(remainingRolls.map((r) => r.bucket_hour)).toEqual(['2026-11-08T15:00:00Z']);

    // DELETE /v1/admin/groups/:id succeeds with 204 and leaves 0 rows in usage_segments & usage_rollups
    const delRes = await h.req('/v1/admin/groups/home-ultra', {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    expect(delRes.status).toBe(204);
    expect(
      (
        h.db.sqlite
          .prepare(`SELECT COUNT(*) AS cnt FROM usage_segments WHERE group_id = 'home-ultra'`)
          .get() as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(
      (
        h.db.sqlite
          .prepare(`SELECT COUNT(*) AS cnt FROM usage_rollups WHERE group_id = 'home-ultra'`)
          .get() as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(floorUtcHour('2026-11-08T15:30:00Z')).toBe('2026-11-08T15:00:00Z');
  });

  it('8. recovers cleanly from concurrent CAS conflicts on POST /v1/ingest and DELETE /v1/admin/backfills/:id', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();
    const tHour = '2026-12-08T15:10:00Z';

    // Simulate concurrent insert between pre-read and commit on POST /v1/ingest -> CAS guard triggers retry round -> succeeds!
    const origBatch = h.db.batch.bind(h.db);
    let injectOnIngest = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (injectOnIngest) {
        injectOnIngest = false;
        insertTestSegment(h.db, {
          userId: 'alice',
          deviceId: aliceDeviceId,
          batchId: `${aliceDeviceId}:concurrent_winner`,
          events: [
            {
              eventId: makeEventId(8001),
              eventTs: tHour,
              model: 'gemini-4-neon',
              poolId: 'gemini',
              apiUsd: 1.5,
              quotaUsd: 1.5,
            },
          ],
        });
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const ingRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: true,
        backfill_id: 'bf_cas_retry_test',
        events: [
          makeTestUsageEvent(8001, 'gemini-4-neon', 100_000, tHour), // already inserted by concurrent winner!
          makeTestUsageEvent(8002, 'gemini-4-neon', 100_000, tHour), // new event!
        ],
      }),
    });
    h.db.batch = origBatch;
    expect(ingRes.status).toBe(200);
    const ingBody = (await ingRes.json()) as { accepted_count: number; duplicate_count: number };
    expect(ingBody.accepted_count).toBe(1);
    expect(ingBody.duplicate_count).toBe(1);

    // Simulate concurrent insert during admin backfill rollback -> CAS guard triggers retry -> zero-drift rebuild!
    let injectOnRollback = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (injectOnRollback) {
        injectOnRollback = false;
        insertTestSegment(h.db, {
          userId: 'alice',
          deviceId: aliceDeviceId,
          batchId: `${aliceDeviceId}:concurrent_during_rb`,
          events: [
            {
              eventId: makeEventId(8003),
              eventTs: '2026-12-08T15:20:00Z',
              model: 'gemini-4-neon',
              poolId: 'gemini',
              apiUsd: 2.5,
              quotaUsd: 2.5,
            },
          ],
        });
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const rbRes = await h.req('/v1/admin/backfills/bf_cas_retry_test?group_id=home-ultra', {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    h.db.batch = origBatch;
    expect(rbRes.status).toBe(200);
    const rbBody = (await rbRes.json()) as { deleted_count: number; has_more: boolean };
    expect(rbBody.deleted_count).toBe(1);
    expect(rbBody.has_more).toBe(false);

    // Rollup retains exact sum of 8001 ($1.50) + 8003 ($2.50) = $4.00!
    const roll = h.db.sqlite
      .prepare(
        `SELECT quota_nano_usd, step_count FROM usage_rollups WHERE group_id = 'home-ultra' AND bucket_hour = '2026-12-08T15:00:00Z'`,
      )
      .get() as { quota_nano_usd: number; step_count: number };
    expect(roll.step_count).toBe(2);
    expect(roll.quota_nano_usd).toBe(4_000_000_000);
  });

  it('9. P1-1: CAS exhaustion across all retry rounds returns 503 ingest_conflict_retry and never advances logs_flushed_until', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    const nowMs = h.getNowMs();
    const initialFlushRow = h.db.sqlite
      .prepare(
        `SELECT logs_flushed_until FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`,
      )
      .get(aliceDeviceId) as { logs_flushed_until: string };
    const advancedFlushIso = toUtcIso(nowMs + 60_000);

    const origBatch = h.db.batch.bind(h.db);
    let writeCasAttempts = 0;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      const firstSql = (stmts[0] as unknown as { sql?: string })?.sql ?? '';
      if (firstSql.includes('UPDATE groups') && firstSql.includes('usage_version')) {
        writeCasAttempts += 1;
        h.db.sqlite
          .prepare(
            `UPDATE groups SET usage_version = usage_version + 1 WHERE group_id = 'home-ultra'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const res = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        batch_id: 'batch_cas_exhaustion',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: advancedFlushIso,
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(9101, 'gemini-4-neon', 100_000, '2026-12-08T15:10:00Z')],
      }),
    });
    h.db.batch = origBatch;

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('ingest_conflict_retry');
    expect(writeCasAttempts).toBe(5); // INGEST_MAX_CAS_ROUNDS

    const afterFlushRow = h.db.sqlite
      .prepare(
        `SELECT logs_flushed_until FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`,
      )
      .get(aliceDeviceId) as { logs_flushed_until: string };
    expect(afterFlushRow.logs_flushed_until).toBe(initialFlushRow.logs_flushed_until);

    const segCount = (
      h.db.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM usage_segments WHERE group_id = 'home-ultra'`)
        .get() as { cnt: number }
    ).cnt;
    expect(segCount).toBe(0);
  });

  it('10. P1-2: partial batch retry accepts previously rejected future_timestamp event without duplicating accepted sibling', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    // nowMs = 2026-12-08T15:30:00Z; maxFutureMs = 15:32:00Z
    const e1Ts = '2026-12-08T15:30:00Z';
    const e2Ts = '2026-12-08T15:33:00Z'; // +180s > +120s -> rejected on first attempt

    const payload = {
      schema_version: '2.1.0',
      batch_id: 'batch_partial_retry_same_id',
      client_sent_at: '2026-12-08T15:30:00Z',
      logs_flushed_until: '2026-12-08T15:30:00Z',
      agent_version: '2.1.0',
      is_backfill: false,
      events: [
        makeTestUsageEvent(9201, 'gemini-4-neon', 100_000, e1Ts), // $1.50
        makeTestUsageEvent(9202, 'gemini-4-neon', 200_000, e2Ts), // $3.00
      ],
    };

    const r1 = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify(payload),
    });
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as {
      accepted_count: number;
      duplicate_count: number;
      rejected: Array<{ index: number; event_id: string | null; error_code: string }>;
    };
    expect(j1.accepted_count).toBe(1);
    expect(j1.duplicate_count).toBe(0);
    expect(j1.rejected).toEqual([
      expect.objectContaining({
        index: 1,
        event_id: makeEventId(9202),
        error_code: 'future_timestamp',
      }),
    ]);

    // Advance server clock by 2 minutes so e2Ts (+60s) is now within +120s window, then resend EXACT same payload & batch_id
    h.advanceNowMs(2 * 60_000);
    const r2 = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify(payload),
    });
    expect(r2.status).toBe(200);
    const j2 = (await r2.json()) as {
      accepted_count: number;
      duplicate_count: number;
      rejected: unknown[];
    };
    expect(j2.accepted_count).toBe(1);
    expect(j2.duplicate_count).toBe(1);
    expect(j2.rejected).toEqual([]);

    const segs = h.db.sqlite
      .prepare(`SELECT events_json FROM usage_segments WHERE group_id = 'home-ultra'`)
      .all() as Array<{ events_json: string }>;
    const storedIds = segs.flatMap((s) =>
      (JSON.parse(s.events_json) as Array<{ id: string }>).map((e) => e.id),
    );
    expect(storedIds.sort()).toEqual([makeEventId(9201), makeEventId(9202)].sort());

    const rollup = h.db.sqlite
      .prepare(
        `SELECT step_count, quota_nano_usd FROM usage_rollups WHERE group_id = 'home-ultra' AND bucket_hour = '2026-12-08T15:00:00Z'`,
      )
      .get() as { step_count: number; quota_nano_usd: number };
    expect(rollup.step_count).toBe(2);
    expect(rollup.quota_nano_usd).toBe(4_500_000_000); // $1.50 + $3.00
  });

  it('11. P1-3: deduplicates same event_id across adjacent UTC hours (±2h window) without double-counting rollups', async () => {
    const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const nowIso = toUtcIso(h.getNowMs());

    const r1 = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        batch_id: 'batch_cross_hour_1',
        client_sent_at: nowIso,
        logs_flushed_until: nowIso,
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(9301, 'gemini-4-neon', 100_000, '2026-12-08T14:59:59Z')],
      }),
    });
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as { accepted_count: number }).accepted_count).toBe(1);

    // Same event_id re-submitted with revised timestamp across UTC hour boundary (15:00:01Z)
    const r2 = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        batch_id: 'batch_cross_hour_2',
        client_sent_at: nowIso,
        logs_flushed_until: nowIso,
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(9301, 'gemini-4-neon', 100_000, '2026-12-08T15:00:01Z')],
      }),
    });
    expect(r2.status).toBe(200);
    const j2 = (await r2.json()) as { accepted_count: number; duplicate_count: number };
    expect(j2.accepted_count).toBe(0);
    expect(j2.duplicate_count).toBe(1);

    const rollups = h.db.sqlite
      .prepare(
        `SELECT bucket_hour, step_count, quota_nano_usd FROM usage_rollups WHERE group_id = 'home-ultra'`,
      )
      .all() as Array<{ bucket_hour: string; step_count: number; quota_nano_usd: number }>;
    expect(rollups).toEqual([
      {
        bucket_hour: '2026-12-08T14:00:00Z',
        step_count: 1,
        quota_nano_usd: 1_500_000_000,
      },
    ]);
  });

  it('12. P1-4: protects rollback against delete+smaller-insert ABA via groups.usage_version CAS retry', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    const hour0 = '2026-12-08T14:00:00Z';

    // Seed live segment + non-max segment (bf_aba_other) + max-key segment (bf_aba_target)
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:live_mid`,
      events: [
        {
          eventId: makeEventId(9401),
          eventTs: '2026-12-08T14:10:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 5.0,
          quotaUsd: 5.0,
        },
      ],
    });
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:bf_bbb_nonmax`,
      backfillId: 'bf_aba_other',
      events: [
        {
          eventId: makeEventId(9402),
          eventTs: '2026-12-08T14:15:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 2.0,
          quotaUsd: 2.0,
        },
      ],
    });
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:zzzz_max_key`,
      backfillId: 'bf_aba_target',
      events: [
        {
          eventId: makeEventId(9403),
          eventTs: '2026-12-08T14:20:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 3.0,
          quotaUsd: 3.0,
        },
      ],
    });

    const origBatch = h.db.batch.bind(h.db);
    let injectedAba = false;
    let casRetried = false;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      const firstSql = (stmts[0] as unknown as { sql?: string })?.sql ?? '';
      if (
        !injectedAba &&
        firstSql.includes('UPDATE groups') &&
        firstSql.includes('usage_version')
      ) {
        injectedAba = true;
        // Temporarily restore origBatch while simulating concurrent delete(non-max) + ingest(smaller-key)
        h.db.batch = origBatch;
        const delOther = await h.req('/v1/backfill/bf_aba_other', {
          method: 'DELETE',
          bearer: aliceDeviceToken,
        });
        expect(delOther.status).toBe(200);

        const ingSmaller = await h.req('/v1/ingest', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            client_sent_at: toUtcIso(h.getNowMs()),
            logs_flushed_until: toUtcIso(h.getNowMs()),
            agent_version: '2.1.0',
            is_backfill: true,
            backfill_id: 'bf_aba_target',
            events: [makeTestUsageEvent(9404, 'gemini-4-neon', 200_000, '2026-12-08T14:25:00Z')], // $3.00, sha256 < zzzz_max_key
          }),
        });
        expect(ingSmaller.status).toBe(200);

        const res = await origBatch<T>(stmts);
        if ((res[0]?.meta?.changes ?? 0) === 0) {
          casRetried = true;
        }
        return res;
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const rbRes = await h.req('/v1/backfill/bf_aba_target', {
      method: 'DELETE',
      bearer: aliceDeviceToken,
    });
    h.db.batch = origBatch;

    expect(rbRes.status).toBe(200);
    expect(casRetried).toBe(true);
    const rbBody = (await rbRes.json()) as { deleted_count: number; has_more: boolean };
    expect(rbBody.deleted_count).toBe(2); // zzzz_max_key + newly ingested smaller-key segment
    expect(rbBody.has_more).toBe(false);

    const roll = h.db.sqlite
      .prepare(
        `SELECT quota_nano_usd, step_count FROM usage_rollups WHERE group_id = 'home-ultra' AND bucket_hour = ?`,
      )
      .get(hour0) as { quota_nano_usd: number; step_count: number };
    expect(roll.step_count).toBe(1);
    expect(roll.quota_nano_usd).toBe(5_000_000_000); // exact live_mid $5.00 preserved!
  });

  it('13. P1-5: single-hour rollback with >230 remaining rollup keys stays <= 45 D1 statements/batch and preserves all rollups', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    const hour0 = '2026-12-08T14:00:00Z';

    // Seed 235 distinct (user, client_app, model) live rollup keys in hour0
    const liveEvents = Array.from({ length: 235 }, (_, i) => ({
      eventId: makeEventId(95000 + i),
      eventTs: '2026-12-08T14:05:00Z',
      clientApp: 't3-code' as const,
      model: `gemini-4-neon-k${String(i).padStart(3, '0')}`,
      poolId: 'gemini' as const,
      apiUsd: 1.0,
      quotaUsd: 1.0,
    }));
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:live_235_keys`,
      events: liveEvents,
    });

    // Seed backfill segment in the SAME hour (overlapping k000 + a backfill-only model)
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:bf_same_hour`,
      backfillId: 'bf_230keys_test',
      events: [
        {
          eventId: makeEventId(95901),
          eventTs: '2026-12-08T14:15:00Z',
          clientApp: 't3-code',
          model: 'gemini-4-neon-k000',
          poolId: 'gemini',
          apiUsd: 2.0,
          quotaUsd: 2.0,
        },
        {
          eventId: makeEventId(95902),
          eventTs: '2026-12-08T14:20:00Z',
          clientApp: 't3-code',
          model: 'gemini-4-neon-bf-only',
          poolId: 'gemini',
          apiUsd: 3.0,
          quotaUsd: 3.0,
        },
      ],
    });

    const origBatch = h.db.batch.bind(h.db);
    const batchStmtCounts: number[] = [];
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      batchStmtCounts.push(stmts.length);
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const rbRes = await h.req('/v1/backfill/bf_230keys_test', {
      method: 'DELETE',
      bearer: aliceDeviceToken,
    });
    h.db.batch = origBatch;

    expect(rbRes.status).toBe(200);
    const rbBody = (await rbRes.json()) as { deleted_count: number; has_more: boolean };
    expect(rbBody.deleted_count).toBe(2);
    expect(rbBody.has_more).toBe(false);
    expect(batchStmtCounts.length).toBeGreaterThan(0);
    for (const count of batchStmtCounts) {
      expect(count).toBeLessThanOrEqual(45);
    }

    const remainingRows = h.db.sqlite
      .prepare(
        `SELECT model, step_count, quota_nano_usd FROM usage_rollups WHERE group_id = 'home-ultra' AND bucket_hour = ?`,
      )
      .all(hour0) as Array<{ model: string; step_count: number; quota_nano_usd: number }>;
    expect(remainingRows).toHaveLength(235);
    expect(
      remainingRows.every((r) => r.step_count === 1 && r.quota_nano_usd === 1_000_000_000),
    ).toBe(true);
  });

  it('14a. P1-6a: Recent Calls drains >240 segments in 1 hour without missing lowest-batch_id newest event', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // 241 segments in the SAME hour (12:00Z), where seg_000 (lowest batch_id!) holds newest event 12:59:59Z
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:seg_000`,
      events: [
        {
          eventId: makeEventId(96000),
          eventTs: '2026-12-08T12:59:59Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.0,
          quotaUsd: 1.0,
        },
      ],
    });
    for (let i = 1; i <= 240; i++) {
      insertTestSegment(h.db, {
        userId: 'alice',
        deviceId: aliceDeviceId,
        batchId: `${aliceDeviceId}:seg_${String(i).padStart(3, '0')}`,
        events: [
          {
            eventId: makeEventId(96000 + i),
            eventTs: toUtcIso(Date.parse('2026-12-08T12:00:00Z') + i * 1000),
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 0.1,
            quotaUsd: 0.1,
          },
        ],
      });
    }

    const page1Res = await h.req('/v1/events/recent?group_id=home-ultra&cycle=0&limit=10', {
      bearer: ADMIN_TOKEN,
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as RecentEventsResponse;
    expect(page1.events).toHaveLength(10);
    expect(page1.events[0]!.event_id).toBe(makeEventId(96000));
    expect(page1.events[0]!.event_ts).toBe('2026-12-08T12:59:59Z');
    expect(page1.has_more).toBe(true);
  });

  it('14b. P1-6b: Recent Calls with sparse pool_id=3p skips >240 gemini-only segments via usage_rollups and returns older 3p event on first page', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Seed >240 gemini-only segments in newer hours (15:00Z & 14:00Z) + a 3p event in older hour (11:30Z)
    for (let i = 0; i < 125; i++) {
      insertTestSegment(h.db, {
        userId: 'alice',
        deviceId: aliceDeviceId,
        batchId: `${aliceDeviceId}:gem15_${String(i).padStart(3, '0')}`,
        events: [
          {
            eventId: makeEventId(97000 + i),
            eventTs: toUtcIso(Date.parse('2026-12-08T15:00:00Z') + i * 1000),
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 0.1,
            quotaUsd: 0.1,
          },
        ],
      });
      insertTestSegment(h.db, {
        userId: 'alice',
        deviceId: aliceDeviceId,
        batchId: `${aliceDeviceId}:gem14_${String(i).padStart(3, '0')}`,
        events: [
          {
            eventId: makeEventId(97500 + i),
            eventTs: toUtcIso(Date.parse('2026-12-08T14:00:00Z') + i * 1000),
            model: 'gemini-4-neon',
            poolId: 'gemini',
            apiUsd: 0.1,
            quotaUsd: 0.1,
          },
        ],
      });
    }
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:older_3p`,
      events: [
        {
          eventId: makeEventId(98001),
          eventTs: '2026-12-08T11:30:00Z',
          model: 'claude-sonnet-5-5',
          poolId: '3p',
          apiUsd: 2.0,
          quotaUsd: 2.0,
        },
      ],
    });

    const sparse1Res = await h.req('/v1/events/recent?group_id=home-ultra&cycle=0&pool_id=3p', {
      bearer: ADMIN_TOKEN,
    });
    expect(sparse1Res.status).toBe(200);
    const sparse1 = (await sparse1Res.json()) as RecentEventsResponse;
    expect(sparse1.events.map((e) => e.event_id)).toEqual([makeEventId(98001)]);
    expect(sparse1.has_more).toBe(false);
    expect(sparse1.next_cursor).toBeNull();
  });

  it('15. P2-1: queryBreakdownWindow executes rollups + cross-cycle-day boundary segments in ONE db.batch() with sum(items) === sum(daily[])', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    // Cycle anchor at 2026-12-06T18:30:00Z -> Day 1..2 boundary at 2026-12-07T18:30:00Z
    // Interior whole-day hour (2026-12-07T10:00Z)
    // + cross-day boundary UTC hour (2026-12-07T18:00Z -> 18:20Z Day 1, 18:40Z Day 2)
    // + edge start/end hours
    insertTestSegment(h.db, {
      userId: 'alice',
      deviceId: aliceDeviceId,
      events: [
        {
          eventId: makeEventId(99001),
          eventTs: '2026-12-07T08:45:00Z', // edge start
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.25,
          quotaUsd: 1.25,
        },
        {
          eventId: makeEventId(99002),
          eventTs: '2026-12-07T10:15:00Z', // interior full hour (rollup)
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 2.5,
          quotaUsd: 2.5,
        },
        {
          eventId: makeEventId(99003),
          eventTs: '2026-12-07T18:20:00Z', // Day 1 (cross-day segment)
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 3.0,
          quotaUsd: 3.0,
        },
        {
          eventId: makeEventId(99004),
          eventTs: '2026-12-07T18:40:00Z', // Day 2 (cross-day segment)
          model: 'claude-sonnet-5-5',
          poolId: '3p',
          apiUsd: 4.5,
          quotaUsd: 4.5,
        },
        {
          eventId: makeEventId(99005),
          eventTs: '2026-12-08T15:10:00Z', // edge end
          model: 'claude-sonnet-5-5',
          poolId: '3p',
          apiUsd: 1.75,
          quotaUsd: 1.75,
        },
      ],
    });

    const origBatch = h.db.batch.bind(h.db);
    let batchCount = 0;
    let capturedSqls: string[] = [];
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      batchCount += 1;
      capturedSqls = stmts.map((s) => (s as unknown as { sql?: string }).sql ?? '');
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const anchorMs = Date.parse('2026-12-06T18:30:00Z');
    const res = await queryBreakdownWindow(h.db, 'home-ultra', [
      {
        poolId: 'gemini',
        cycleAnchorStartMs: anchorMs,
        startIso: '2026-12-07T08:30:00Z',
        endIso: '2026-12-08T15:30:00Z',
        endInclusive: true,
      },
      {
        poolId: '3p',
        cycleAnchorStartMs: anchorMs,
        startIso: '2026-12-07T08:30:00Z',
        endIso: '2026-12-08T15:30:00Z',
        endInclusive: true,
      },
    ]);
    h.db.batch = origBatch;

    expect(batchCount).toBe(1);
    expect(capturedSqls.some((s) => s.includes('FROM usage_rollups'))).toBe(true);
    expect(capturedSqls.some((s) => s.includes('FROM usage_segments'))).toBe(true);

    const sumItemsQuota = res.items.reduce((acc, item) => acc + item.quota_usd, 0);
    const sumDailyQuota = res.daily.reduce((acc, d) => acc + d.quota_usd, 0);
    expect(sumItemsQuota).toBeCloseTo(13.0, 6);
    expect(sumDailyQuota).toBeCloseTo(sumItemsQuota, 6);
  });

  it('16. P2-2: Cron rotating cursor advances global_kv[cron_prune_cursor] across 20 groups so empty groups 1..19 never starve group #20', async () => {
    const nowIso = toUtcIso(h.getNowMs());
    const stmts: D1PreparedStatement[] = [];
    for (let i = 1; i <= 19; i++) {
      const gid = `grp-${String(i).padStart(2, '0')}`;
      stmts.push(...buildInitGroupStatements(h.db, gid, `Group ${i}`, 'pro_1x', nowIso));
    }
    await h.db.batch(stmts);
    const { aliceDeviceId } = await h.seedGroupWithMembers('grp-20', 'pro_1x');

    // Seed expired segment (> 30d) ONLY on group #20 (grp-20)
    insertTestSegment(h.db, {
      groupId: 'grp-20',
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:expired_seg`,
      events: [
        {
          eventId: makeEventId(99501),
          eventTs: '2026-10-15T12:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.0,
          quotaUsd: 1.0,
        },
      ],
    });

    // Run 1: fixed overhead + 4..5 groups * 7 calls <= 40 calls -> cursor advances cleanly (grp-20 untouched)
    const s1 = await runScheduledCleanup(h.db, h.getNowMs());
    expect(s1.d1_calls).toBeLessThanOrEqual(40);
    expect(s1.pruned_events).toBe(0);
    const cur1 = h.db.sqlite
      .prepare(`SELECT value_json FROM global_kv WHERE key = 'cron_prune_cursor'`)
      .get() as { value_json: string };
    const parsedCur1 = JSON.parse(cur1.value_json) as { last_group_id: string };
    expect(parsedCur1.last_group_id).toBe('grp-05');

    // Subsequent 3 bounded runs rotate cursor through grp-06..grp-20 -> prunes grp-20 without starvation
    let totalPruned = 0;
    for (let run = 0; run < 3; run++) {
      const s = await runScheduledCleanup(h.db, h.getNowMs());
      expect(s.d1_calls).toBeLessThanOrEqual(40);
      totalPruned += s.pruned_events;
    }
    expect(totalPruned).toBe(1);
    const curFinal = h.db.sqlite
      .prepare(`SELECT value_json FROM global_kv WHERE key = 'cron_prune_cursor'`)
      .get() as { value_json: string };
    expect(JSON.parse(curFinal.value_json)).not.toEqual(parsedCur1);

    expect(
      (
        h.db.sqlite
          .prepare(`SELECT COUNT(*) AS cnt FROM usage_segments WHERE group_id = 'grp-20'`)
          .get() as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(
      (
        h.db.sqlite
          .prepare(`SELECT COUNT(*) AS cnt FROM usage_rollups WHERE group_id = 'grp-20'`)
          .get() as { cnt: number }
      ).cnt,
    ).toBe(0);
  });

  it('17. Re-review P1: Recent Calls drains 1,861 segments in a single hour without skipping 12:59:59Z or dropping sparse 3p filter pages', async () => {
    const { aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');
    h.setNowMs(Date.parse('2026-12-08T13:05:00Z'));

    // Older hour (11:00:00Z) has a matching 3p event
    insertTestSegment(h.db, {
      groupId: 'home-ultra',
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:older_3p`,
      events: [
        {
          eventId: makeEventId(99600),
          eventTs: '2026-12-08T11:30:00Z',
          model: 'claude-sonnet-5-5',
          poolId: '3p',
          apiUsd: 0.4,
          quotaUsd: 0.4,
        },
      ],
    });

    // Insert 1,861 gemini segments in 12:00:00Z directly inside one SQLite transaction for speed;
    // the lexicographically lowest batch_id (0000) holds the newest event at 12:59:59Z!
    h.db.sqlite.exec('BEGIN');
    const ins = h.db.sqlite.prepare(
      `INSERT INTO usage_segments (group_id, bucket_hour, batch_id, user_id, device_id, os, min_ts, max_ts, event_count, events_json, ingested_nonce, ingested_at)
       VALUES (?, ?, ?, ?, ?, 'macos', ?, ?, 1, ?, 'seed', '2026-12-08T13:00:00Z')`,
    );
    for (let i = 0; i < 1861; i++) {
      const ts = i === 0 ? '2026-12-08T12:59:59Z' : '2026-12-08T12:05:00Z';
      const evJson = JSON.stringify([
        {
          id: makeEventId(99700 + i),
          ts,
          app: 'antigravity-app',
          m: 'gemini-4-hydrogen',
          p: 'gemini',
          in: 10,
          cr: 0,
          cc: 0,
          out: 5,
          an: 1000,
          qm: 1,
          qn: 1000,
        },
      ]);
      ins.run(
        'home-ultra',
        '2026-12-08T12:00:00Z',
        `${aliceDeviceId}:dense_${String(i).padStart(4, '0')}`,
        'alice',
        aliceDeviceId,
        ts,
        ts,
        evJson,
      );
    }
    h.db.sqlite.exec('COMMIT');

    // Unfiltered page 1 MUST return 12:59:59Z first (never dropped!)
    const p1 = await h.req('/v1/events/recent?group_id=home-ultra&cycle=0&limit=2', {
      bearer: ADMIN_TOKEN,
    });
    expect(p1.status).toBe(200);
    const j1 = (await p1.json()) as {
      events: Array<{ event_id: string; event_ts: string }>;
      has_more: boolean;
      next_cursor: string | null;
    };
    expect(j1.events[0]?.event_ts).toBe('2026-12-08T12:59:59Z');
    expect(j1.events[0]?.event_id).toBe(makeEventId(99700));
    expect(j1.has_more).toBe(true);

    // Sparse pool_id=3p page 1 skips 12:00:00Z Gemini-only hour via usage_rollups and returns the 11:30:00Z 3p event immediately!
    const sp1 = await h.req('/v1/events/recent?group_id=home-ultra&cycle=0&pool_id=3p&limit=10', {
      bearer: ADMIN_TOKEN,
    });
    expect(sp1.status).toBe(200);
    const sj1 = (await sp1.json()) as {
      events: Array<{ event_id: string; pool_id: string }>;
      has_more: boolean;
      next_cursor: string | null;
    };
    expect(sj1.events.map((e) => e.event_id)).toEqual([makeEventId(99600)]);
    expect(sj1.has_more).toBe(false);
    expect(sj1.next_cursor).toBeNull();
  });

  it('18. Re-review P1: duplicate event_id submitted by another member in the same group is deduplicated (no double billing or cursor collision)', async () => {
    const { aliceDeviceToken, bobEnrollCode } = await h.seedGroupWithMembers('home-ultra');
    const enrollBob = await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnrollCode,
        device_id: 'home-ultra-bob-linux',
        os: 'linux',
        agent_version: '0.4.0',
      }),
    });
    expect(enrollBob.status).toBe(200);
    const { device_token: bobDeviceToken } = (await enrollBob.json()) as { device_token: string };

    const nowIso = toUtcIso(h.getNowMs());
    const eventTs = '2026-12-08T11:45:00Z';

    const r1 = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        batch_id: 'batch_cross_member_1',
        client_sent_at: nowIso,
        logs_flushed_until: nowIso,
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(99801, 'gemini-4-neon', 1000, eventTs)],
      }),
    });
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as { accepted_count: number }).accepted_count).toBe(1);

    const r2 = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: bobDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        batch_id: 'batch_cross_member_2',
        client_sent_at: nowIso,
        logs_flushed_until: nowIso,
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(99801, 'gemini-4-neon', 1000, eventTs)],
      }),
    });
    expect(r2.status).toBe(200);
    const j2 = (await r2.json()) as { accepted_count: number; duplicate_count: number };
    expect(j2.accepted_count).toBe(0);
    expect(j2.duplicate_count).toBe(1);

    const totalSteps = h.db.sqlite
      .prepare(
        `SELECT COALESCE(SUM(step_count), 0) AS steps FROM usage_rollups WHERE group_id = 'home-ultra'`,
      )
      .get() as { steps: number };
    expect(totalSteps.steps).toBe(1);
  });

  it('19. Re-review P2: Cron pruning atomically bumps groups.usage_version so a concurrent rollback cannot subtract rollups for cron-deleted segments', async () => {
    const { aliceDeviceId, aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra');
    const expiredTs = '2026-10-15T12:00:00Z';
    const expiredHour = '2026-10-15T12:00:00Z';

    // Seed 1 live segment + 1 backfill segment in the same expired hour (total step_count = 2)
    insertTestSegment(h.db, {
      groupId: 'home-ultra',
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:live_old`,
      events: [
        {
          eventId: makeEventId(99901),
          eventTs: expiredTs,
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.0,
          quotaUsd: 1.0,
        },
      ],
    });
    insertTestSegment(h.db, {
      groupId: 'home-ultra',
      userId: 'alice',
      deviceId: aliceDeviceId,
      batchId: `${aliceDeviceId}:bf_old`,
      backfillId: 'bf_cron_race',
      events: [
        {
          eventId: makeEventId(99902),
          eventTs: expiredTs,
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.0,
          quotaUsd: 1.0,
        },
      ],
    });

    // Intercept rollback's first write batch: right before rollback commits, simulate Cron deleting
    // the expired segments (while leaving the rollup row temporarily intact, e.g. Cron hit budget before rollup delete).
    const origBatch = h.db.batch.bind(h.db);
    let injectedCronPrune = false;
    h.db.batch = (async (stmts: D1PreparedStatement[]) => {
      const sqls = stmts.map((s) => (s as unknown as { sql?: string }).sql ?? '');
      const isRollbackWrite = sqls.some((s) => s.includes('DELETE FROM usage_segments'));
      if (isRollbackWrite && !injectedCronPrune) {
        injectedCronPrune = true;
        // Simulate Cron's atomic segment-prune batch (without rollup prune yet)
        await origBatch([
          h.db
            .prepare(
              `UPDATE groups SET usage_version = usage_version + 1
               WHERE group_id = ? AND EXISTS (SELECT 1 FROM usage_segments WHERE group_id = ? AND bucket_hour < ?)`,
            )
            .bind('home-ultra', 'home-ultra', '2026-11-01T00:00:00Z'),
          h.db
            .prepare(
              `DELETE FROM usage_segments
               WHERE group_id = ? AND (bucket_hour, batch_id) IN (
                 SELECT bucket_hour, batch_id FROM usage_segments WHERE group_id = ? AND bucket_hour < ? ORDER BY bucket_hour ASC, batch_id ASC LIMIT 200
               ) RETURNING event_count`,
            )
            .bind('home-ultra', 'home-ultra', '2026-11-01T00:00:00Z'),
        ]);
      }
      return origBatch(stmts);
    }) as typeof h.db.batch;

    const rbRes = await h.req('/v1/backfill/bf_cron_race', {
      method: 'DELETE',
      bearer: aliceDeviceToken,
    });
    h.db.batch = origBatch;

    expect(injectedCronPrune).toBe(true);
    expect(rbRes.status).toBe(200);
    const rbJson = (await rbRes.json()) as { deleted_count: number; has_more: boolean };
    expect(rbJson.deleted_count).toBe(0);
    expect(rbJson.has_more).toBe(false);

    // Rollup row MUST remain untouched at step_count = 2 (NOT falsely decremented to 1!)
    const rollup = h.db.sqlite
      .prepare(
        `SELECT step_count FROM usage_rollups WHERE group_id = 'home-ultra' AND bucket_hour = ?`,
      )
      .get(expiredHour) as { step_count: number };
    expect(rollup.step_count).toBe(2);
  });
});
