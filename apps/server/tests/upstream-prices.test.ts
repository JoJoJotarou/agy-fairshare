import {
  DEFAULT_MODEL_RATES,
  LEGACY_DEFAULT_EFFORT_SUFFIX_REGEX,
  ModelRatesSchema,
  UpstreamPriceCatalogSchema,
  UpstreamSyncStatusSchema,
} from '@agy-fairshare/shared';
import { describe, expect, it } from 'vitest';
import {
  inferFallbackPoolId,
  materializeEffectiveModelRates,
  priceUsageEvent,
  stripEffortSuffix,
} from '../src/pricing.js';
import type { ModelRates, UpstreamPriceCatalog } from '../src/types.js';
import {
  getUpstreamPriceCatalog,
  MAX_RESPONSE_BYTES,
  ON_DEMAND_SYNC_COOLDOWN_MS,
  parseModelsDevV2Provider,
  readBoundedJson,
  resolveUpstreamEntryAtDate,
  shouldTriggerOnDemandSync,
  syncUpstreamModelPrices,
  UPSTREAM_PARSER_VERSION,
  UPSTREAM_PRICE_KV_KEY,
} from '../src/upstreamPrices.js';
import { createTestD1 } from './d1Mock.js';
import { ADMIN_TOKEN, createServerTestHarness, makeTestUsageEvent } from './test-helpers.js';

function makeGoogleProviderPayload(overrides?: {
  heliumCacheWrite?: number;
  heliumScheduledCacheWrite?: number;
  carbonInput?: number;
  carbonId?: string;
  extraModels?: Record<string, unknown>;
}) {
  const carbonId = overrides?.carbonId ?? 'gemini-4-carbon';
  const carbonInput = overrides?.carbonInput ?? 4.5;
  return {
    models: {
      'gemini-helium': {
        cost: {
          text: {
            input: {
              price: 1.5,
              cache: {
                read: 0.075,
                write: overrides?.heliumCacheWrite ?? 1.5,
              },
              overrides: [
                {
                  when: {
                    date: { gte: '2027-01-12' },
                    not: { batch: { equals: true } },
                  },
                  cache: { write: overrides?.heliumScheduledCacheWrite ?? 1.875 },
                },
                // Non-standard-tier overrides MUST be ignored
                {
                  when: {
                    date: { gte: '2026-01-01' },
                    context: { gt: 200_000 },
                  },
                  price: 99.0,
                },
                {
                  when: {
                    date: { gte: '2026-01-01' },
                    service_tier: { equals: 'priority' },
                  },
                  price: 88.0,
                },
                {
                  when: {
                    date: { gte: '2026-01-01' },
                    region: { equals: 'eu' },
                  },
                  price: 77.0,
                },
                {
                  when: {
                    date: { gte: '2026-01-01' },
                    batch: { equals: true },
                  },
                  price: 0.75,
                },
              ],
            },
            output: {
              price: 7.5,
            },
          },
        },
      },
      [carbonId]: {
        cost: {
          text: {
            input: {
              price: carbonInput,
              cache: { read: carbonInput * 0.05, write: carbonInput },
            },
            output: {
              price: carbonInput * 5,
            },
          },
        },
      },
      'gemini-pro': {
        cost: {
          text: {
            input: { price: 2.5, cache: { read: 0.125, write: 2.5 } },
            output: { price: 12.5 },
          },
        },
      },
      // Audio / music models without cost.text MUST be skipped cleanly
      'lyria-music-001': {
        cost: {
          audio: { output: { price: 0.06 } },
        },
      },
      'chirp-audio-002': {
        cost: {
          text: { input: { price: -1 }, output: { price: 1 } },
        },
      },
      ...overrides?.extraModels,
    },
  };
}

function makeAnthropicProviderPayload(overrides?: {
  opus5m?: number;
  extraModels?: Record<string, unknown>;
}) {
  return {
    models: {
      'claude-opus-5-5': {
        cost: {
          text: {
            input: {
              price: 4.0,
              cache: {
                read: 0.2,
                write: { '5m': overrides?.opus5m ?? 5.0, '1h': 8.0 },
              },
            },
            output: {
              price: 20.0,
            },
          },
        },
      },
      'claude-sonnet-5-5': {
        cost: {
          text: {
            input: {
              price: 2.0,
              cache: {
                read: 0.1,
                write: { '10m': 3.5, '1h': 4.0 },
              },
            },
            output: {
              price: 10.0,
            },
          },
        },
      },
      ...overrides?.extraModels,
    },
  };
}

function makeMockUpstreamFetch(handlers: {
  google?: (reqHeaders: Headers) => Response | Promise<Response>;
  anthropic?: (reqHeaders: Headers) => Response | Promise<Response>;
  onCall?: (url: string, headers: Headers) => void;
}): typeof fetch {
  return async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    handlers.onCall?.(url, headers);
    if (url.endsWith('/google.json')) {
      if (handlers.google) return handlers.google(headers);
      return new Response(JSON.stringify(makeGoogleProviderPayload()), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"g-v1"' },
      });
    }
    if (url.endsWith('/anthropic.json')) {
      if (handlers.anthropic) return handlers.anthropic(headers);
      return new Response(JSON.stringify(makeAnthropicProviderPayload()), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"a-v1"' },
      });
    }
    return new Response('not found', { status: 404 });
  };
}

