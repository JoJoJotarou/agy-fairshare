import { describe, expect, it } from 'vitest';
import {
  extractUnpricedModels,
  lookupUpstreamPrice,
  normalizeModelPriceSource,
  resolveRateSourceBadge,
} from '@/lib/modelRatesHelpers';
import type { BreakdownItem, UpstreamResolvedPrice } from '@/types';

function makeBreakdownItem(overrides: Partial<BreakdownItem>): BreakdownItem {
  return {
    user_id: 'alice',
    pool_id: 'gemini',
    client_app: 'antigravity-app',
    model: 'gemini-4-neon',
    step_count: 10,
    input_tokens: 1000,
    cache_read_tokens: 500,
    cache_creation_tokens: 0,
    output_tokens: 200,
    api_usd: 0.1,
    quota_usd: 0.1,
    unpriced_count: 0,
    ...overrides,
  };
}

describe('modelRatesHelpers', () => {
  it('extractUnpricedModels aggregates by normalized model and sorts by count desc then model asc', () => {
    const items: BreakdownItem[] = [
      makeBreakdownItem({ model: 'gemini-4-neon', unpriced_count: 0 }),
      makeBreakdownItem({ user_id: 'alice', model: 'Foo-Model', pool_id: '3p', unpriced_count: 4 }),
      makeBreakdownItem({ user_id: 'bob', model: 'foo-model', pool_id: '3p', unpriced_count: 8 }),
      makeBreakdownItem({ model: 'beta-model', pool_id: 'gemini', unpriced_count: 3 }),
      makeBreakdownItem({ model: 'alpha-model', pool_id: 'gemini', unpriced_count: 3 }),
      makeBreakdownItem({ model: '   ', unpriced_count: 5 }),
    ];

    expect(extractUnpricedModels(items)).toEqual([
      { model: 'foo-model', count: 12, pool_id: '3p' },
      { model: 'alpha-model', count: 3, pool_id: 'gemini' },
      { model: 'beta-model', count: 3, pool_id: 'gemini' },
    ]);
  });

  it('lookupUpstreamPrice resolves exact lowercased keys and -4- equivalences safely', () => {
    const upstreamPrices: Record<string, UpstreamResolvedPrice> = {
      'gemini-neon': {
        pool_id: 'gemini',
        input_per_1m_usd: 3,
        cache_read_per_1m_usd: 0.3,
        cache_creation_per_1m_usd: 3,
        output_per_1m_usd: 15,
      },
      'gemini-4-carbon': {
        pool_id: 'gemini',
        input_per_1m_usd: 4,
        cache_read_per_1m_usd: 0.4,
        cache_creation_per_1m_usd: 4,
        output_per_1m_usd: 20,
      },
      'gemini-hydrogen': {
        pool_id: 'gemini',
        input_per_1m_usd: 1.5,
        cache_read_per_1m_usd: 0.15,
        cache_creation_per_1m_usd: 1.5,
        output_per_1m_usd: 7.5,
      },
      'claude-sonnet-5-5': {
        pool_id: '3p',
        input_per_1m_usd: 3,
        cache_read_per_1m_usd: 0.3,
        cache_creation_per_1m_usd: 3.75,
        output_per_1m_usd: 15,
      },
    };

    expect(lookupUpstreamPrice(' Claude-Sonnet-5-5 ', upstreamPrices)).toEqual(
      upstreamPrices['claude-sonnet-5-5'],
    );
    expect(lookupUpstreamPrice('gemini-4-neon', upstreamPrices)).toEqual(
      upstreamPrices['gemini-neon'],
    );
    expect(lookupUpstreamPrice('gemini-carbon', upstreamPrices)).toEqual(
      upstreamPrices['gemini-4-carbon'],
    );
    expect(lookupUpstreamPrice('gemini-4-hydrogen', upstreamPrices)).toEqual(
      upstreamPrices['gemini-hydrogen'],
    );

    // Prototype-chain safety: must never resolve inherited keys on plain objects
    expect(lookupUpstreamPrice('constructor', upstreamPrices)).toBeNull();
    expect(lookupUpstreamPrice('__proto__', upstreamPrices)).toBeNull();
    expect(lookupUpstreamPrice('toString', upstreamPrices)).toBeNull();
    expect(lookupUpstreamPrice('gemini-4-neon', null)).toBeNull();
    expect(lookupUpstreamPrice('   ', upstreamPrices)).toBeNull();
  });

  it('resolveRateSourceBadge distinguishes custom, upstream, and built-in fallback', () => {
    const upstreamPrices: Record<string, UpstreamResolvedPrice> = {
      'gemini-neon': {
        pool_id: 'gemini',
        input_per_1m_usd: 3,
        cache_read_per_1m_usd: 0.3,
        cache_creation_per_1m_usd: 3,
        output_per_1m_usd: 15,
      },
    };

    expect(
      resolveRateSourceBadge({ price_source: 'custom' }, 'gemini-4-neon', upstreamPrices),
    ).toBe('custom');
    expect(
      resolveRateSourceBadge({ price_source: 'upstream' }, 'gemini-4-neon', upstreamPrices),
    ).toBe('upstream');
    expect(resolveRateSourceBadge({}, 'gemini-4-neon', upstreamPrices)).toBe('upstream');
    expect(resolveRateSourceBadge({}, 'unknown-model', upstreamPrices)).toBe('builtin');
    expect(normalizeModelPriceSource(undefined)).toBe('upstream');
    expect(normalizeModelPriceSource('custom')).toBe('custom');
  });
});
