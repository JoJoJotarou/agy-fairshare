import { describe, expect, it } from 'vitest';
import {
  formatDailyLabel,
  formatEventTimestamp,
  formatWindowSpan,
} from '@/components/breakdown/rangeUtils';
import {
  BREAKDOWN_POLL_MS,
  DASHBOARD_POLL_MS,
  parseNavSearch,
  resolveHubPollingIntervals,
  serializeNavUrl,
} from '@/hooks/useHubData';
import {
  buildEqualMemberShares,
  formatCountdown,
  formatRateUsd,
  formatRelativeTime,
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

    expect(parseNavSearch('?group=grp_1&tab=breakdown&sub=events')).toEqual({
      groupId: 'grp_1',
      tab: 'breakdown',
      settingsSub: 'general',
      breakdownSub: 'events',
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

    expect(
      serializeNavUrl({
        groupId: 'home-ultra',
        tab: 'breakdown',
        settingsSub: 'general',
        breakdownSub: 'events',
      }),
    ).toBe('/?group=home-ultra&tab=breakdown&sub=events');
  });

  it('formatWindowSpan, formatEventTimestamp, and formatDailyLabel format breakdown spans accurately', () => {
    expect(
      formatWindowSpan('2026-12-08T21:28:00Z', '2026-12-09T02:28:00Z', '5h', 'Asia/Shanghai'),
    ).toBe('12/09 05:28 – 10:28');

    expect(
      formatWindowSpan('2026-12-08T16:00:00Z', '2026-12-09T02:28:00Z', 'today', 'Asia/Shanghai'),
    ).toBe('12/09 00:00 – 10:28');

    // Cross-day 5h window in Asia/Shanghai
    expect(
      formatWindowSpan('2026-12-08T14:00:00Z', '2026-12-08T19:00:00Z', '5h', 'Asia/Shanghai'),
    ).toBe('12/08 22:00 – 12/09 03:00');

    expect(
      formatWindowSpan('2026-12-03T00:00:00Z', '2026-12-09T02:28:00Z', '7d', 'Asia/Shanghai'),
    ).toBe('12/03 – 12/09');

    expect(
      formatWindowSpan('2026-11-10T00:00:00Z', '2026-12-09T02:28:00Z', '30d', 'Asia/Shanghai'),
    ).toBe('11/10 – 12/09');

    expect(formatEventTimestamp('2026-12-09T02:28:00Z', 'Asia/Shanghai')).toBe('12/09 10:28');
    expect(formatDailyLabel('2026-12-09')).toBe('12/09');

    // Missing or invalid timeZone falls back to UTC (matching server fallback)
    expect(formatEventTimestamp('2026-12-08T23:30:00Z', undefined)).toBe('12/08 23:30');
    expect(formatEventTimestamp('2026-12-08T23:30:00Z', null)).toBe('12/08 23:30');
    expect(formatEventTimestamp('2026-12-08T23:30:00Z', 'Invalid/Timezone')).toBe('12/08 23:30');
    expect(
      formatWindowSpan('2026-12-08T18:30:00Z', '2026-12-08T23:30:00Z', '5h', 'Invalid/Timezone'),
    ).toBe('12/08 18:30 – 23:30');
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

  it('formatCountdown formats reset countdowns in both zh-CN and en', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z');
    const in3h18m = '2026-12-09T03:18:00Z';
    const in2d4h = '2026-12-11T04:00:00Z';
    const in45s = '2026-12-09T00:00:45Z';

    expect(formatCountdown(null, nowMs)).toBe('尚未启动');
    expect(formatCountdown(null, nowMs, 'en')).toBe('Not started');

    expect(formatCountdown('2026-12-09T00:00:00Z', nowMs)).toBe('即将重置');
    expect(formatCountdown('2026-12-09T00:00:00Z', nowMs, 'en')).toBe('Resetting soon');

    expect(formatCountdown(in45s, nowMs, 'zh-CN')).toBe('< 1 分钟后重置');
    expect(formatCountdown(in45s, nowMs, 'en')).toBe('Resets in < 1m');

    expect(formatCountdown(in3h18m, nowMs, 'zh-CN')).toBe('3小时 18分钟后重置');
    expect(formatCountdown(in3h18m, nowMs, 'en')).toBe('Resets in 3h 18m');

    expect(formatCountdown(in2d4h, nowMs, 'zh-CN')).toBe('2天 4小时后重置');
    expect(formatCountdown(in2d4h, nowMs, 'en')).toBe('Resets in 2d 4h');
  });

  it('formatRelativeTime formats relative timestamps in both zh-CN and en', () => {
    const nowMs = Date.parse('2026-12-09T12:00:00Z');

    expect(formatRelativeTime(null, nowMs)).toBe('尚未同步');
    expect(formatRelativeTime(null, nowMs, 'en')).toBe('Not synced');

    expect(formatRelativeTime('2026-12-09T11:59:30Z', nowMs, 'zh-CN')).toBe('刚刚');
    expect(formatRelativeTime('2026-12-09T11:59:30Z', nowMs, 'en')).toBe('just now');

    expect(formatRelativeTime('2026-12-09T11:58:00Z', nowMs, 'zh-CN')).toBe('2 分钟前');
    expect(formatRelativeTime('2026-12-09T11:58:00Z', nowMs, 'en')).toBe('2m ago');

    expect(formatRelativeTime('2026-12-09T09:00:00Z', nowMs, 'zh-CN')).toBe('3 小时前');
    expect(formatRelativeTime('2026-12-09T09:00:00Z', nowMs, 'en')).toBe('3h ago');

    expect(formatRelativeTime('2026-12-07T12:00:00Z', nowMs, 'zh-CN')).toBe('2 天前');
    expect(formatRelativeTime('2026-12-07T12:00:00Z', nowMs, 'en')).toBe('2d ago');
  });

  it('resolveHubPollingIntervals throttles dashboard to 120s, breakdown to 180s (5h/today/7d) and 0 (30d/settings)', () => {
    expect(
      resolveHubPollingIntervals({
        tab: 'overview',
        breakdownSub: 'usage',
        breakdownRange: '7d',
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: 0 });

    expect(
      resolveHubPollingIntervals({
        tab: 'breakdown',
        breakdownSub: 'usage',
        breakdownRange: '5h',
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: BREAKDOWN_POLL_MS });

    expect(
      resolveHubPollingIntervals({
        tab: 'breakdown',
        breakdownSub: 'usage',
        breakdownRange: 'today',
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: BREAKDOWN_POLL_MS });

    expect(
      resolveHubPollingIntervals({
        tab: 'breakdown',
        breakdownSub: 'usage',
        breakdownRange: '7d',
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: BREAKDOWN_POLL_MS });

    expect(
      resolveHubPollingIntervals({
        tab: 'breakdown',
        breakdownSub: 'usage',
        breakdownRange: '30d',
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: 0 });

    expect(
      resolveHubPollingIntervals({
        tab: 'breakdown',
        breakdownSub: 'events',
        breakdownRange: '7d',
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: 0 });

    expect(
      resolveHubPollingIntervals({
        tab: 'settings',
        breakdownSub: 'usage',
        breakdownRange: '7d',
      }),
    ).toEqual({ pollMs: 0, breakdownPollMs: 0 });
  });
});