describe('upstream prices parser, bounded reader, scheduled overrides & sync resilience', () => {
  it('parses Google (with date-gated overrides & skipping audio/music) and Anthropic (5m/min cache.write)', () => {
    const google = parseModelsDevV2Provider(makeGoogleProviderPayload(), 'gemini');
    expect(google.ok).toBe(true);
    if (!google.ok) return;

    expect(Object.keys(google.models)).toEqual(['gemini-4-carbon', 'gemini-helium', 'gemini-pro']);
    expect(google.models['lyria-music-001']).toBeUndefined();
    expect(google.models['chirp-audio-002']).toBeUndefined();

    const helium = google.models['gemini-helium']!;
    expect(helium.pool_id).toBe('gemini');
    expect(helium.input_per_1m_usd).toBe(1.5);
    expect(helium.cache_read_per_1m_usd).toBe(0.075);
    expect(helium.cache_creation_per_1m_usd).toBe(1.5);
    expect(helium.output_per_1m_usd).toBe(7.5);
    expect(helium.scheduled_overrides).toEqual([
      { effective_from: '2027-01-12', cache_creation_per_1m_usd: 1.875 },
    ]);

    const anthropic = parseModelsDevV2Provider(makeAnthropicProviderPayload(), '3p');
    expect(anthropic.ok).toBe(true);
    if (!anthropic.ok) return;

    // Prefers '5m' when present, otherwise picks min numeric value
    expect(anthropic.models['claude-opus-5-5']!.cache_creation_per_1m_usd).toBe(5.0);
    expect(anthropic.models['claude-opus-5-5']!.pool_id).toBe('3p');
    expect(anthropic.models['claude-sonnet-5-5']!.cache_creation_per_1m_usd).toBe(3.5);
  });

  it('resolves date-gated scheduled_overrides accurately including historical backfills', () => {
    const google = parseModelsDevV2Provider(makeGoogleProviderPayload(), 'gemini');
    expect(google.ok).toBe(true);
    if (!google.ok) return;

    const helium = google.models['gemini-helium']!;
    const before = resolveUpstreamEntryAtDate(helium, '2026-12-18');
    expect(before.cache_creation_per_1m_usd).toBe(1.5);

    const onDay = resolveUpstreamEntryAtDate(helium, '2027-01-12');
    expect(onDay.cache_creation_per_1m_usd).toBe(1.875);

    const catalog: UpstreamPriceCatalog = {
      schema_version: '1.0.0',
      source: 'models.dev/v2.0',
      synced_at: '2027-01-15T00:00:00Z',
      last_attempt_at: '2027-01-15T00:00:00Z',
      providers: {},
      models: google.models,
    };

    // Event dated 2026-12-20 ingested on 2027-01-15 still uses 2026-12-20 price ($1.50/1M)
    const backfillPriced = priceUsageEvent(
      'gemini-helium',
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 1_000_000, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
      { upstreamCatalog: catalog, eventDateUtc: '2026-12-20' },
    );
    expect(backfillPriced.ignored).toBe(false);
    if (!backfillPriced.ignored) {
      expect(backfillPriced.api_usd).toBeCloseTo(1.5, 6);
    }

    // Event dated 2027-01-15 uses scheduled override ($1.875/1M)
    const livePriced = priceUsageEvent(
      'gemini-helium',
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 1_000_000, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
      { upstreamCatalog: catalog, eventDateUtc: '2027-01-15' },
    );
    expect(livePriced.ignored).toBe(false);
    if (!livePriced.ignored) {
      expect(livePriced.api_usd).toBeCloseTo(1.875, 6);
    }
  });

  it('rejects oversized (>2MiB), empty, or malformed upstream payloads while preserving existing cached models', async () => {
    const db = createTestD1();
    try {
      // 1. Seed valid catalog first
      const t1 = Date.parse('2026-12-18T10:00:00Z');
      const first = await syncUpstreamModelPrices(db, {
        nowMs: t1,
        fetchImpl: makeMockUpstreamFetch({}),
      });
      expect(first.changed).toBe(true);
      expect(Object.keys(first.catalog.models)).toContain('gemini-helium');
      expect(Object.keys(first.catalog.models)).toContain('claude-opus-5-5');

      // 2. Oversized Content-Length and oversized streaming body both rejected by readBoundedJson
      const hugeDeclaredRes = new Response('{"models":{}}', {
        status: 200,
        headers: { 'content-length': String(MAX_RESPONSE_BYTES + 10) },
      });
      expect((await readBoundedJson(hugeDeclaredRes)).ok).toBe(false);

      const bigChunk = new Uint8Array(MAX_RESPONSE_BYTES + 128).fill(0x20);
      const hugeStreamRes = new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bigChunk);
            controller.close();
          },
        }),
        { status: 200 },
      );
      expect((await readBoundedJson(hugeStreamRes)).ok).toBe(false);

      // 3. Empty/malformed/oversized sync preserves previous models and updates last_attempt_at
      const t2 = Date.parse('2026-12-18T11:00:00Z');
      const second = await syncUpstreamModelPrices(db, {
        nowMs: t2,
        fetchImpl: makeMockUpstreamFetch({
          google: () => new Response(JSON.stringify({ models: {} }), { status: 200 }),
          anthropic: () => new Response('not-valid-json{{{', { status: 200 }),
        }),
      });
      expect(second.changed).toBe(false);
      expect(second.catalog.last_attempt_at).toBe('2026-12-18T11:00:00Z');
      expect(second.catalog.synced_at).toBe('2026-12-18T10:00:00Z');
      expect(second.catalog.providers.google?.status).toBe('error');
      expect(second.catalog.providers.google?.error).toBe('empty_catalog');
      expect(second.catalog.providers.anthropic?.status).toBe('error');
      expect(second.catalog.providers.anthropic?.error).toBe('invalid_json');
      // Existing cached models preserved!
      expect(second.catalog.models['gemini-helium']).toBeDefined();
      expect(second.catalog.models['claude-opus-5-5']).toBeDefined();

      // Persisted catalog in global_kv passes strict Zod validation
      const stored = await getUpstreamPriceCatalog(db);
      expect(stored).not.toBeNull();
      expect(UpstreamPriceCatalogSchema.safeParse(stored).success).toBe(true);
    } finally {
      db.close();
    }
  });

  it('handles 304 Not Modified by preserving cached models and marking status not_modified', async () => {
    const db = createTestD1();
    try {
      const t1 = Date.parse('2026-12-18T10:00:00Z');
      await syncUpstreamModelPrices(db, {
        nowMs: t1,
        fetchImpl: makeMockUpstreamFetch({}),
      });

      const seenIfNoneMatch: Record<string, string | null> = {};
      const t2 = Date.parse('2026-12-18T12:00:00Z');
      const res304 = await syncUpstreamModelPrices(db, {
        nowMs: t2,
        fetchImpl: makeMockUpstreamFetch({
          onCall: (url, headers) => {
            seenIfNoneMatch[url.endsWith('google.json') ? 'google' : 'anthropic'] =
              headers.get('if-none-match');
          },
          google: () => new Response(null, { status: 304, headers: { etag: '"g-v1"' } }),
          anthropic: () => new Response(null, { status: 304, headers: { etag: '"a-v1"' } }),
        }),
      });

      expect(seenIfNoneMatch.google).toBe('"g-v1"');
      expect(seenIfNoneMatch.anthropic).toBe('"a-v1"');
      expect(res304.changed).toBe(false);
      expect(res304.catalog.synced_at).toBe('2026-12-18T12:00:00Z');
      expect(res304.catalog.providers.google?.status).toBe('not_modified');
      expect(res304.catalog.providers.anthropic?.status).toBe('not_modified');
      expect(res304.catalog.models['gemini-helium']).toBeDefined();
      expect(res304.catalog.models['claude-opus-5-5']).toBeDefined();
    } finally {
      db.close();
    }
  });

  it('preserves deprecated: true for status: deprecated (omitting on active models) and bypasses If-None-Match once for legacy catalogs without parser_version: 2', async () => {
    const parsed = parseModelsDevV2Provider(
      makeGoogleProviderPayload({
        extraModels: {
          'gemini-4-argon': {
            status: 'deprecated',
            cost: {
              text: {
                input: { price: 1.0, cache: { read: 0.05, write: 1.0 } },
                output: { price: 5.0 },
              },
            },
          },
        },
      }),
      'gemini',
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const argon = parsed.models['gemini-4-argon']!;
    expect(argon.deprecated).toBe(true);
    expect(Object.hasOwn(parsed.models['gemini-helium']!, 'deprecated')).toBe(false);

    const resolvedArgon = resolveUpstreamEntryAtDate(argon, '2026-12-18');
    expect(resolvedArgon.deprecated).toBe(true);
    const resolvedHelium = resolveUpstreamEntryAtDate(
      parsed.models['gemini-helium']!,
      '2026-12-18',
    );
    expect(Object.hasOwn(resolvedHelium, 'deprecated')).toBe(false);

    const db = createTestD1();
    try {
      // Seed legacy cached catalog (no parser_version) with an ETag
      const legacyCatalog: UpstreamPriceCatalog = {
        schema_version: '1.0.0',
        source: 'models.dev/v2.0',
        synced_at: '2026-12-18T09:00:00Z',
        last_attempt_at: '2026-12-18T09:00:00Z',
        providers: {
          google: {
            provider: 'google',
            pool_id: 'gemini',
            etag: '"legacy-g-etag"',
            fetched_at: '2026-12-18T09:00:00Z',
            model_count: 1,
            status: 'ok',
          },
          anthropic: {
            provider: 'anthropic',
            pool_id: '3p',
            etag: '"legacy-a-etag"',
            fetched_at: '2026-12-18T09:00:00Z',
            model_count: 1,
            status: 'ok',
          },
        },
        models: {
          'gemini-helium': {
            pool_id: 'gemini',
            input_per_1m_usd: 1.5,
            cache_read_per_1m_usd: 0.075,
            cache_creation_per_1m_usd: 1.5,
            output_per_1m_usd: 7.5,
          },
        },
      };
      await db
        .prepare(`INSERT INTO global_kv (key, value_json, updated_at) VALUES (?, ?, ?)`)
        .bind(UPSTREAM_PRICE_KV_KEY, JSON.stringify(legacyCatalog), '2026-12-18T09:00:00Z')
        .run();

      const seenHeadersFirst: Record<string, string | null> = {};
      const firstRes = await syncUpstreamModelPrices(db, {
        nowMs: Date.parse('2026-12-18T10:00:00Z'),
        fetchImpl: makeMockUpstreamFetch({
          onCall: (url, headers) => {
            seenHeadersFirst[url.endsWith('google.json') ? 'google' : 'anthropic'] =
              headers.get('if-none-match');
          },
          google: () =>
            new Response(
              JSON.stringify(
                makeGoogleProviderPayload({
                  extraModels: {
                    'gemini-4-argon': {
                      status: 'deprecated',
                      cost: {
                        text: {
                          input: { price: 1.0, cache: { read: 0.05, write: 1.0 } },
                          output: { price: 5.0 },
                        },
                      },
                    },
                  },
                }),
              ),
              {
                status: 200,
                headers: { 'content-type': 'application/json', etag: '"g-v2"' },
              },
            ),
        }),
      });

      expect(seenHeadersFirst.google).toBeNull();
      expect(seenHeadersFirst.anthropic).toBeNull();
      expect(firstRes.catalog.parser_version).toBe(UPSTREAM_PARSER_VERSION);
      expect(UPSTREAM_PARSER_VERSION).toBe(2);
      expect(firstRes.catalog.models['gemini-4-argon']?.deprecated).toBe(true);
      expect(firstRes.catalog.models['gemini-helium']?.deprecated).toBeUndefined();

      // Subsequent sync with parser_version === 2 sends If-None-Match normally
      const seenHeadersSecond: Record<string, string | null> = {};
      const secondRes = await syncUpstreamModelPrices(db, {
        nowMs: Date.parse('2026-12-18T11:00:00Z'),
        fetchImpl: makeMockUpstreamFetch({
          onCall: (url, headers) => {
            seenHeadersSecond[url.endsWith('google.json') ? 'google' : 'anthropic'] =
              headers.get('if-none-match');
          },
          google: () => new Response(null, { status: 304, headers: { etag: '"g-v2"' } }),
          anthropic: () => new Response(null, { status: 304, headers: { etag: '"a-v1"' } }),
        }),
      });

      expect(seenHeadersSecond.google).toBe('"g-v2"');
      expect(seenHeadersSecond.anthropic).toBe('"a-v1"');
      expect(secondRes.catalog.parser_version).toBe(2);
      expect(secondRes.catalog.providers.google?.status).toBe('not_modified');
      expect(secondRes.catalog.models['gemini-4-argon']?.deprecated).toBe(true);
    } finally {
      db.close();
    }
  });

  it('does not bump parser_version when a legacy cache upgrade partially fails, so next sync still bypasses If-None-Match and populates deprecated', async () => {
    const db = createTestD1();
    try {
      const legacyCatalog: UpstreamPriceCatalog = {
        schema_version: '1.0.0',
        source: 'models.dev/v2.0',
        synced_at: '2026-12-18T09:00:00Z',
        last_attempt_at: '2026-12-18T09:00:00Z',
        providers: {
          google: {
            provider: 'google',
            pool_id: 'gemini',
            etag: '"legacy-g1"',
            fetched_at: '2026-12-18T09:00:00Z',
            model_count: 1,
            status: 'ok',
          },
          anthropic: {
            provider: 'anthropic',
            pool_id: '3p',
            etag: '"legacy-a1"',
            fetched_at: '2026-12-18T09:00:00Z',
            model_count: 1,
            status: 'ok',
          },
        },
        models: {
          'gemini-4-argon': {
            pool_id: 'gemini',
            input_per_1m_usd: 4.0,
            cache_read_per_1m_usd: 0.2,
            cache_creation_per_1m_usd: 4.0,
            output_per_1m_usd: 20.0,
          },
        },
      };
      await db
        .prepare(`INSERT INTO global_kv (key, value_json, updated_at) VALUES (?, ?, ?)`)
        .bind(UPSTREAM_PRICE_KV_KEY, JSON.stringify(legacyCatalog), '2026-12-18T09:00:00Z')
        .run();

      // 1st upgrade attempt: google fails transiently, anthropic succeeds -> must NOT bump parser_version
      const failedUpgrade = await syncUpstreamModelPrices(db, {
        nowMs: Date.parse('2026-12-18T10:00:00Z'),
        fetchImpl: makeMockUpstreamFetch({
          google: () => new Response('upstream error', { status: 503 }),
        }),
      });
      expect(failedUpgrade.catalog.parser_version).toBeUndefined();
      expect(failedUpgrade.catalog.providers.google?.status).toBe('error');
      expect(failedUpgrade.catalog.models['gemini-4-argon']).toBeDefined();

      // 2nd attempt after google recovers: still skips If-None-Match and upgrades cleanly to parser_version 2
      const seenHeadersRetry: Record<string, string | null> = {};
      const recovered = await syncUpstreamModelPrices(db, {
        nowMs: Date.parse('2026-12-18T11:00:00Z'),
        fetchImpl: makeMockUpstreamFetch({
          onCall: (url, headers) => {
            seenHeadersRetry[url.endsWith('google.json') ? 'google' : 'anthropic'] =
              headers.get('if-none-match');
          },
          google: () =>
            new Response(
              JSON.stringify(
                makeGoogleProviderPayload({
                  extraModels: {
                    'gemini-4-argon': {
                      status: 'deprecated',
                      cost: {
                        text: {
                          input: { price: 4.0, cache: { read: 0.2 } },
                          output: { price: 20.0 },
                        },
                      },
                    },
                  },
                }),
              ),
              { status: 200, headers: { 'content-type': 'application/json', etag: '"legacy-g1"' } },
            ),
        }),
      });
      expect(seenHeadersRetry.google).toBeNull();
      expect(recovered.catalog.parser_version).toBe(UPSTREAM_PARSER_VERSION);
      expect(recovered.catalog.models['gemini-4-argon']?.deprecated).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('pricing invariants: Helium, -minimal, safety aliases, custom vs upstream, exact-only match, pool inference', () => {
  const baseCatalog: UpstreamPriceCatalog = {
    schema_version: '1.0.0',
    source: 'models.dev/v2.0',
    synced_at: '2026-12-18T00:00:00Z',
    last_attempt_at: '2026-12-18T00:00:00Z',
    providers: {},
    models: {
      'gemini-helium': {
        pool_id: 'gemini',
        input_per_1m_usd: 1.5,
        cache_read_per_1m_usd: 0.075,
        cache_creation_per_1m_usd: 1.5,
        output_per_1m_usd: 7.5,
      },
      'gemini-carbon': {
        pool_id: 'gemini',
        input_per_1m_usd: 6.0,
        cache_read_per_1m_usd: 0.3,
        cache_creation_per_1m_usd: 6.0,
        output_per_1m_usd: 30.0,
      },
      'gemini-pro': {
        pool_id: 'gemini',
        input_per_1m_usd: 2.5,
        cache_read_per_1m_usd: 0.125,
        cache_creation_per_1m_usd: 2.5,
        output_per_1m_usd: 12.5,
      },
      'claude-opus-5-5': {
        pool_id: '3p',
        input_per_1m_usd: 5.0,
        cache_read_per_1m_usd: 0.25,
        cache_creation_per_1m_usd: 6.25,
        output_per_1m_usd: 25.0,
      },
    },
  };

  it('prices gemini-helium and gemini-helium-minimal accurately (including legacy effort_suffix_regex)', () => {
    expect(stripEffortSuffix('gemini-helium-minimal', LEGACY_DEFAULT_EFFORT_SUFFIX_REGEX)).toBe(
      'gemini-helium',
    );
    const legacyRates: ModelRates = {
      ...DEFAULT_MODEL_RATES,
      effort_suffix_regex: LEGACY_DEFAULT_EFFORT_SUFFIX_REGEX,
    };

    for (const slug of ['gemini-helium', 'gemini-helium-minimal', 'GEMINI-HELIUM-MINIMAL']) {
      const res = priceUsageEvent(
        slug,
        {
          input_tokens: 1_000_000,
          cache_read_tokens: 1_000_000,
          cache_creation_tokens: 1_000_000,
          output_tokens: 1_000_000,
        },
        legacyRates,
      );
      expect(res.ignored).toBe(false);
      if (!res.ignored) {
        expect(res.canonical_model).toBe('gemini-helium');
        expect(res.pool_id).toBe('gemini');
        expect(res.quota_multiplier).toBe(1.0);
        expect(res.is_unpriced).toBe(0);
        expect(res.api_usd).toBeCloseTo(1.5 + 0.075 + 1.5 + 7.5, 6);
        expect(res.quota_usd).toBeCloseTo(10.575, 6);
      }
    }
  });

  it('preserves gemini-4-carbon 3.0x multiplier via gemini-carbon safety alias AND follows upstream price', () => {
    // Legacy group rates WITHOUT gemini-carbon in aliases and WITHOUT price_source field
    const legacyRates: ModelRates = {
      ...DEFAULT_MODEL_RATES,
      aliases: {
        'antigravity-default': 'gemini-4-neon',
        'gemini-pro-orchestrator': 'gemini-4-carbon',
      },
      models: {
        'gemini-4-neon': {
          pool_id: 'gemini',
          input_per_1m_usd: 3.0,
          cache_read_per_1m_usd: 0.15,
          cache_creation_per_1m_usd: 3.0,
          output_per_1m_usd: 15.0,
          quota_multiplier: 1.0,
        },
        'gemini-4-carbon': {
          pool_id: 'gemini',
          input_per_1m_usd: 4.0,
          cache_read_per_1m_usd: 0.2,
          cache_creation_per_1m_usd: 4.0,
          output_per_1m_usd: 20.0,
          quota_multiplier: 3.0,
        },
      },
    };

    const res = priceUsageEvent(
      'gemini-carbon-high',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      legacyRates,
      { upstreamCatalog: baseCatalog, eventDateUtc: '2026-12-18' },
    );
    expect(res.ignored).toBe(false);
    if (!res.ignored) {
      expect(res.canonical_model).toBe('gemini-4-carbon');
      expect(res.pool_id).toBe('gemini');
      expect(res.is_unpriced).toBe(0);
      // Follows upstream gemini-carbon ($6/1M) while keeping local 3.0x multiplier!
      expect(res.api_usd).toBeCloseTo(6.0, 6);
      expect(res.quota_multiplier).toBe(3.0);
      expect(res.quota_usd).toBeCloseTo(18.0, 6);
    }
  });

  it('locks custom price_source against upstream changes while upstream/legacy follows live prices', () => {
    const ratesWithCustom: ModelRates = {
      ...DEFAULT_MODEL_RATES,
      models: {
        ...DEFAULT_MODEL_RATES.models,
        'gemini-4-carbon': {
          ...DEFAULT_MODEL_RATES.models['gemini-4-carbon']!,
          input_per_1m_usd: 9.0,
          quota_multiplier: 3.0,
          price_source: 'custom',
        },
        'claude-opus-5-5': {
          ...DEFAULT_MODEL_RATES.models['claude-opus-5-5']!,
          input_per_1m_usd: 4.0,
          quota_multiplier: 1.5,
          price_source: 'upstream',
        },
      },
    };

    const customRes = priceUsageEvent(
      'gemini-4-carbon',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      ratesWithCustom,
      { upstreamCatalog: baseCatalog, eventDateUtc: '2026-12-18' },
    );
    expect(customRes.ignored).toBe(false);
    if (!customRes.ignored) {
      expect(customRes.api_usd).toBeCloseTo(9.0, 6);
      expect(customRes.quota_usd).toBeCloseTo(27.0, 6);
    }

    const upstreamRes = priceUsageEvent(
      'claude-opus-5-5',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      ratesWithCustom,
      { upstreamCatalog: baseCatalog, eventDateUtc: '2026-12-18' },
    );
    expect(upstreamRes.ignored).toBe(false);
    if (!upstreamRes.ignored) {
      // Uses live upstream $5.0/1M while preserving local 1.5x multiplier
      expect(upstreamRes.api_usd).toBeCloseTo(5.0, 6);
      expect(upstreamRes.quota_multiplier).toBe(1.5);
      expect(upstreamRes.quota_usd).toBeCloseTo(7.5, 6);
    }

    // materializeEffectiveModelRates conforms strictly to ModelRatesSchema (z.strictObject)
    const materialized = materializeEffectiveModelRates(ratesWithCustom, baseCatalog, '2026-12-18');
    expect(ModelRatesSchema.safeParse(materialized).success).toBe(true);
    expect(materialized.models['gemini-4-carbon']!.input_per_1m_usd).toBe(9.0);
    expect(materialized.models['claude-opus-5-5']!.input_per_1m_usd).toBe(5.0);
    expect(materialized.models['claude-opus-5-5']!.quota_multiplier).toBe(1.5);
  });

  it('enforces exact-only upstream match, smart fallback pool inference, prototype key safety, and partial-failure Helium fallback', () => {
    // 1. Exact-only upstream match: gemini-pro in upstream does NOT swallow gemini-pro-next
    const nextRes = priceUsageEvent(
      'gemini-pro-next',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
      { upstreamCatalog: baseCatalog, eventDateUtc: '2026-12-18' },
    );
    expect(nextRes.ignored).toBe(false);
    if (!nextRes.ignored) {
      expect(nextRes.is_unpriced).toBe(1);
      expect(nextRes.pool_id).toBe('gemini');
      expect(nextRes.api_usd).toBeCloseTo(DEFAULT_MODEL_RATES.fallback_rate.input_per_1m_usd, 6);
    }

    // Exact match gemini-pro DOES price via upstream
    const proRes = priceUsageEvent(
      'gemini-pro-high',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
      { upstreamCatalog: baseCatalog, eventDateUtc: '2026-12-18' },
    );
    expect(proRes.ignored).toBe(false);
    if (!proRes.ignored) {
      expect(proRes.is_unpriced).toBe(0);
      expect(proRes.api_usd).toBeCloseTo(2.5, 6);
    }

    // gemini-pro-orchestrator still resolves to local gemini-4-carbon (3.0x), never hijacked by upstream gemini-pro
    const orchRes = priceUsageEvent(
      'gemini-pro-orchestrator',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
      { upstreamCatalog: baseCatalog, eventDateUtc: '2026-12-18' },
    );
    expect(orchRes.ignored).toBe(false);
    if (!orchRes.ignored) {
      expect(orchRes.canonical_model).toBe('gemini-4-carbon');
      expect(orchRes.quota_multiplier).toBe(3.0);
      expect(orchRes.api_usd).toBeCloseTo(6.0, 6);
      expect(orchRes.quota_usd).toBeCloseTo(18.0, 6);
    }

    // 2. Smart fallback pool inference
    expect(inferFallbackPoolId('claude-opus-6', 'gemini')).toBe('3p');
    expect(inferFallbackPoolId('gpt-5', 'gemini')).toBe('3p');
    expect(inferFallbackPoolId('o3-mini', 'gemini')).toBe('3p');
    expect(inferFallbackPoolId('future-model-9000', 'gemini')).toBe('gemini');

    const unpricedClaude = priceUsageEvent(
      'claude-opus-6',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
      { upstreamCatalog: baseCatalog, eventDateUtc: '2026-12-18' },
    );
    expect(unpricedClaude.ignored).toBe(false);
    if (!unpricedClaude.ignored) {
      expect(unpricedClaude.is_unpriced).toBe(1);
      expect(unpricedClaude.pool_id).toBe('3p');
    }

    const unpricedFuture = priceUsageEvent(
      'future-model-9000',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
      { upstreamCatalog: baseCatalog, eventDateUtc: '2026-12-18' },
    );
    expect(unpricedFuture.ignored).toBe(false);
    if (!unpricedFuture.ignored) {
      expect(unpricedFuture.is_unpriced).toBe(1);
      expect(unpricedFuture.pool_id).toBe('gemini');
    }

    // 3. Prototype keys remain completely safe with upstream catalog present
    for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf']) {
      const res = priceUsageEvent(
        protoKey,
        {
          input_tokens: 1_000_000,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        },
        DEFAULT_MODEL_RATES,
        { upstreamCatalog: baseCatalog, eventDateUtc: '2026-12-18', allowBuiltinDefaults: true },
      );
      expect(res.ignored).toBe(false);
      if (!res.ignored) {
        expect(res.is_unpriced).toBe(1);
        expect(res.pool_id).toBe('gemini');
        expect(Number.isFinite(res.api_usd)).toBe(true);
      }
    }

    // 4. Partial failure (anthropic ok, google failed) still prices gemini-helium accurately on legacy group via allowBuiltinDefaults
    const anthropicOnlyCatalog: UpstreamPriceCatalog = {
      schema_version: '1.0.0',
      source: 'models.dev/v2.0',
      synced_at: '2026-12-18T00:00:00Z',
      last_attempt_at: '2026-12-18T00:00:00Z',
      providers: {},
      models: {
        'claude-opus-5-5': baseCatalog.models['claude-opus-5-5']!,
      },
    };
    const legacyRatesWithoutHelium: ModelRates = {
      ...DEFAULT_MODEL_RATES,
      models: {
        'gemini-4-neon': DEFAULT_MODEL_RATES.models['gemini-4-neon']!,
        'gemini-4-carbon': DEFAULT_MODEL_RATES.models['gemini-4-carbon']!,
        'gemini-4-hydrogen': DEFAULT_MODEL_RATES.models['gemini-4-hydrogen']!,
        'claude-opus-5-5': DEFAULT_MODEL_RATES.models['claude-opus-5-5']!,
        'claude-sonnet-5-5': DEFAULT_MODEL_RATES.models['claude-sonnet-5-5']!,
      },
    };
    const heliumFallback = priceUsageEvent(
      'gemini-helium-minimal',
      {
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 1_000_000,
      },
      legacyRatesWithoutHelium,
      {
        upstreamCatalog: anthropicOnlyCatalog,
        eventDateUtc: '2026-12-18',
        allowBuiltinDefaults: true,
      },
    );
    expect(heliumFallback.ignored).toBe(false);
    if (!heliumFallback.ignored) {
      expect(heliumFallback.canonical_model).toBe('gemini-helium');
      expect(heliumFallback.pool_id).toBe('gemini');
      expect(heliumFallback.is_unpriced).toBe(0);
      expect(heliumFallback.api_usd).toBeCloseTo(9.0, 6);
    }
  });
});

describe('E2E: POST /v1/admin/rates/sync, breakdown cache invalidation, session guard & ingest on-demand cooldown', () => {
  it('enforces admin auth/CSRF, clears breakdown caches across groups, materializes overview/rates/breakdown, and rejects revoked session', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T12:00:00Z' });
    try {
      const { bobWebToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');

      // Populate breakdown_cache in config_kv before sync
      const bdBefore = await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      expect(bdBefore.status).toBe(200);
      expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(true);

      // 1. Auth & CSRF checks
      expect((await h.req('/v1/admin/rates/sync', { method: 'POST' })).status).toBe(401);

      const bobLogin = await h.req('/v1/auth/session', {
        method: 'POST',
        sameOrigin: true,
        body: JSON.stringify({ token: bobWebToken }),
      });
      expect(bobLogin.status).toBe(200);
      const bobCookie = (bobLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
      expect(
        (
          await h.req('/v1/admin/rates/sync', {
            method: 'POST',
            cookie: bobCookie,
            sameOrigin: true,
          })
        ).status,
      ).toBe(403);

      const adminLogin = await h.req('/v1/auth/session', {
        method: 'POST',
        sameOrigin: true,
        body: JSON.stringify({ token: ADMIN_TOKEN }),
      });
      expect(adminLogin.status).toBe(200);
      const adminCookie = (adminLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
      // Missing CSRF header -> 403
      expect(
        (await h.req('/v1/admin/rates/sync', { method: 'POST', cookie: adminCookie })).status,
      ).toBe(403);

      // Invalid ?group_id= rejected BEFORE fetching
      let fetchCalls = 0;
      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeMockUpstreamFetch({
        onCall: () => {
          fetchCalls += 1;
        },
      });
      const badGroup = await h.req('/v1/admin/rates/sync?group_id=nonexistent', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
      });
      expect(badGroup.status).toBe(404);
      expect(fetchCalls).toBe(0);

      // 2. Successful sync -> 200, changed: true, breakdown_cache cleared!
      const syncRes = await h.req('/v1/admin/rates/sync?group_id=home-ultra', {
        method: 'POST',
        cookie: adminCookie,
        sameOrigin: true,
      });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as {
        synced_at: string | null;
        changed: boolean;
        upstream_sync: unknown;
        upstream_prices: Record<string, { input_per_1m_usd: number }>;
        model_rates: ModelRates;
      };
      expect(syncJson.changed).toBe(true);
      expect(syncJson.synced_at).toBe('2026-12-18T12:00:00Z');
      expect(UpstreamSyncStatusSchema.safeParse(syncJson.upstream_sync).success).toBe(true);
      expect(syncJson.upstream_prices['gemini-4-carbon']?.input_per_1m_usd).toBe(4.5);
      expect(syncJson.model_rates.models['gemini-4-carbon']?.input_per_1m_usd).toBe(4.5);
      expect(syncJson.model_rates.models['gemini-4-carbon']?.quota_multiplier).toBe(3.0);
      expect(h.hasKv('home-ultra', 'breakdown_cache:c0')).toBe(false);

      // GET /v1/admin/overview, /v1/admin/rates, and /v1/breakdown reflect materialized prices
      const ovRes = await h.req('/v1/admin/overview?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      expect(ovRes.status).toBe(200);
      const ov = (await ovRes.json()) as {
        model_rates: ModelRates;
        upstream_sync: unknown;
        upstream_prices: Record<string, { input_per_1m_usd: number }>;
      };
      expect(ov.model_rates.models['gemini-4-carbon']?.input_per_1m_usd).toBe(4.5);
      expect(UpstreamSyncStatusSchema.safeParse(ov.upstream_sync).success).toBe(true);
      expect(ov.upstream_prices['gemini-helium']?.input_per_1m_usd).toBe(1.5);

      const ratesRes = await h.req('/v1/admin/rates?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      expect(ratesRes.status).toBe(200);
      const ratesBody = (await ratesRes.json()) as {
        model_rates: ModelRates;
        upstream_sync: unknown;
        upstream_prices: Record<string, { input_per_1m_usd: number }>;
      };
      expect(ratesBody.model_rates.models['gemini-4-carbon']?.input_per_1m_usd).toBe(4.5);
      expect(UpstreamSyncStatusSchema.safeParse(ratesBody.upstream_sync).success).toBe(true);

      const bdAfter = await h.req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      expect(bdAfter.status).toBe(200);
      const bdJson = (await bdAfter.json()) as { model_rates: ModelRates };
      expect(bdJson.model_rates.models['gemini-4-carbon']?.input_per_1m_usd).toBe(4.5);

      // 3. Session revoked DURING fetch -> 401 and global_kv NOT overwritten!
      h.advanceNowMs(60_000);
      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeMockUpstreamFetch({
        google: () => {
          // Simulate concurrent admin logout revoking session mid-flight
          h.db.sqlite.prepare(`DELETE FROM web_sessions`).run();
          return new Response(JSON.stringify(makeGoogleProviderPayload({ carbonInput: 99.0 })), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      const revokedRes = await h.req('/v1/admin/rates/sync', {
        method: 'POST',
        cookie: adminCookie,
        sameOrigin: true,
      });
      expect(revokedRes.status).toBe(401);

      const persisted = await getUpstreamPriceCatalog(h.db);
      expect(persisted?.models['gemini-4-carbon']?.input_per_1m_usd).toBe(4.5);
    } finally {
      h.close();
    }
  });

  it('triggers on-demand upstream sync on unpriced ingest with 1h cooldown', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T14:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');
      let syncFetches = 0;
      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeMockUpstreamFetch({
        onCall: () => {
          syncFetches += 1;
        },
      });

      const sendUnpriced = async (id: number, ts: string) =>
        h.req('/v1/ingest', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            client_sent_at: ts,
            logs_flushed_until: ts,
            agent_version: '0.1.0-beta.4',
            is_backfill: false,
            events: [makeTestUsageEvent(id, 'brand-new-model-x', 1000, ts)],
          }),
        });

      // 1st unpriced event -> triggers sync (2 provider fetches)
      const r1 = await sendUnpriced(9001, '2026-12-18T14:00:00Z');
      expect(r1.status).toBe(200);
      expect(syncFetches).toBe(2);

      const kvRow = h.db.sqlite
        .prepare(`SELECT value_json FROM global_kv WHERE key = ?`)
        .get(UPSTREAM_PRICE_KV_KEY) as { value_json: string } | undefined;
      expect(kvRow).toBeDefined();

      // 2nd unpriced event within 1h (30m later) -> skipped by cooldown
      h.advanceNowMs(30 * 60_000);
      const r2 = await sendUnpriced(9002, '2026-12-18T14:30:00Z');
      expect(r2.status).toBe(200);
      expect(syncFetches).toBe(2);

      const catMid = await getUpstreamPriceCatalog(h.db);
      expect(shouldTriggerOnDemandSync(catMid, h.getNowMs())).toBe(false);

      // 3rd unpriced event after 1h cooldown (another 31m later) -> triggers again!
      h.advanceNowMs(ON_DEMAND_SYNC_COOLDOWN_MS - 29 * 60_000);
      expect(shouldTriggerOnDemandSync(catMid, h.getNowMs())).toBe(true);
      const r3 = await sendUnpriced(9003, '2026-12-18T15:01:00Z');
      expect(r3.status).toBe(200);
      expect(syncFetches).toBe(4);
    } finally {
      h.close();
    }
  });

  it('returns observed_models containing gemini-helium on /v1/admin/overview, /v1/admin/rates?group_id=..., and /v1/admin/rates/sync?group_id=... after ingesting usage', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T12:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');
      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeMockUpstreamFetch({});

      // Before any usage, observed_models is empty
      const ovEmpty = await h.req('/v1/admin/overview?group_id=home-ultra', {
        bearer: ADMIN_TOKEN,
      });
      expect(ovEmpty.status).toBe(200);
      expect(((await ovEmpty.json()) as { observed_models?: string[] }).observed_models).toEqual(
        [],
      );

      // Ingest a gemini-helium usage event
      const ingestRes = await h.req('/v1/ingest', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          client_sent_at: '2026-12-18T12:00:00Z',
          logs_flushed_until: '2026-12-18T12:00:00Z',
          agent_version: '0.1.0-beta.4',
          is_backfill: false,
          events: [makeTestUsageEvent(9101, 'gemini-helium', 2500, '2026-12-18T11:45:00Z')],
        }),
      });
      expect(ingestRes.status).toBe(200);

      const ovRes = await h.req('/v1/admin/overview?group_id=home-ultra', { bearer: ADMIN_TOKEN });
      expect(ovRes.status).toBe(200);
      const ovJson = (await ovRes.json()) as { observed_models?: string[] };
      expect(ovJson.observed_models).toContain('gemini-helium');

      const ratesGroupRes = await h.req('/v1/admin/rates?group_id=home-ultra', {
        bearer: ADMIN_TOKEN,
      });
      expect(ratesGroupRes.status).toBe(200);
      const ratesGroupJson = (await ratesGroupRes.json()) as { observed_models?: string[] };
      expect(ratesGroupJson.observed_models).toContain('gemini-helium');

      const ratesGlobalRes = await h.req('/v1/admin/rates', { bearer: ADMIN_TOKEN });
      expect(ratesGlobalRes.status).toBe(200);
      const ratesGlobalJson = (await ratesGlobalRes.json()) as { observed_models?: string[] };
      expect(ratesGlobalJson.observed_models).toBeUndefined();

      const syncGroupRes = await h.req('/v1/admin/rates/sync?group_id=home-ultra', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
      });
      expect(syncGroupRes.status).toBe(200);
      const syncGroupJson = (await syncGroupRes.json()) as { observed_models?: string[] };
      expect(syncGroupJson.observed_models).toContain('gemini-helium');
    } finally {
      h.close();
    }
  });

  it('sync-before-price: 1st ingest batch with brand-new upstream model is written already priced (u absent, unpriced_count=0)', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T15:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');
      let syncFetches = 0;
      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeMockUpstreamFetch({
        onCall: () => {
          syncFetches += 1;
        },
        google: () =>
          new Response(
            JSON.stringify(
              makeGoogleProviderPayload({
                extraModels: {
                  'gemini-5-aurora': {
                    cost: {
                      text: {
                        input: { price: 2.0, cache: { read: 0.1, write: 2.0 } },
                        output: { price: 10.0 },
                      },
                    },
                  },
                },
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json', etag: '"g-aurora"' } },
          ),
      });

      const ts = '2026-12-18T15:00:00Z';
      const ingestRes = await h.req('/v1/ingest', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          client_sent_at: ts,
          logs_flushed_until: ts,
          agent_version: '0.1.0-beta.4',
          is_backfill: false,
          events: [makeTestUsageEvent(9201, 'gemini-5-aurora', 1_000_000, ts)],
        }),
      });
      expect(ingestRes.status).toBe(200);
      expect(syncFetches).toBe(2);

      // Segment written ALREADY priced (no u: 1)
      const segRow = h.db.sqlite
        .prepare(`SELECT events_json FROM usage_segments WHERE group_id = 'home-ultra'`)
        .get() as { events_json: string } | undefined;
      expect(segRow).toBeDefined();
      const events = JSON.parse(segRow!.events_json) as Array<{
        m: string;
        p: string;
        an: number;
        qn: number;
        u?: number;
      }>;
      expect(events).toHaveLength(1);
      expect(events[0]!.m).toBe('gemini-5-aurora');
      expect(events[0]!.p).toBe('gemini');
      expect(events[0]!.u).toBeUndefined();
      // 1M output tokens @ $10/1M = $10 = 10_000_000_000 nano USD
      expect(events[0]!.an).toBe(10_000_000_000);
      expect(events[0]!.qn).toBe(10_000_000_000);

      // Rollup has unpriced_count = 0 and exact priced nano-USD
      const rollup = h.db.sqlite
        .prepare(
          `SELECT pool_id, model, api_nano_usd, quota_nano_usd, unpriced_count, step_count
           FROM usage_rollups WHERE group_id = 'home-ultra'`,
        )
        .get() as {
        pool_id: string;
        model: string;
        api_nano_usd: number;
        quota_nano_usd: number;
        unpriced_count: number;
        step_count: number;
      };
      expect(rollup).toEqual({
        pool_id: 'gemini',
        model: 'gemini-5-aurora',
        api_nano_usd: 10_000_000_000,
        quota_nano_usd: 10_000_000_000,
        unpriced_count: 0,
        step_count: 1,
      });
    } finally {
      h.close();
    }
  });

  it('sync-before-price falls back gracefully on 503/timeout: returns 200 with u:1 and writes last_attempt_at so 2nd ingest within 1h skips sync', async () => {
    const h = createServerTestHarness({ nowIso: '2026-12-18T16:00:00Z' });
    try {
      const { aliceDeviceToken } = await h.seedGroupWithMembers('home-ultra', 'ultra_20x');
      let syncFetches = 0;
      h.env.UPSTREAM_PRICE_SYNC_FETCH = makeMockUpstreamFetch({
        onCall: () => {
          syncFetches += 1;
        },
        google: () => new Response('upstream unavailable', { status: 503 }),
        anthropic: () => {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          return Promise.reject(abortErr);
        },
      });

      const ts1 = '2026-12-18T16:00:00Z';
      const r1 = await h.req('/v1/ingest', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          client_sent_at: ts1,
          logs_flushed_until: ts1,
          agent_version: '0.1.0-beta.4',
          is_backfill: false,
          events: [makeTestUsageEvent(9211, 'brand-new-timeout-model', 1000, ts1)],
        }),
      });
      expect(r1.status).toBe(200);
      expect(syncFetches).toBe(2);

      // Written as u: 1 with unpriced_count = 1
      const segRow = h.db.sqlite
        .prepare(`SELECT events_json FROM usage_segments WHERE group_id = 'home-ultra'`)
        .get() as { events_json: string };
      expect(segRow.events_json).toContain('"u":1');

      // last_attempt_at persisted in global_kv
      const cat = await getUpstreamPriceCatalog(h.db);
      expect(cat?.last_attempt_at).toBe(ts1);
      expect(cat?.providers.google?.error).toBe('http_503');
      expect(cat?.providers.anthropic?.error).toBe('timeout');

      // 2nd ingest 10 minutes later skips sync due to cooldown
      h.advanceNowMs(10 * 60_000);
      const ts2 = '2026-12-18T16:10:00Z';
      const r2 = await h.req('/v1/ingest', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          client_sent_at: ts2,
          logs_flushed_until: ts2,
          agent_version: '0.1.0-beta.4',
          is_backfill: false,
          events: [makeTestUsageEvent(9212, 'brand-new-timeout-model', 1000, ts2)],
        }),
      });
      expect(r2.status).toBe(200);
      expect(syncFetches).toBe(2);
    } finally {
      h.close();
    }
  });

  it('concurrency guard: slow failing sync never overwrites a concurrent fast succeeding sync in global_kv, and timeoutMs/existingCatalog work cleanly', async () => {
    const db = createTestD1();
    try {
      let releaseSlowFetch!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowFetch = resolve;
      });
      let slowFetchStartedCount = 0;
      let resolveBothStarted!: () => void;
      const bothSlowStarted = new Promise<void>((resolve) => {
        resolveBothStarted = resolve;
      });

      const t1 = Date.parse('2026-12-18T17:00:00Z');
      const t2 = Date.parse('2026-12-18T17:00:02Z');

      // Start slow failing sync with empty DB (existing = null)
      const slowPromise = syncUpstreamModelPrices(db, {
        nowMs: t1,
        existingCatalog: null,
        fetchImpl: makeMockUpstreamFetch({
          google: async () => {
            slowFetchStartedCount += 1;
            if (slowFetchStartedCount === 2) resolveBothStarted();
            await slowGate;
            return new Response('slow timeout', { status: 503 });
          },
          anthropic: async () => {
            slowFetchStartedCount += 1;
            if (slowFetchStartedCount === 2) resolveBothStarted();
            await slowGate;
            return new Response('slow timeout', { status: 503 });
          },
        }),
      });

      await bothSlowStarted;

      // Fast sync runs and succeeds while slow sync is in-flight
      const fastRes = await syncUpstreamModelPrices(db, {
        nowMs: t2,
        fetchImpl: makeMockUpstreamFetch({
          google: () =>
            new Response(JSON.stringify(makeGoogleProviderPayload({ carbonInput: 7.25 })), {
              status: 200,
              headers: { 'content-type': 'application/json', etag: '"g-fast"' },
            }),
        }),
      });
      expect(fastRes.changed).toBe(true);
      expect(fastRes.d1Calls).toBe(3); // 1 read + 1 upsert + 1 breakdown_cache clear
      expect(fastRes.catalog.models['gemini-4-carbon']?.input_per_1m_usd).toBe(7.25);

      // Now release the slow failing sync
      releaseSlowFetch();
      const slowRes = await slowPromise;
      expect(slowRes.changed).toBe(false);
      // 0 initial read (existingCatalog passed) + 1 fresh re-read on error + 1 upsert = 2 D1 calls
      expect(slowRes.d1Calls).toBe(2);

      // Persisted catalog in global_kv MUST retain fast sync's fresh models, provider meta, synced_at, parser_version, and last_attempt_at
      const stored = await getUpstreamPriceCatalog(db);
      expect(stored).not.toBeNull();
      expect(stored?.models['gemini-4-carbon']?.input_per_1m_usd).toBe(7.25);
      expect(stored?.models['claude-opus-5-5']?.input_per_1m_usd).toBe(4.0);
      expect(stored?.providers.google?.status).toBe('ok');
      expect(stored?.providers.anthropic?.status).toBe('ok');
      expect(stored?.synced_at).toBe('2026-12-18T17:00:02Z');
      expect(stored?.last_attempt_at).toBe('2026-12-18T17:00:02Z');
      expect(stored?.parser_version).toBe(UPSTREAM_PARSER_VERSION);

      // Verify internal AbortController honors short timeoutMs and still writes last_attempt_at
      const t3 = Date.parse('2026-12-18T18:00:00Z');
      const abortedRes = await syncUpstreamModelPrices(db, {
        nowMs: t3,
        timeoutMs: 25,
        existingCatalog: stored,
        fetchImpl: (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      });
      expect(abortedRes.catalog.last_attempt_at).toBe('2026-12-18T18:00:00Z');
      expect(abortedRes.catalog.providers.google?.error).toBe('timeout');
      expect(abortedRes.catalog.models['gemini-4-carbon']?.input_per_1m_usd).toBe(7.25);
    } finally {
      db.close();
    }
  });
});
