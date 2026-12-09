import { describe, expect, it } from 'vitest';
import { parseNavSearch, serializeNavUrl } from '@/hooks/useHubData';
import {
  buildEqualMemberShares,
  formatRateUsd,
  formatUsd,
  normalizeMemberSharesTo100,
  normalizePlanTier,
  resolvePoolLowThresholds,
} from '@/utils';

describe('Web Pure Logic Helpers', () => {
  it('formatUsd formats currency with 2 decimals (<$100) and 1 decimal (>=$100) and handles edge cases', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(12.345)).toBe('$12.35');
    expect(formatUsd(99.99)).toBe('$99.99');
    expect(formatUsd(100)).toBe('$100.0');
    expect(formatUsd(600)).toBe('$600.0');
    expect(formatUsd(-3.5)).toBe('$-3.50');
    expect(formatUsd(-150)).toBe('$-150.0');
    expect(formatUsd(null)).toBe('$0.00');
    expect(formatUsd(undefined)).toBe('$0.00');
    expect(formatUsd(Number.NaN)).toBe('$0.00');
  });

  it('formatRateUsd preserves 2 to 6 decimals without trailing zeros beyond 2 decimals', () => {
    expect(formatRateUsd(0)).toBe('$0.00');
    expect(formatRateUsd(1.5)).toBe('$1.50');
    expect(formatRateUsd(0.075)).toBe('$0.075');
    expect(formatRateUsd(0.000075)).toBe('$0.000075');
    expect(formatRateUsd(15)).toBe('$15.00');
    expect(formatRateUsd(null)).toBe('$0.00');
    expect(formatRateUsd(undefined)).toBe('$0.00');
    expect(formatRateUsd(Number.POSITIVE_INFINITY)).toBe('$0.00');
  });

  it('parseNavSearch and serializeNavUrl round-trip tab, sub, and group state safely', () => {
    expect(parseNavSearch('')).toEqual({
      groupId: null,
      tab: 'overview',
      settingsSub: 'general',
      breakdownSub: 'usage',
    });

    expect(parseNavSearch('?group=home-ultra&tab=settings&sub=members')).toEqual({
      groupId: 'home-ultra',
      tab: 'settings',
      settingsSub: 'members',
      breakdownSub: 'usage',
    });

    expect(parseNavSearch('?group=%20grp_1%20&tab=breakdown&sub=rates')).toEqual({
      groupId: 'grp_1',
      tab: 'breakdown',
      settingsSub: 'general',
      breakdownSub: 'rates',
    });

    // Unknown tab/sub fall back to defaults
    expect(parseNavSearch('?tab=bogus&sub=unknown&group=')).toEqual({
      groupId: null,
      tab: 'overview',
      settingsSub: 'general',
      breakdownSub: 'usage',
    });

    // Overview & default subtabs omit redundant query params
    expect(
      serializeNavUrl({
        groupId: null,
        tab: 'overview',
        settingsSub: 'general',
        breakdownSub: 'usage',
      }),
    ).toBe('/');

    expect(
      serializeNavUrl({
        groupId: 'home-ultra',
        tab: 'settings',
        settingsSub: 'general',
        breakdownSub: 'usage',
      }),
    ).toBe('/?group=home-ultra&tab=settings');

    expect(
      serializeNavUrl({
        groupId: 'home-ultra',
        tab: 'settings',
        settingsSub: 'rules',
        breakdownSub: 'usage',
      }),
    ).toBe('/?group=home-ultra&tab=settings&sub=rules');

    expect(
      serializeNavUrl(
        {
          groupId: 'home-ultra',
          tab: 'breakdown',
          settingsSub: 'general',
          breakdownSub: 'rates',
        },
        '/app',
      ),
    ).toBe('/app?group=home-ultra&tab=breakdown&sub=rates');
  });

  it('buildEqualMemberShares and normalizeMemberSharesTo100 conserve 100.0% and zero out inactive members', () => {
    expect(buildEqualMemberShares(['alice', 'bob', 'carol'], ['dave'])).toEqual({
      alice: '33.3',
      bob: '33.3',
      carol: '33.4',
      dave: '0',
    });

    expect(
      normalizeMemberSharesTo100(
        ['alice', 'bob', 'carol'],
        { alice: '20', bob: '20', carol: '40' },
        ['dave'],
      ),
    ).toEqual({
      alice: '25.0',
      bob: '25.0',
      carol: '50.0',
      dave: '0',
    });

    // Zero/negative/NaN inputs fall back to equal split
    expect(
      normalizeMemberSharesTo100(['alice', 'bob'], { alice: '-5', bob: 'abc' }, ['paused_u']),
    ).toEqual({
      alice: '50.0',
      bob: '50.0',
      paused_u: '0',
    });
  });

  it('normalizePlanTier and resolvePoolLowThresholds normalize legacy inputs cleanly', () => {
    expect(normalizePlanTier('ultra_20x')).toBe('ultra_20x');
    expect(normalizePlanTier('pro_1x')).toBe('pro_1x');
    expect(normalizePlanTier('unknown')).toBe('ultra_5x');

    expect(resolvePoolLowThresholds({ pool_low_thresholds_pct: [10, 50, 20, 20] })).toEqual([
      50, 20, 10,
    ]);
    expect(resolvePoolLowThresholds({ pool_low_pct: 15 })).toEqual([15]);
    expect(resolvePoolLowThresholds({ pool_low_pct: 0 })).toEqual([]);
  });
});
