import { DEFAULT_MODEL_RATES } from '@agy-fairshare/shared';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/auth.js';
import { toUtcIso } from '../src/defaults.js';
import workerEntry from '../src/index.js';
import { repriceActiveGroupsUnpricedEvents, repriceGroupUnpricedEvents } from '../src/reprice.js';
import { NANO_PER_USD, type UsageSegmentEvent } from '../src/storage/usageStore.js';
import type { ModelRates, UpstreamPriceCatalog } from '../src/types.js';
import { ADMIN_TOKEN, createServerTestHarness, makeTestUsageEvent } from './test-helpers.js';

function makeUpstreamFetch(models: {
  google?: Record<string, unknown>;
  anthropic?: Record<string, unknown>;
}): typeof fetch {
  return async (input) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/google.json')) {
      return new Response(
        JSON.stringify({
          models: {
            'gemini-helium': {
              cost: {
                text: {
                  input: { price: 1.5, cache: { read: 0.075, write: 1.5 } },
                  output: { price: 7.5 },
                },
              },
            },
            ...models.google,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', etag: '"g-reprice"' } },
      );
    }
    if (url.endsWith('/anthropic.json')) {
      return new Response(
        JSON.stringify({
          models: {
            'claude-opus-5-5': {
              cost: {
                text: {
                  input: { price: 4.0, cache: { read: 0.2, write: { '5m': 5.0 } } },
                  output: { price: 20.0 },
                },
              },
            },
            ...models.anthropic,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', etag: '"a-reprice"' } },
      );
    }
    return new Response('not found', { status: 404 });
  };
}

describe('Historical u:1 repricing: CAS, 0-SCAN, mixed segments, alias/cross-pool, rollback, budget, session guard', () => {
  it('reprices same-model, alias, and cross-pool (gemini -> 3p) events in mixed segments while keeping already-priced events untouched, cleaning ghost rollups, invalidating caches, and preserving alerts', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T12:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');

      // Seed an alert baseline that MUST NEVER be deleted by repricing
      h.db.sqlite
        .prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           VALUES ('home-ultra', 'alert:alice:gemini:5h', '{"window_key":"w","last_level":"WARN_80","last_pct":82,"last_notified_at":null}', '2026-12-18T11:55:00Z')`,
        )
        .run();

      const ts = '2026-12-18T11:30:00Z';
      const ingestRes = await h.req('/v1/ingest', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          client_sent_at: '2026-12-18T12:00:00Z',
          logs_flushed_until: '2026-12-18T12:00:00Z',
          agent_version: '0.1.0-beta.4',
          is_backfill: false,
          events: [
            // Already priced event (u absent) -> MUST remain 100% untouched
            makeTestUsageEvent(1001, 'gemini-4-neon', 100_000, ts),
            // 1. Same-model unpriced event
            makeTestUsageEvent(1002, 'brand-same-model', 1_000_000, ts),
            // 2. Alias unpriced event (will alias to gemini-helium)
            makeTestUsageEvent(1003, 'legacy-helium-alias', 1_000_000, ts),
            // 3. Cross-pool unpriced event (initially fallback gemini -> will become 3p with 2.0x multiplier)
            makeTestUsageEvent(1004, 'mystery-3p-model', 1_000_000, ts),
          ],
        }),
      });
      expect(ingestRes.status).toBe(200);

      // Snapshot the already-priced event before repricing
      const segBefore = h.db.sqlite
        .prepare(`SELECT events_json FROM usage_segments WHERE group_id = 'home-ultra'`)
        .get() as { events_json: string };
      const eventsBefore = JSON.parse(segBefore.events_json) as UsageSegmentEvent[];
      const neonBefore = eventsBefore.find((e) => e.m === 'gemini-4-neon');
      expect(neonBefore).toBeDefined();
      expect(neonBefore?.u).toBeUndefined();

      // Populate state_cache & breakdown_cache:c0 before repricing
      const dashBefore = await h.req('/v1/dashboard?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      expect(dashBefore.status).toBe(200);
      const bdBefore = await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      expect(bdBefore.status).toBe(200);
      expect(h.hasKv('home-ultra', 'state_cache')).toBe(true);
      expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);

      const verBeforeRow = h.db.sqlite
        .prepare(
          `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
        )
        .get() as { v: number };
      const verBefore = verBeforeRow.v;

      const updatedRates: ModelRates = {
        ...DEFAULT_MODEL_RATES,
        aliases: {
          ...DEFAULT_MODEL_RATES.aliases,
          'legacy-helium-alias': 'gemini-helium',
        },
        models: {
          ...DEFAULT_MODEL_RATES.models,
          // Deliberately change gemini-4-neon price to prove already-priced event is NOT repriced!
          'gemini-4-neon': {
            ...DEFAULT_MODEL_RATES.models['gemini-4-neon']!,
            output_per_1m_usd: 999.0,
          },
          'brand-same-model': {
            pool_id: 'gemini',
            input_per_1m_usd: 1.0,
            cache_read_per_1m_usd: 0.1,
            cache_creation_per_1m_usd: 1.0,
            output_per_1m_usd: 4.0,
            quota_multiplier: 1.0,
            price_source: 'custom',
          },
          'mystery-3p-model': {
            pool_id: '3p',
            input_per_1m_usd: 2.0,
            cache_read_per_1m_usd: 0.2,
            cache_creation_per_1m_usd: 2.0,
            output_per_1m_usd: 12.0,
            quota_multiplier: 2.0,
            price_source: 'custom',
          },
        },
      };

      const putRes = await h.req('/v1/admin/rates?group_id=home-ultra', {
        method: 'PUT',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify(updatedRates),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as {
        state_version: number;
        repriced_events: number;
      };
      expect(putJson.repriced_events).toBe(3);
      expect(putJson.state_version).toBeGreaterThan(verBefore);

      // Verify state_version in response matches DB exactly
      const verAfterRow = h.db.sqlite
        .prepare(
          `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
        )
        .get() as { v: number };
      expect(putJson.state_version).toBe(verAfterRow.v);

      // Verify state_cache & breakdown_cache invalidated, alerts preserved, zero webhooks
      expect(h.hasKv('home-ultra', 'state_cache')).toBe(false);
      expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(false);
      expect(h.hasKv('home-ultra', 'alert:alice:gemini:5h')).toBe(true);
      expect(h.webhooks).toHaveLength(0);

      // Verify usage_segments: already-priced event untouched, 3 u:1 events accurately updated
      const segAfter = h.db.sqlite
        .prepare(`SELECT events_json FROM usage_segments WHERE group_id = 'home-ultra'`)
        .get() as { events_json: string };
      expect(segAfter.events_json).not.toContain('"u":1');
      const eventsAfter = JSON.parse(segAfter.events_json) as UsageSegmentEvent[];
      expect(eventsAfter).toHaveLength(4);

      const neonAfter = eventsAfter.find((e) => e.m === 'gemini-4-neon');
      expect(neonAfter).toEqual(neonBefore);

      const sameAfter = eventsAfter.find((e) => e.m === 'brand-same-model')!;
      expect(sameAfter.p).toBe('gemini');
      expect(sameAfter.u).toBeUndefined();
      expect(sameAfter.an).toBe(4 * NANO_PER_USD);
      expect(sameAfter.qn).toBe(4 * NANO_PER_USD);

      const aliasAfter = eventsAfter.find((e) => e.m === 'gemini-helium')!;
      expect(aliasAfter.p).toBe('gemini');
      expect(aliasAfter.u).toBeUndefined();
      expect(aliasAfter.an).toBe(7.5 * NANO_PER_USD);
      expect(aliasAfter.qn).toBe(7.5 * NANO_PER_USD);

      const crossAfter = eventsAfter.find((e) => e.m === 'mystery-3p-model')!;
      expect(crossAfter.p).toBe('3p');
      expect(crossAfter.u).toBeUndefined();
      expect(crossAfter.qm).toBe(2.0);
      expect(crossAfter.an).toBe(12 * NANO_PER_USD);
      expect(crossAfter.qn).toBe(24 * NANO_PER_USD);

      // Verify usage_rollups: zero ghost rows, zero unpriced_count, exact sums
      const rollups = h.db.sqlite
        .prepare(
          `SELECT pool_id, model, api_nano_usd, quota_nano_usd, step_count, unpriced_count
           FROM usage_rollups WHERE group_id = 'home-ultra'
           ORDER BY pool_id ASC, model ASC`,
        )
        .all() as Array<{
        pool_id: string;
        model: string;
        api_nano_usd: number;
        quota_nano_usd: number;
        step_count: number;
        unpriced_count: number;
      }>;
      expect(rollups).toEqual([
        {
          pool_id: '3p',
          model: 'mystery-3p-model',
          api_nano_usd: 12 * NANO_PER_USD,
          quota_nano_usd: 24 * NANO_PER_USD,
          step_count: 1,
          unpriced_count: 0,
        },
        {
          pool_id: 'gemini',
          model: 'brand-same-model',
          api_nano_usd: 4 * NANO_PER_USD,
          quota_nano_usd: 4 * NANO_PER_USD,
          step_count: 1,
          unpriced_count: 0,
        },
        {
          pool_id: 'gemini',
          model: 'gemini-4-neon',
          api_nano_usd: neonBefore!.an,
          quota_nano_usd: neonBefore!.qn,
          step_count: 1,
          unpriced_count: 0,
        },
        {
          pool_id: 'gemini',
          model: 'gemini-helium',
          api_nano_usd: 7.5 * NANO_PER_USD,
          quota_nano_usd: 7.5 * NANO_PER_USD,
          step_count: 1,
          unpriced_count: 0,
        },
      ]);

      // observed_models MUST NOT contain ghost alias 'legacy-helium-alias'
      const ratesGet = await h.req('/v1/admin/rates?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      expect(ratesGet.status).toBe(200);
      const ratesJson = (await ratesGet.json()) as { observed_models: string[] };
      expect(ratesJson.observed_models).toEqual([
        'brand-same-model',
        'gemini-4-neon',
        'gemini-helium',
        'mystery-3p-model',
      ]);
    } finally {
      h.close();
    }
  });

  it('maintains 100% backfill rollback consistency after cross-pool repricing (zero negative or ghost rollup rows)', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T12:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');
      const ts = '2026-12-18T11:15:00Z';

      // 1. Ingest a live priced event in the same hour
      expect(
        (
          await h.req('/v1/ingest', {
            method: 'POST',
            bearer: aliceDeviceToken,
            body: JSON.stringify({
              schema_version: '2.1.0',
              client_sent_at: '2026-12-18T12:00:00Z',
              logs_flushed_until: '2026-12-18T12:00:00Z',
              agent_version: '0.1.0-beta.4',
              is_backfill: false,
              events: [makeTestUsageEvent(2001, 'gemini-4-neon', 500_000, ts)],
            }),
          })
        ).status,
      ).toBe(200);

      // 2. Ingest a backfill batch with unknown model (lands in gemini pool with u: 1)
      const backfillId = 'bf_reprice_rollback_1';
      expect(
        (
          await h.req('/v1/ingest', {
            method: 'POST',
            bearer: aliceDeviceToken,
            body: JSON.stringify({
              schema_version: '2.1.0',
              client_sent_at: '2026-12-18T12:00:00Z',
              logs_flushed_until: '2026-12-18T12:00:00Z',
              agent_version: '0.1.0-beta.4',
              is_backfill: true,
              backfill_id: backfillId,
              events: [makeTestUsageEvent(2002, 'unknown-bf-model', 1_000_000, ts)],
            }),
          })
        ).status,
      ).toBe(200);

      // 3. Reprice unknown-bf-model via alias to claude-opus-5-5 (cross-pool gemini -> 3p)
      const putRes = await h.req('/v1/admin/rates?group_id=home-ultra', {
        method: 'PUT',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          ...DEFAULT_MODEL_RATES,
          aliases: {
            ...DEFAULT_MODEL_RATES.aliases,
            'unknown-bf-model': 'claude-opus-5-5',
          },
        }),
      });
      expect(putRes.status).toBe(200);
      expect(((await putRes.json()) as { repriced_events: number }).repriced_events).toBe(1);

      // Verify backfill event is now in 3p pool under claude-opus-5-5
      const midRollups = h.db.sqlite
        .prepare(
          `SELECT pool_id, model, step_count, unpriced_count FROM usage_rollups WHERE group_id = 'home-ultra' ORDER BY pool_id`,
        )
        .all();
      expect(midRollups).toEqual([
        { pool_id: '3p', model: 'claude-opus-5-5', step_count: 1, unpriced_count: 0 },
        { pool_id: 'gemini', model: 'gemini-4-neon', step_count: 1, unpriced_count: 0 },
      ]);

      // 4. Roll back the backfill batch -> 3p rollup cleanly deleted (0 ghost/negative rows), live gemini rollup untouched
      const rbRes = await h.req(`/v1/backfill/${backfillId}`, {
        method: 'DELETE',
        bearer: aliceDeviceToken,
      });
      expect(rbRes.status).toBe(200);
      expect(((await rbRes.json()) as { deleted_count: number }).deleted_count).toBe(1);

      const finalRollups = h.db.sqlite
        .prepare(
          `SELECT pool_id, model, step_count, unpriced_count, api_nano_usd, quota_nano_usd
           FROM usage_rollups WHERE group_id = 'home-ultra'`,
        )
        .all() as Array<{
        pool_id: string;
        model: string;
        step_count: number;
        unpriced_count: number;
        api_nano_usd: number;
        quota_nano_usd: number;
      }>;
      expect(finalRollups).toHaveLength(1);
      expect(finalRollups[0]!.pool_id).toBe('gemini');
      expect(finalRollups[0]!.model).toBe('gemini-4-neon');
      expect(finalRollups[0]!.step_count).toBe(1);
      expect(finalRollups[0]!.unpriced_count).toBe(0);
    } finally {
      h.close();
    }
  });

  it('ignored_patterns safety: adding ignored pattern matching an existing u:1 model leaves usage_segments intact', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T12:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');
      const ts = '2026-12-18T11:45:00Z';

      expect(
        (
          await h.req('/v1/ingest', {
            method: 'POST',
            bearer: aliceDeviceToken,
            body: JSON.stringify({
              schema_version: '2.1.0',
              client_sent_at: '2026-12-18T12:00:00Z',
              logs_flushed_until: '2026-12-18T12:00:00Z',
              agent_version: '0.1.0-beta.4',
              is_backfill: false,
              events: [makeTestUsageEvent(3001, 'noise-model-xyz', 5000, ts)],
            }),
          })
        ).status,
      ).toBe(200);

      const putRes = await h.req('/v1/admin/config?group_id=home-ultra', {
        method: 'PUT',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          model_rates: {
            ...DEFAULT_MODEL_RATES,
            ignored_patterns: [...DEFAULT_MODEL_RATES.ignored_patterns, '*noise-model*'],
          },
        }),
      });
      expect(putRes.status).toBe(200);
      expect(((await putRes.json()) as { repriced_events: number }).repriced_events).toBe(0);

      // Segment and event_count > 0 remain 100% intact
      const seg = h.db.sqlite
        .prepare(
          `SELECT event_count, events_json FROM usage_segments WHERE group_id = 'home-ultra'`,
        )
        .get() as { event_count: number; events_json: string };
      expect(seg.event_count).toBe(1);
      expect(seg.events_json).toContain('noise-model-xyz');
      expect(seg.events_json).toContain('"u":1');
    } finally {
      h.close();
    }
  });

  it('POST /v1/admin/rates/sync reprices even when changed === false (self-heal) and updates observed_models before returning', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T12:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');
      const ts = '2026-12-18T11:20:00Z';

      // Ingest unknown model without upstream sync configured
      expect(
        (
          await h.req('/v1/ingest', {
            method: 'POST',
            bearer: aliceDeviceToken,
            body: JSON.stringify({
              schema_version: '2.1.0',
              client_sent_at: '2026-12-18T12:00:00Z',
              logs_flushed_until: '2026-12-18T12:00:00Z',
              agent_version: '0.1.0-beta.4',
              is_backfill: false,
              events: [makeTestUsageEvent(4001, 'new-anthropic-v9', 1_000_000, ts)],
            }),
          })
        ).status,
      ).toBe(200);

      // Upstream now knows new-anthropic-v9 under anthropic (3p pool)
      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeUpstreamFetch({
        anthropic: {
          'new-anthropic-v9': {
            cost: {
              text: {
                input: { price: 3.0, cache: { read: 0.15, write: 3.5 } },
                output: { price: 15.0 },
              },
            },
          },
        },
      });

      const sync1 = await h.req('/v1/admin/rates/sync?group_id=home-ultra', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
      });
      expect(sync1.status).toBe(200);
      const sync1Json = (await sync1.json()) as {
        changed: boolean;
        repriced_events: number;
        observed_models: string[];
      };
      expect(sync1Json.changed).toBe(true);
      expect(sync1Json.repriced_events).toBe(1);
      expect(sync1Json.observed_models).toContain('new-anthropic-v9');

      // Verify migrated from fallback gemini pool -> 3p pool with zero ghost row
      const rollups = h.db.sqlite
        .prepare(`SELECT pool_id, model, api_nano_usd, unpriced_count FROM usage_rollups`)
        .all();
      expect(rollups).toEqual([
        {
          pool_id: '3p',
          model: 'new-anthropic-v9',
          api_nano_usd: 15 * NANO_PER_USD,
          unpriced_count: 0,
        },
      ]);

      // Self-heal test: simulate a leftover u:1 segment for new-anthropic-v9 even though catalog won't change
      h.db.sqlite
        .prepare(
          `INSERT INTO usage_segments (group_id, bucket_hour, batch_id, user_id, device_id, os, min_ts, max_ts, event_count, events_json, ingested_nonce, ingested_at)
           VALUES ('home-ultra', '2026-12-18T10:00:00Z', 'dev_manual:selfheal', 'alice', (SELECT device_id FROM devices WHERE group_id = 'home-ultra' AND user_id = 'alice' LIMIT 1), 'macos', '2026-12-18T10:15:00Z', '2026-12-18T10:15:00Z', 1, ?, 'n1', '2026-12-18T10:16:00Z')`,
        )
        .run(
          JSON.stringify([
            {
              id: '0'.repeat(63) + 'f',
              ts: '2026-12-18T10:15:00Z',
              app: 't3-code',
              m: 'new-anthropic-v9',
              p: 'gemini',
              in: 0,
              cr: 0,
              cc: 0,
              out: 1_000_000,
              an: 5 * NANO_PER_USD,
              qm: 1,
              qn: 5 * NANO_PER_USD,
              u: 1,
            },
          ]),
        );
      h.db.sqlite
        .prepare(
          `INSERT INTO usage_rollups (group_id, pool_id, bucket_hour, user_id, client_app, model, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_nano_usd, quota_nano_usd, step_count, unpriced_count, updated_at)
           VALUES ('home-ultra', 'gemini', '2026-12-18T10:00:00Z', 'alice', 't3-code', 'new-anthropic-v9', 0, 0, 0, 1000000, ?, ?, 1, 1, '2026-12-18T10:16:00Z')`,
        )
        .run(5 * NANO_PER_USD, 5 * NANO_PER_USD);

      const sync2 = await h.req('/v1/admin/rates/sync?group_id=home-ultra', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
      });
      expect(sync2.status).toBe(200);
      const sync2Json = (await sync2.json()) as { changed: boolean; repriced_events: number };
      expect(sync2Json.changed).toBe(false);
      expect(sync2Json.repriced_events).toBe(1);
    } finally {
      h.close();
    }
  });

  it('global PUT /v1/admin/rates, global POST /v1/admin/rates/sync, 1-read short-circuit, and scheduled() stay strictly under D1 budget (< 46 queries)', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T12:00:00Z' });
    try {
      const g1 = await h.seedGroupWithMembers('grp-a', 'ultra_20x');
      const g2 = await h.seedGroupWithMembers('grp-b', 'pro_1x');
      const ts = '2026-12-18T11:30:00Z';

      // 1-read short-circuit when 0 groups have unpriced rollups
      const qBeforeEmpty = h.db.queryCount;
      const emptyRes = await repriceActiveGroupsUnpricedEvents(h.db, {
        nowMs: h.getNowMs(),
        upstreamCatalog: null,
        maxD1Calls: 30,
      });
      expect(emptyRes).toEqual({
        repricedEvents: 0,
        modifiedGroups: 0,
        d1Calls: 1,
        hasMore: false,
        stateVersionBumped: false,
      });
      expect(h.db.queryCount - qBeforeEmpty).toBe(1);

      // Ingest unpriced model into both groups
      for (const [idx, token] of [g1.aliceDeviceToken, g2.aliceDeviceToken].entries()) {
        expect(
          (
            await h.req('/v1/ingest', {
              method: 'POST',
              bearer: token,
              body: JSON.stringify({
                schema_version: '2.1.0',
                client_sent_at: '2026-12-18T12:00:00Z',
                logs_flushed_until: '2026-12-18T12:00:00Z',
                agent_version: '0.1.0-beta.4',
                is_backfill: false,
                events: [makeTestUsageEvent(5001 + idx, 'global-rate-model', 1_000_000, ts)],
              }),
            })
          ).status,
        ).toBe(200);
      }

      // 1-read short-circuit when unpriced model still has no matching rate
      const qBeforeNoMatch = h.db.queryCount;
      const noMatchRes = await repriceGroupUnpricedEvents(h.db, 'grp-a', {
        nowMs: h.getNowMs(),
        modelRates: DEFAULT_MODEL_RATES,
        upstreamCatalog: null,
        maxD1Calls: 28,
      });
      expect(noMatchRes.repricedEvents).toBe(0);
      expect(noMatchRes.d1Calls).toBe(1);
      expect(h.db.queryCount - qBeforeNoMatch).toBe(1);

      // Global PUT /v1/admin/rates reprices BOTH active groups within < 46 D1 queries
      const qBeforeGlobalPut = h.db.queryCount;
      const globalPut = await h.req('/v1/admin/rates', {
        method: 'PUT',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          ...DEFAULT_MODEL_RATES,
          models: {
            ...DEFAULT_MODEL_RATES.models,
            'global-rate-model': {
              pool_id: 'gemini',
              input_per_1m_usd: 1.0,
              cache_read_per_1m_usd: 0.1,
              cache_creation_per_1m_usd: 1.0,
              output_per_1m_usd: 6.0,
              quota_multiplier: 1.0,
              price_source: 'custom',
            },
          },
        }),
      });
      const globalPutQueries = h.db.queryCount - qBeforeGlobalPut;
      expect(globalPut.status).toBe(200);
      expect(((await globalPut.json()) as { repriced_events: number }).repriced_events).toBe(2);
      expect(globalPutQueries).toBeLessThan(46);

      // Now ingest another unknown model into both groups and test global POST /v1/admin/rates/sync
      for (const [idx, token] of [g1.aliceDeviceToken, g2.aliceDeviceToken].entries()) {
        expect(
          (
            await h.req('/v1/ingest', {
              method: 'POST',
              bearer: token,
              body: JSON.stringify({
                schema_version: '2.1.0',
                client_sent_at: '2026-12-18T12:00:00Z',
                logs_flushed_until: '2026-12-18T12:00:00Z',
                agent_version: '0.1.0-beta.4',
                is_backfill: false,
                events: [makeTestUsageEvent(5101 + idx, 'global-sync-model', 1_000_000, ts)],
              }),
            })
          ).status,
        ).toBe(200);
      }

      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeUpstreamFetch({
        google: {
          'global-sync-model': {
            cost: {
              text: {
                input: { price: 1.0, cache: { read: 0.05, write: 1.0 } },
                output: { price: 8.0 },
              },
            },
          },
        },
      });

      const qBeforeGlobalSync = h.db.queryCount;
      const globalSync = await h.req('/v1/admin/rates/sync', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
      });
      const globalSyncQueries = h.db.queryCount - qBeforeGlobalSync;
      expect(globalSync.status).toBe(200);
      expect(((await globalSync.json()) as { repriced_events: number }).repriced_events).toBe(2);
      expect(globalSyncQueries).toBeLessThan(46);

      // Test scheduled() sequential execution: cleanup -> sync -> reprice strictly <= 46 queries
      h.env.UPSTREAM_PRICE_SYNC_FETCH = undefined;
      expect(
        (
          await h.req('/v1/ingest', {
            method: 'POST',
            bearer: g1.aliceDeviceToken,
            body: JSON.stringify({
              schema_version: '2.1.0',
              client_sent_at: '2026-12-18T12:00:00Z',
              logs_flushed_until: '2026-12-18T12:00:00Z',
              agent_version: '0.1.0-beta.4',
              is_backfill: false,
              events: [makeTestUsageEvent(5201, 'cron-sync-model', 1_000_000, ts)],
            }),
          })
        ).status,
      ).toBe(200);

      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeUpstreamFetch({
        google: {
          'cron-sync-model': {
            cost: {
              text: {
                input: { price: 1.0, cache: { read: 0.05, write: 1.0 } },
                output: { price: 9.0 },
              },
            },
          },
        },
      });

      const waitPromises: Promise<unknown>[] = [];
      const qBeforeCron = h.db.queryCount;
      await workerEntry.scheduled({ scheduledTime: h.getNowMs() } as ScheduledController, h.env, {
        waitUntil(p: Promise<unknown>) {
          waitPromises.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext);
      await Promise.all(waitPromises);
      const cronQueries = h.db.queryCount - qBeforeCron;
      expect(cronQueries).toBeLessThanOrEqual(46);

      const cronRollup = h.db.sqlite
        .prepare(
          `SELECT api_nano_usd, unpriced_count FROM usage_rollups WHERE group_id = 'grp-a' AND model = 'cron-sync-model'`,
        )
        .get() as { api_nano_usd: number; unpriced_count: number };
      expect(cronRollup).toEqual({
        api_nano_usd: 9 * NANO_PER_USD,
        unpriced_count: 0,
      });
    } finally {
      h.close();
    }
  });

  it('rejects revoked admin session before reprice commit with 401 and commits zero unguarded writes', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T12:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');
      const ts = '2026-12-18T11:30:00Z';

      expect(
        (
          await h.req('/v1/ingest', {
            method: 'POST',
            bearer: aliceDeviceToken,
            body: JSON.stringify({
              schema_version: '2.1.0',
              client_sent_at: '2026-12-18T12:00:00Z',
              logs_flushed_until: '2026-12-18T12:00:00Z',
              agent_version: '0.1.0-beta.4',
              is_backfill: false,
              events: [makeTestUsageEvent(6001, 'revoked-session-model', 1_000_000, ts)],
            }),
          })
        ).status,
      ).toBe(200);

      // Login as admin cookie session
      const loginRes = await h.req('/v1/auth/session', {
        method: 'POST',
        sameOrigin: true,
        body: JSON.stringify({ token: ADMIN_TOKEN }),
      });
      expect(loginRes.status).toBe(200);
      const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      const rawSessionToken = adminCookie.split('=')[1]!;
      const sessionHash = await sha256Hex(rawSessionToken);

      // Case 1: Session revoked mid-flight during POST /v1/admin/rates/sync -> 401 and u:1 remains untouched
      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeUpstreamFetch({
        google: {
          'revoked-session-model': {
            cost: {
              text: {
                input: { price: 1.0, cache: { read: 0.05, write: 1.0 } },
                output: { price: 11.0 },
              },
            },
          },
        },
      });
      const baseFetch = h.env.UPSTREAM_PRICE_SYNC_FETCH;
      h.env.UPSTREAM_PRICE_SYNC_FETCH = async (input, init) => {
        h.db.sqlite.prepare(`DELETE FROM web_sessions`).run();
        return baseFetch(input, init);
      };
      const syncRevoked = await h.req('/v1/admin/rates/sync?group_id=home-ultra', {
        method: 'POST',
        cookie: adminCookie,
        sameOrigin: true,
      });
      expect(syncRevoked.status).toBe(401);

      const segAfterSyncRevoked = h.db.sqlite
        .prepare(`SELECT events_json FROM usage_segments WHERE group_id = 'home-ultra'`)
        .get() as { events_json: string };
      expect(segAfterSyncRevoked.events_json).toContain('"u":1');

      // Case 2: Direct repriceGroupUnpricedEvents with revoked adminSessionGuard -> sessionRevoked: true and zero writes
      const catalog: UpstreamPriceCatalog = {
        schema_version: '1.0.0',
        source: 'models.dev/v2.0',
        synced_at: '2026-12-18T12:00:00Z',
        last_attempt_at: '2026-12-18T12:00:00Z',
        providers: {},
        models: {
          'revoked-session-model': {
            pool_id: 'gemini',
            input_per_1m_usd: 1.0,
            cache_read_per_1m_usd: 0.05,
            cache_creation_per_1m_usd: 1.0,
            output_per_1m_usd: 11.0,
          },
        },
      };
      const repriceRevoked = await repriceGroupUnpricedEvents(h.db, 'home-ultra', {
        nowMs: h.getNowMs(),
        modelRates: DEFAULT_MODEL_RATES,
        upstreamCatalog: catalog,
        maxD1Calls: 28,
        adminSessionGuard: {
          auth: {
            kind: 'web_session',
            role: 'admin',
            authMethod: 'admin_token',
            groupId: 'home-ultra',
            userId: null,
            sessionHash,
          },
          nowIso: toUtcIso(h.getNowMs()),
        },
      });
      expect(repriceRevoked.sessionRevoked).toBe(true);
      expect(repriceRevoked.repricedEvents).toBe(0);

      const segStillUnpriced = h.db.sqlite
        .prepare(`SELECT events_json FROM usage_segments WHERE group_id = 'home-ultra'`)
        .get() as { events_json: string };
      expect(segStillUnpriced.events_json).toContain('"u":1');
    } finally {
      h.close();
    }
  });

  it('PUT /v1/admin/config reprices ONLY when model_rates is provided, and chunked D1 budget truncates & resumes cleanly', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T12:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');

      // Ingest 3 separate hourly segments with unpriced model
      const hours = ['2026-12-18T09:15:00Z', '2026-12-18T10:15:00Z', '2026-12-18T11:15:00Z'];
      for (const [i, ts] of hours.entries()) {
        expect(
          (
            await h.req('/v1/ingest', {
              method: 'POST',
              bearer: aliceDeviceToken,
              body: JSON.stringify({
                schema_version: '2.1.0',
                client_sent_at: '2026-12-18T12:00:00Z',
                logs_flushed_until: '2026-12-18T12:00:00Z',
                agent_version: '0.1.0-beta.4',
                is_backfill: false,
                events: [makeTestUsageEvent(7001 + i, 'chunked-reprice-model', 1_000_000, ts)],
              }),
            })
          ).status,
        ).toBe(200);
      }

      // 1. PUT /v1/admin/config with ONLY group_config -> does NOT reprice
      const ovRes = await h.req('/v1/admin/overview?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      const ov = (await ovRes.json()) as { group_config: Record<string, unknown> };
      const cfgOnlyRes = await h.req('/v1/admin/config?group_id=home-ultra', {
        method: 'PUT',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          group_config: { ...ov.group_config, group_name: 'Renamed Only' },
        }),
      });
      expect(cfgOnlyRes.status).toBe(200);
      const cfgOnlyJson = (await cfgOnlyRes.json()) as { repriced_events?: number };
      expect(cfgOnlyJson.repriced_events).toBeUndefined();

      // 2. Budget-constrained reprice (maxD1Calls: 9 -> 1 short-circuit + 2 read + 6 write = 1 segment max)
      const ratesWithModel: ModelRates = {
        ...DEFAULT_MODEL_RATES,
        models: {
          ...DEFAULT_MODEL_RATES.models,
          'chunked-reprice-model': {
            pool_id: 'gemini',
            input_per_1m_usd: 1.0,
            cache_read_per_1m_usd: 0.1,
            cache_creation_per_1m_usd: 1.0,
            output_per_1m_usd: 5.5,
            quota_multiplier: 1.0,
            price_source: 'custom',
          },
        },
      };
      const partial = await repriceGroupUnpricedEvents(h.db, 'home-ultra', {
        nowMs: h.getNowMs(),
        modelRates: ratesWithModel,
        upstreamCatalog: null,
        maxD1Calls: 9,
      });
      expect(partial.repricedEvents).toBe(1);
      expect(partial.hasMore).toBe(true);
      expect(partial.d1Calls).toBeLessThanOrEqual(9);

      // 3. PUT /v1/admin/config WITH model_rates finishes the remaining 2 events cleanly
      const cfgWithRates = await h.req('/v1/admin/config?group_id=home-ultra', {
        method: 'PUT',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ model_rates: ratesWithModel }),
      });
      expect(cfgWithRates.status).toBe(200);
      expect(((await cfgWithRates.json()) as { repriced_events: number }).repriced_events).toBe(2);

      // Zero unpriced rollups remain
      const remainingUnpriced = h.db.sqlite
        .prepare(`SELECT SUM(unpriced_count) AS c FROM usage_rollups WHERE group_id = 'home-ultra'`)
        .get() as { c: number };
      expect(remainingUnpriced.c).toBe(0);
    } finally {
      h.close();
    }
  });
});
