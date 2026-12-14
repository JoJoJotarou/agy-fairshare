import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCycleDaySlots,
  computeCycleDeltaWithPace,
  computePctDelta,
  computePpDelta,
  formatCycleDateRange,
  formatCycleDurationCompact,
  formatCycleLabel,
  formatCycleSpan,
  formatEventTimestamp,
  formatPoolCycleShort,
  formatSlotWindow,
  getDualPoolCycleDivergence,
  getDualPoolOfficialDivergence,
  resolveActivePoolCycleMeta,
  resolveEffectiveMinCycle,
} from '@/components/breakdown/rangeUtils';
import {
  computeGroupLoggedSpendUsd,
  formatShareHeadline,
  formatSharePct,
  resolveShareProgressTone,
  rowStatusLabel,
} from '@/components/overview/overviewHelpers';
import {
  BREAKDOWN_POLL_MS,
  consumeLoginTokenFromHash,
  DASHBOARD_POLL_MS,
  parseNavSearch,
  resolveHubPollingIntervals,
  serializeNavUrl,
} from '@/hooks/useHubData';
import { type MessageKey, type MessageParams, translate } from '@/i18n';
import {
  clearRecentEventsCache,
  getFreshRecentEventsCacheEntry,
  getRecentEventsCacheEntry,
  setRecentEventsCacheEntry,
} from '@/lib/recentEventsCache';
import {
  COMMON_TIMEZONES,
  formatMonthDayTimeInTimeZone,
  formatTimeZoneOffsetLabel,
  formatTimeZoneShortLabel,
  getAllSupportedTimeZones,
  getBrowserTimeZone,
  isValidTimeZone,
  resolveEffectiveTimeZone,
} from '@/lib/timezone';
import type {
  BreakdownPoolCycleMeta,
  CycleDayTrendItem,
  FamilyMemberPoolRow,
  WindowSnapshot,
} from '@/types';
import {
  buildEqualMemberShares,
  formatCountdown,
  formatRateUsd,
  formatRelativeTime,
  formatTokens,
  formatUsd,
  normalizeMemberSharesTo100,
  normalizePlanTier,
  resolvePoolLowThresholds,
} from '@/utils';

const tZh = (key: MessageKey, params?: MessageParams) => translate('zh-CN', key, params);
const tEn = (key: MessageKey, params?: MessageParams) => translate('en', key, params);

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function localParts(iso: string) {
  const d = new Date(Date.parse(iso));
  return {
    date: `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`,
    time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
  };
}

function makePoolMeta(overrides: Partial<BreakdownPoolCycleMeta> = {}): BreakdownPoolCycleMeta {
  return {
    cycle_start: '2026-12-07T02:00:00Z',
    cycle_end: '2026-12-14T02:00:00Z',
    scheduled_end: '2026-12-14T02:00:00Z',
    effective_start: '2026-12-07T02:00:00Z',
    elapsed_seconds: 3 * 86_400,
    duration_seconds: 7 * 86_400,
    end_reason: 'active',
    is_truncated: false,
    min_cycle: 0,
    has_anchor: true,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<WindowSnapshot> = {}): WindowSnapshot {
  return {
    idle: false,
    cap_usd: 600,
    cap_source: 'preset',
    official_remaining_pct: 70,
    logged_group_used_pct: 30,
    unexplained_pct: 0,
    tail_borrow_open: false,
    shared_borrow_usd: 0,
    reset_at: '2026-12-12T00:00:00Z',
    observed_at: '2026-12-09T12:00:00Z',
    user_api_usd: 10,
    user_quota_usd: 10,
    user_pool_pct: 1.7,
    user_fair_share_pct: 20,
    user_share_progress_pct: 10,
    user_remaining_quota_usd: 110,
    remaining_reason: 'normal',
    status: 'OK',
    ...overrides,
  };
}

describe('Web Pure Logic Helpers', () => {
  it('formatUsd formats currency with 2 decimals and handles edge cases', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(12.345)).toBe('$12.35');
    expect(formatUsd(99.99)).toBe('$99.99');
    expect(formatUsd(100)).toBe('$100.00');
    expect(formatUsd(600)).toBe('$600.00');
    expect(formatUsd(-3.5)).toBe('$-3.50');
    expect(formatUsd(-150)).toBe('$-150.00');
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

  it('formatTokens formats integer, K, M, and B ranges and handles non-positive/non-finite inputs', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(-100)).toBe('0');
    expect(formatTokens(Number.NaN)).toBe('0');
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe('0');
    expect(formatTokens(500)).toBe('500');
    expect(formatTokens(1_500)).toBe('1.5K');
    expect(formatTokens(1_234_567)).toBe('1.23M');
    expect(formatTokens(999_999_999)).toBe('1000.00M');
    expect(formatTokens(1_000_000_000)).toBe('1.00B');
    expect(formatTokens(1_779_160_000)).toBe('1.78B');
  });

  it('parseNavSearch and serializeNavUrl round-trip tab, sub, group, breakdown pool, and cycle state safely', () => {
    expect(parseNavSearch('')).toEqual({
      groupId: null,
      tab: 'overview',
      settingsSub: 'general',
      breakdownSub: 'usage',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    expect(parseNavSearch('?group=home-ultra&tab=settings&sub=members')).toEqual({
      groupId: 'home-ultra',
      tab: 'settings',
      settingsSub: 'members',
      breakdownSub: 'usage',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    expect(parseNavSearch('?group=%20grp_1%20&tab=breakdown&sub=rates')).toEqual({
      groupId: 'grp_1',
      tab: 'breakdown',
      settingsSub: 'general',
      breakdownSub: 'rates',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    expect(parseNavSearch('?group=grp_1&tab=breakdown&sub=events&pool=gemini&cycle=-2')).toEqual({
      groupId: 'grp_1',
      tab: 'breakdown',
      settingsSub: 'general',
      breakdownSub: 'events',
      breakdownPool: 'gemini',
      breakdownCycle: -2,
    });

    expect(parseNavSearch('?group=grp_1&tab=breakdown&pool=3p&cycle=-1')).toEqual({
      groupId: 'grp_1',
      tab: 'breakdown',
      settingsSub: 'general',
      breakdownSub: 'usage',
      breakdownPool: '3p',
      breakdownCycle: -1,
    });

    // Legacy / invalid / out-of-range cycle & pool params normalize safely
    expect(parseNavSearch('?tab=breakdown&pool=bogus').breakdownPool).toBe('all');
    expect(parseNavSearch('?tab=overview&pool=gemini').breakdownPool).toBe('all');
    expect(parseNavSearch('?tab=breakdown&cycle=7d').breakdownCycle).toBe(0);
    expect(parseNavSearch('?tab=breakdown&cycle=3').breakdownCycle).toBe(0);
    expect(parseNavSearch('?tab=breakdown&cycle=0').breakdownCycle).toBe(0);
    expect(parseNavSearch('?tab=breakdown&cycle=-99').breakdownCycle).toBe(-12);
    expect(parseNavSearch('?tab=overview&cycle=-2').breakdownCycle).toBe(0);

    // Unknown tab/sub fall back to defaults
    expect(parseNavSearch('?tab=bogus&sub=unknown&group=')).toEqual({
      groupId: null,
      tab: 'overview',
      settingsSub: 'general',
      breakdownSub: 'usage',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    // Overview & default subtabs omit redundant query params
    expect(
      serializeNavUrl({
        groupId: null,
        tab: 'overview',
        settingsSub: 'general',
        breakdownSub: 'usage',
        breakdownPool: 'all',
        breakdownCycle: 0,
      }),
    ).toBe('/');

    expect(
      serializeNavUrl({
        groupId: 'home-ultra',
        tab: 'settings',
        settingsSub: 'general',
        breakdownSub: 'usage',
        breakdownPool: 'all',
        breakdownCycle: 0,
      }),
    ).toBe('/?group=home-ultra&tab=settings');

    expect(
      serializeNavUrl({
        groupId: 'home-ultra',
        tab: 'settings',
        settingsSub: 'rules',
        breakdownSub: 'usage',
        breakdownPool: 'all',
        breakdownCycle: 0,
      }),
    ).toBe('/?group=home-ultra&tab=settings&sub=rules');

    expect(
      serializeNavUrl(
        {
          groupId: 'home-ultra',
          tab: 'breakdown',
          settingsSub: 'general',
          breakdownSub: 'rates',
          breakdownPool: 'all',
          breakdownCycle: 0,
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
        breakdownPool: 'gemini',
        breakdownCycle: -1,
      }),
    ).toBe('/?group=home-ultra&tab=breakdown&sub=events&pool=gemini&cycle=-1');

    expect(
      serializeNavUrl({
        groupId: 'home-ultra',
        tab: 'breakdown',
        settingsSub: 'general',
        breakdownSub: 'usage',
        breakdownPool: 'all',
        breakdownCycle: -3,
      }),
    ).toBe('/?group=home-ultra&tab=breakdown&cycle=-3');

    // Profile & settings/rates round-trips
    expect(parseNavSearch('?tab=profile')).toEqual({
      groupId: null,
      tab: 'profile',
      settingsSub: 'general',
      breakdownSub: 'usage',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    expect(parseNavSearch('?group=home-ultra&tab=profile')).toEqual({
      groupId: 'home-ultra',
      tab: 'profile',
      settingsSub: 'general',
      breakdownSub: 'usage',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    expect(
      serializeNavUrl({
        groupId: 'home-ultra',
        tab: 'profile',
        settingsSub: 'general',
        breakdownSub: 'usage',
        breakdownPool: 'all',
        breakdownCycle: 0,
      }),
    ).toBe('/?group=home-ultra&tab=profile');

    expect(
      serializeNavUrl({
        groupId: null,
        tab: 'profile',
        settingsSub: 'general',
        breakdownSub: 'usage',
        breakdownPool: 'all',
        breakdownCycle: 0,
      }),
    ).toBe('/?tab=profile');

    expect(parseNavSearch('?group=home-ultra&tab=settings&sub=rates')).toEqual({
      groupId: 'home-ultra',
      tab: 'settings',
      settingsSub: 'rates',
      breakdownSub: 'usage',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    expect(parseNavSearch('?group=home-ultra&tab=my-devices')).toEqual({
      groupId: 'home-ultra',
      tab: 'my-devices',
      settingsSub: 'general',
      breakdownSub: 'usage',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    expect(
      serializeNavUrl({
        groupId: 'home-ultra',
        tab: 'my-devices',
        settingsSub: 'general',
        breakdownSub: 'usage',
        breakdownPool: 'all',
        breakdownCycle: 0,
      }),
    ).toBe('/?group=home-ultra&tab=my-devices');

    // Global People directory tab round-trips with or without groupId
    expect(parseNavSearch('?tab=people')).toEqual({
      groupId: null,
      tab: 'people',
      settingsSub: 'general',
      breakdownSub: 'usage',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    expect(parseNavSearch('?group=home-ultra&tab=people')).toEqual({
      groupId: 'home-ultra',
      tab: 'people',
      settingsSub: 'general',
      breakdownSub: 'usage',
      breakdownPool: 'all',
      breakdownCycle: 0,
    });

    expect(
      serializeNavUrl({
        groupId: null,
        tab: 'people',
        settingsSub: 'general',
        breakdownSub: 'usage',
        breakdownPool: 'all',
        breakdownCycle: 0,
      }),
    ).toBe('/?tab=people');

    expect(
      serializeNavUrl({
        groupId: 'home-ultra',
        tab: 'people',
        settingsSub: 'general',
        breakdownSub: 'usage',
        breakdownPool: 'all',
        breakdownCycle: 0,
      }),
    ).toBe('/?group=home-ultra&tab=people');
  });

  it('timezone helpers validate, resolve, and format offsets & timestamps accurately', () => {
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Invalid/Zone')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone(null)).toBe(false);

    const browserTz = getBrowserTimeZone();
    expect(isValidTimeZone(browserTz)).toBe(true);
    expect(resolveEffectiveTimeZone(null)).toBe(browserTz);
    expect(resolveEffectiveTimeZone('Bogus/Zone')).toBe(browserTz);
    expect(resolveEffectiveTimeZone('Asia/Tokyo')).toBe('Asia/Tokyo');

    const winterMs = Date.parse('2026-01-15T12:00:00Z');
    const summerMs = Date.parse('2026-07-15T12:00:00Z');
    expect(formatTimeZoneOffsetLabel('UTC', winterMs)).toBe('UTC');
    expect(formatTimeZoneOffsetLabel('Asia/Shanghai', winterMs)).toBe('UTC+8');
    expect(formatTimeZoneOffsetLabel('Asia/Kolkata', winterMs)).toBe('UTC+5:30');
    expect(formatTimeZoneOffsetLabel('America/Los_Angeles', winterMs)).toBe('UTC-8');
    expect(formatTimeZoneOffsetLabel('America/Los_Angeles', summerMs)).toBe('UTC-7');

    const browserOffset = formatTimeZoneOffsetLabel(browserTz, winterMs);
    expect(formatTimeZoneShortLabel(null, 'zh-CN', winterMs)).toBe(`自动 · ${browserOffset}`);
    expect(formatTimeZoneShortLabel(null, 'en', winterMs)).toBe(`Auto · ${browserOffset}`);
    expect(formatTimeZoneShortLabel('Asia/Shanghai', 'zh-CN', winterMs)).toBe('Shanghai · UTC+8');
    expect(formatTimeZoneShortLabel('America/Los_Angeles', 'en', winterMs)).toBe(
      'Los Angeles · UTC-8',
    );

    const allZones = getAllSupportedTimeZones();
    for (const tz of COMMON_TIMEZONES) {
      expect(allZones).toContain(tz);
    }

    // Explicit timezone formatting on breakdown/event timestamps
    expect(formatMonthDayTimeInTimeZone('2026-12-10T01:30:00Z', 'Asia/Shanghai')).toBe(
      '12/10 09:30',
    );
    expect(formatMonthDayTimeInTimeZone('2026-12-10T01:30:00Z', 'America/Los_Angeles')).toBe(
      '12/09 17:30',
    );
    expect(formatEventTimestamp('2026-12-10T01:30:00Z', 'Asia/Shanghai')).toBe('12/10 09:30');
    expect(formatCycleSpan('2026-12-09T18:00:00Z', '2026-12-09T23:30:00Z', 'Asia/Shanghai')).toBe(
      '12/10 02:00 – 07:30',
    );
  });

  it('formatCycleSpan, formatSlotWindow, formatEventTimestamp, and formatCycleLabel format using browser local time', () => {
    const startIso = '2026-12-03T10:15:00Z';
    const endIso = '2026-12-10T10:15:00Z';
    const s = localParts(startIso);
    const e = localParts(endIso);

    expect(formatCycleSpan(startIso, endIso)).toBe(`${s.date} ${s.time} – ${e.date} ${e.time}`);
    expect(formatSlotWindow(startIso, endIso)).toBe(`${s.date} ${s.time} – ${e.date} ${e.time}`);
    expect(formatEventTimestamp(startIso)).toBe(`${s.date} ${s.time}`);

    // Same local date omits duplicate date on end timestamp
    const sameDayStart = '2026-12-09T12:00:00Z';
    const sameDayEnd = '2026-12-09T12:45:00Z';
    const sdStart = localParts(sameDayStart);
    const sdEnd = localParts(sameDayEnd);
    expect(formatCycleSpan(sameDayStart, sameDayEnd)).toBe(
      sdStart.date === sdEnd.date
        ? `${sdStart.date} ${sdStart.time} – ${sdEnd.time}`
        : `${sdStart.date} ${sdStart.time} – ${sdEnd.date} ${sdEnd.time}`,
    );

    // Invalid ISO strings fail gracefully
    expect(formatCycleSpan('not-a-date', endIso)).toBe('');
    expect(formatEventTimestamp('not-a-date')).toBe('not-a-date');

    expect(formatCycleLabel(tZh, 0)).toBe('本周期');
    expect(formatCycleLabel(tZh, -1)).toBe('上周期');
    expect(formatCycleLabel(tZh, -3)).toBe('前 3 周期');
    expect(formatCycleLabel(tEn, 0)).toBe('Current cycle');
    expect(formatCycleLabel(tEn, -1)).toBe('Previous cycle');
    expect(formatCycleLabel(tEn, -3)).toBe('3 cycles ago');
    expect(formatCycleLabel(tZh, 0, 'calendar')).toBe('近 7 天');
    expect(formatCycleLabel(tZh, -1, 'calendar')).toBe('前 7 天');
    expect(formatCycleLabel(tZh, -3, 'calendar')).toBe('前 3 周');
    expect(formatCycleLabel(tEn, 0, 'calendar')).toBe('Last 7 days');
    expect(formatCycleLabel(tEn, -1, 'calendar')).toBe('Prior 7 days');
    expect(formatCycleLabel(tEn, -3, 'calendar')).toBe('3w ago');

    // Calendar & pool-scoped min_cycle resolution and dual-pool official 7D divergence
    expect(
      resolveEffectiveMinCycle(
        {
          mode: 'calendar',
          pool_id: null,
          min_cycle: -3,
          pools: {
            gemini: makePoolMeta({ min_cycle: -1 }),
            '3p': makePoolMeta({ min_cycle: -2 }),
          },
        },
        'all',
      ),
    ).toBe(-3);
    expect(
      resolveEffectiveMinCycle(
        {
          mode: 'cycle',
          pool_id: 'gemini',
          min_cycle: -4,
          pools: {
            gemini: makePoolMeta({ min_cycle: -4 }),
            '3p': makePoolMeta({ min_cycle: -1 }),
          },
        },
        'gemini',
      ),
    ).toBe(-4);

    const officialDiv = getDualPoolOfficialDivergence(
      {
        gemini: {
          w5h: makeSnapshot({ idle: true, reset_at: null }),
          w7d: makeSnapshot({ idle: false, reset_at: '2026-12-21T02:07:13Z' }),
          member_7d_exhausted: false,
        },
        '3p': {
          w5h: makeSnapshot({ idle: true, reset_at: null }),
          w7d: makeSnapshot({ idle: false, reset_at: '2026-12-14T11:20:20Z' }),
          member_7d_exhausted: false,
        },
      },
      'UTC',
    );
    expect(officialDiv).toEqual({
      geminiSpan: '12/14 02:07–12/21',
      threePSpan: '12/07 11:20–12/14',
    });
  });

  it('computePctDelta and computePpDelta handle positive, negative, flat, new, and missing baselines', () => {
    expect(computePctDelta(100, null)).toEqual({ kind: 'none', pct: null, direction: 'flat' });
    expect(computePctDelta(100, undefined)).toEqual({ kind: 'none', pct: null, direction: 'flat' });
    expect(computePctDelta(0, 0)).toEqual({ kind: 'flat', pct: 0, direction: 'flat' });
    expect(computePctDelta(45, 0)).toEqual({ kind: 'new', pct: null, direction: 'up' });
    expect(computePctDelta(120, 100)).toEqual({ kind: 'pct', pct: 20, direction: 'up' });
    expect(computePctDelta(75, 100)).toEqual({ kind: 'pct', pct: -25, direction: 'down' });
    expect(computePctDelta(100.01, 100)).toEqual({ kind: 'flat', pct: 0, direction: 'flat' });

    expect(computePpDelta(null, 80)).toEqual({ kind: 'none', pp: null, direction: 'flat' });
    expect(computePpDelta(82.4, null)).toEqual({ kind: 'none', pp: null, direction: 'flat' });
    expect(computePpDelta(82.44, 80.0)).toEqual({ kind: 'pp', pp: 2.4, direction: 'up' });
    expect(computePpDelta(78.2, 80.0)).toEqual({ kind: 'pp', pp: -1.8, direction: 'down' });
    expect(computePpDelta(80.02, 80.0)).toEqual({ kind: 'flat', pp: 0, direction: 'flat' });
  });

  it('buildCycleDaySlots aggregates Day 1-7 by pool & member and pairs previous cycle slots', () => {
    const daily: CycleDayTrendItem[] = [
      {
        day_index: 1,
        slot_start: '2026-12-03T00:00:00Z',
        slot_end: '2026-12-04T00:00:00Z',
        pool_id: 'gemini',
        user_id: 'alice',
        api_usd: 10,
        quota_usd: 12,
        total_tokens: 1000,
      },
      {
        day_index: 1,
        slot_start: '2026-12-03T00:00:00Z',
        slot_end: '2026-12-04T00:00:00Z',
        pool_id: '3p',
        user_id: 'bob',
        api_usd: 4,
        quota_usd: 4,
        total_tokens: 400,
      },
      {
        day_index: 3,
        slot_start: '2026-12-05T00:00:00Z',
        slot_end: '2026-12-06T00:00:00Z',
        pool_id: 'gemini',
        user_id: 'alice',
        api_usd: 8,
        quota_usd: 8,
        total_tokens: 800,
      },
    ];
    const prevDaily: CycleDayTrendItem[] = [
      {
        day_index: 1,
        slot_start: '2026-11-26T00:00:00Z',
        slot_end: '2026-11-27T00:00:00Z',
        pool_id: 'gemini',
        user_id: 'alice',
        api_usd: 20,
        quota_usd: 20,
        total_tokens: 2000,
      },
    ];

    const allRes = buildCycleDaySlots({
      daily,
      prevDaily,
      poolFilter: 'all',
      selectedMembers: [],
      cycleStartIso: '2026-12-03T00:00:00Z',
      cycle: 0,
      elapsedSeconds: 3 * 86_400 - 3600, // Day 3 in progress
    });
    expect(allRes.days).toHaveLength(7);
    expect(allRes.maxUsd).toBe(20);
    expect(allRes.days[0]!.geminiUsd).toBe(12);
    expect(allRes.days[0]!.threePUsd).toBe(4);
    expect(allRes.days[0]!.totalUsd).toBe(16);
    expect(allRes.days[0]!.prevTotalUsd).toBe(20);
    expect(allRes.days[2]!.isCurrentDay).toBe(true);
    expect(allRes.days[2]!.isFuture).toBe(false);
    expect(allRes.days[3]!.isFuture).toBe(true);

    // Member filter restricts both current & previous cycle slots
    const bobOnly = buildCycleDaySlots({
      daily,
      prevDaily,
      poolFilter: 'all',
      selectedMembers: ['bob'],
      cycleStartIso: '2026-12-03T00:00:00Z',
      cycle: -1,
      elapsedSeconds: 7 * 86_400,
    });
    expect(bobOnly.days[0]!.totalUsd).toBe(4);
    expect(bobOnly.days[0]!.prevTotalUsd).toBe(0);
    expect(bobOnly.days.every((d) => !d.isFuture && !d.isCurrentDay)).toBe(true);

    // Exact 24h boundary (86400s) advances currentDayIndex to Day 2 (not future)
    const boundary24h = buildCycleDaySlots({
      daily: [],
      prevDaily: [],
      poolFilter: 'all',
      selectedMembers: [],
      cycleStartIso: '2026-12-03T00:00:00Z',
      cycle: 0,
      elapsedSeconds: 86_400,
    });
    expect(boundary24h.days[0]!.isCurrentDay).toBe(false);
    expect(boundary24h.days[0]!.isFuture).toBe(false);
    expect(boundary24h.days[1]!.isCurrentDay).toBe(true);
    expect(boundary24h.days[1]!.isFuture).toBe(false);
    expect(boundary24h.days[2]!.isFuture).toBe(true);

    // Day 7 with recorded usage (quota_usd > 0) is NEVER marked isFuture even if elapsedSeconds is smaller
    const day7Recorded = buildCycleDaySlots({
      daily: [
        {
          day_index: 7,
          slot_start: '2026-12-09T00:00:00Z',
          slot_end: '2026-12-10T00:00:00Z',
          pool_id: 'gemini',
          user_id: 'alice',
          api_usd: 5,
          quota_usd: 5,
          total_tokens: 500,
        },
      ],
      prevDaily: [],
      poolFilter: 'all',
      selectedMembers: [],
      cycleStartIso: '2026-12-03T00:00:00Z',
      cycle: 0,
      elapsedSeconds: 3600,
    });
    expect(day7Recorded.days[6]!.totalUsd).toBe(5);
    expect(day7Recorded.days[6]!.isFuture).toBe(false);
  });

  it('formatSharePct formats share percentages consistently with 1 decimal place', () => {
    expect(formatSharePct(16.67)).toBe('16.7%');
    expect(formatSharePct(20)).toBe('20.0%');
    expect(formatSharePct(33.33)).toBe('33.3%');
    expect(formatSharePct(19.99)).toBe('20.0%');
    expect(formatSharePct(0)).toBe('0.0%');
    expect(formatSharePct(100)).toBe('100.0%');
    expect(formatSharePct(Number.NaN)).toBe('0.0%');
  });

  it('formatShareHeadline and rowStatusLabel handle personal_7d_exhausted, pool_squeezed, over-limit, and normal states', () => {
    // 7D exhausted while 5H only 10% used -> MUST show 0.0% left, constrained zero (red), barFillPct 100
    const weekExhausted = makeSnapshot({
      user_share_progress_pct: 10,
      user_remaining_quota_usd: 0,
      remaining_reason: 'personal_7d_exhausted',
      status: 'OK',
    });
    expect(formatShareHeadline(tZh, weekExhausted)).toEqual({
      text: '还剩 0.0%',
      compactUsedText: '个人已用 10.0%',
      isOver: false,
      isPaused: false,
      isConstrainedZero: true,
      usedPct: 10,
      barFillPct: 100,
    });
    expect(rowStatusLabel(tZh, weekExhausted.status, weekExhausted.remaining_reason)).toEqual({
      text: '7D 用尽',
      tone: 'danger',
    });
    expect(rowStatusLabel(tEn, weekExhausted.status, weekExhausted.remaining_reason)).toEqual({
      text: '7D exhausted',
      tone: 'danger',
    });

    // Material pool constraint (>= 10pp cut, even if pool >= 30%): fair share = $120 (20% of $600), remaining = $30 -> 25.0% left
    const squeezed = makeSnapshot({
      cap_usd: 600,
      official_remaining_pct: 40,
      user_fair_share_pct: 20,
      user_share_progress_pct: 10,
      user_remaining_quota_usd: 30,
      remaining_reason: 'pool_squeezed',
      status: 'OK',
    });
    expect(formatShareHeadline(tZh, squeezed)).toEqual({
      text: '还剩 25.0%',
      compactUsedText: '个人已用 10.0%',
      isOver: false,
      isPaused: false,
      isConstrainedZero: false,
      usedPct: 10,
      barFillPct: 75,
    });
    // Row status no longer introduces a separate "受全池收紧" warning badge when non-zero,
    // but switches to danger "全池耗尽" when remaining is clamped to $0.
    expect(rowStatusLabel(tZh, squeezed.status, squeezed.remaining_reason, false)).toEqual({
      text: '正常',
      tone: 'muted',
    });
    expect(rowStatusLabel(tZh, squeezed.status, squeezed.remaining_reason, true)).toEqual({
      text: '全池耗尽',
      tone: 'danger',
    });
    expect(rowStatusLabel(tEn, squeezed.status, squeezed.remaining_reason, true)).toEqual({
      text: 'Pool empty',
      tone: 'danger',
    });

    // High-headroom pool (> 90%) with small gap: stays normal headline without false squeeze
    const earlyGap = makeSnapshot({
      cap_usd: 2400,
      official_remaining_pct: 95.8,
      user_fair_share_pct: 33.33,
      user_share_progress_pct: 1.5,
      user_remaining_quota_usd: 775,
      remaining_reason: 'pool_squeezed',
      status: 'OK',
    });
    expect(formatShareHeadline(tZh, earlyGap)).toEqual({
      text: '还剩 98.5%',
      compactUsedText: '个人已用 1.5%',
      isOver: false,
      isPaused: false,
      isConstrainedZero: false,
      usedPct: 1.5,
      barFillPct: 1.5,
    });

    // Partial pool squeezed with tiny positive remaining ($0.35) when pool is low -> stays non-zero, not red $0
    const squeezedTiny1 = makeSnapshot({
      cap_usd: 2400,
      official_remaining_pct: 5,
      user_fair_share_pct: 33.33,
      user_share_progress_pct: 40,
      user_remaining_quota_usd: 0.35,
      remaining_reason: 'pool_squeezed',
      status: 'OK',
    });
    const resTiny1 = formatShareHeadline(tZh, squeezedTiny1);
    expect(resTiny1.text).toBe('还剩 0.0%');
    expect(resTiny1.isConstrainedZero).toBe(false);

    const squeezedTiny2 = makeSnapshot({
      cap_usd: 1000,
      official_remaining_pct: 5,
      user_fair_share_pct: 20,
      user_share_progress_pct: 40,
      user_remaining_quota_usd: 0.35,
      remaining_reason: 'pool_squeezed',
      status: 'OK',
    });
    const resTiny2 = formatShareHeadline(tZh, squeezedTiny2);
    expect(resTiny2.text).toBe('还剩 0.2%');
    expect(resTiny2.isConstrainedZero).toBe(false);

    // Pool squeezed down to $0 -> isConstrainedZero true
    const squeezedZero = makeSnapshot({
      cap_usd: 600,
      user_fair_share_pct: 20,
      user_share_progress_pct: 10,
      user_remaining_quota_usd: 0,
      remaining_reason: 'pool_squeezed',
      status: 'OK',
    });
    expect(formatShareHeadline(tZh, squeezedZero).isConstrainedZero).toBe(true);
    expect(formatShareHeadline(tZh, squeezedZero).barFillPct).toBe(100);

    // Over 100%
    const overSnap = makeSnapshot({
      user_share_progress_pct: 115.3,
      user_remaining_quota_usd: 0,
      status: 'OVER_100',
    });
    expect(formatShareHeadline(tZh, overSnap)).toEqual({
      text: '已超额 +15.3%',
      compactUsedText: '个人超额 +15.3%',
      isOver: true,
      isPaused: false,
      isConstrainedZero: false,
      usedPct: 115.3,
      barFillPct: 100,
    });

    // Normal
    const normalSnap = makeSnapshot({
      user_share_progress_pct: 40,
      remaining_reason: 'normal',
      status: 'OK',
    });
    expect(formatShareHeadline(tZh, normalSnap)).toEqual({
      text: '还剩 60.0%',
      compactUsedText: '个人已用 40.0%',
      isOver: false,
      isPaused: false,
      isConstrainedZero: false,
      usedPct: 40,
      barFillPct: 40,
    });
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

  it('resolveHubPollingIntervals polls dashboard on all tabs (120s) and breakdown only on current usage cycle (120s)', () => {
    expect(DASHBOARD_POLL_MS).toBe(120_000);
    expect(BREAKDOWN_POLL_MS).toBe(120_000);

    expect(
      resolveHubPollingIntervals({
        tab: 'overview',
        breakdownSub: 'usage',
        breakdownCycle: 0,
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: 0 });

    expect(
      resolveHubPollingIntervals({
        tab: 'breakdown',
        breakdownSub: 'usage',
        breakdownCycle: 0,
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: BREAKDOWN_POLL_MS });

    expect(
      resolveHubPollingIntervals({
        tab: 'breakdown',
        breakdownSub: 'usage',
        breakdownCycle: -1,
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: 0 });

    expect(
      resolveHubPollingIntervals({
        tab: 'breakdown',
        breakdownSub: 'events',
        breakdownCycle: 0,
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: 0 });

    expect(
      resolveHubPollingIntervals({
        tab: 'settings',
        breakdownSub: 'usage',
        breakdownCycle: 0,
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: 0 });

    expect(
      resolveHubPollingIntervals({
        tab: 'people',
        breakdownSub: 'usage',
        breakdownCycle: 0,
      }),
    ).toEqual({ pollMs: DASHBOARD_POLL_MS, breakdownPollMs: 0 });
  });

  it('Slice 3 breakdown cycle helpers handle min_cycle clamping, dual-pool divergence, truncated cycles, and daily-rate deltas', () => {
    const freshBreakdown = {
      min_cycle: 0,
      cycle_end: '2026-12-14T02:00:00Z',
      pools: {
        gemini: makePoolMeta({ min_cycle: 0 }),
        '3p': makePoolMeta({
          cycle_start: '2026-12-07T11:20:00Z',
          cycle_end: '2026-12-14T11:20:00Z',
          min_cycle: 0,
        }),
      },
    };
    expect(resolveEffectiveMinCycle(freshBreakdown, 'all')).toBe(0);
    expect(resolveEffectiveMinCycle(freshBreakdown, 'gemini')).toBe(0);
    expect(resolveEffectiveMinCycle(freshBreakdown, '3p')).toBe(0);

    // Per-pool min_cycle differs between gemini and 3p
    const asymmetricBreakdown = {
      min_cycle: -3,
      cycle_end: '2026-12-14T02:00:00Z',
      pools: {
        gemini: makePoolMeta({ min_cycle: -3 }),
        '3p': makePoolMeta({
          cycle_start: '2026-12-07T02:30:00Z',
          cycle_end: '2026-12-14T02:30:00Z',
          min_cycle: -1,
        }),
      },
    };
    expect(resolveEffectiveMinCycle(asymmetricBreakdown, 'all')).toBe(-3);
    expect(resolveEffectiveMinCycle(asymmetricBreakdown, 'gemini')).toBe(-3);
    expect(resolveEffectiveMinCycle(asymmetricBreakdown, '3p')).toBe(-1);

    // Date range & dual-pool divergence (> 1h vs <= 1h) in explicit timezone
    expect(
      formatCycleDateRange('2026-12-07T02:07:00Z', '2026-12-14T02:07:00Z', 'Asia/Shanghai'),
    ).toBe('12/07 – 12/14');
    expect(
      formatPoolCycleShort('2026-12-07T02:07:00Z', '2026-12-14T02:07:00Z', 'Asia/Shanghai'),
    ).toBe('12/07 10:07–12/14');
    expect(getDualPoolCycleDivergence(freshBreakdown, 'all', 'Asia/Shanghai')).toEqual({
      geminiSpan: '12/07 10:00–12/14',
      threePSpan: '12/07 19:20–12/14',
    });
    expect(getDualPoolCycleDivergence(freshBreakdown, 'gemini', 'Asia/Shanghai')).toBeNull();
    // <= 1h apart (30 mins) -> no divergence chip
    expect(getDualPoolCycleDivergence(asymmetricBreakdown, 'all', 'Asia/Shanghai')).toBeNull();

    expect(resolveActivePoolCycleMeta(freshBreakdown, 'all')).toEqual(freshBreakdown.pools.gemini);
    expect(resolveActivePoolCycleMeta(freshBreakdown, '3p')).toEqual(freshBreakdown.pools['3p']);

    // Truncated cycle duration & daily-rate comparison
    const threeDaysSevenHours = 3 * 86_400 + 7 * 3600;
    expect(formatCycleDurationCompact(tZh, threeDaysSevenHours)).toBe('3天7时');
    expect(formatCycleDurationCompact(tEn, threeDaysSevenHours)).toBe('3d 7h');

    // Null comparison -> none
    expect(
      computeCycleDeltaWithPace({
        currentVal: 300,
        prevVal: null,
        comparison: null,
        cycle: 0,
        currentElapsedSeconds: 3 * 86_400,
        currentDurationSeconds: 7 * 86_400,
        isCurrentTruncated: false,
      }),
    ).toEqual({
      delta: { kind: 'none', pct: null, direction: 'flat' },
      usedDailyRate: false,
      prevDailyRate: null,
    });

    // Truncated previous cycle (3.5d @ $100/day = $350) vs full 7d current ($700) -> 0% daily-rate delta!
    const rateComp = computeCycleDeltaWithPace({
      currentVal: 700,
      prevVal: 350,
      comparison: {
        mode: 'truncated_overlap',
        compared_seconds: 3.5 * 86_400,
        prev_duration_seconds: 3.5 * 86_400,
        prev_truncated: true,
      },
      cycle: -1,
      currentElapsedSeconds: 7 * 86_400,
      currentDurationSeconds: 7 * 86_400,
      isCurrentTruncated: false,
    });
    expect(rateComp.usedDailyRate).toBe(true);
    expect(rateComp.prevDailyRate).toBe(100);
    expect(rateComp.delta).toEqual({ kind: 'flat', pct: 0, direction: 'flat' });

    // Truncated historical cycle marks days after cycle_end as isEndedEarly
    const truncatedDays = buildCycleDaySlots({
      daily: [
        {
          day_index: 1,
          slot_start: '2026-12-01T00:00:00Z',
          slot_end: '2026-12-02T00:00:00Z',
          pool_id: 'gemini',
          user_id: 'alice',
          api_usd: 20,
          quota_usd: 20,
          total_tokens: 1000,
        },
      ],
      prevDaily: [],
      poolFilter: 'all',
      selectedMembers: [],
      cycleStartIso: '2026-12-01T00:00:00Z',
      cycle: -1,
      elapsedSeconds: threeDaysSevenHours,
      isTruncated: true,
      cycleDurationSeconds: threeDaysSevenHours,
    });
    expect(truncatedDays.days[0]!.isEndedEarly).toBe(false);
    expect(truncatedDays.days[3]!.isEndedEarly).toBe(false); // Day 4 partially ran (7h)
    expect(truncatedDays.days[4]!.isEndedEarly).toBe(true); // Day 5+ never started
    expect(truncatedDays.days[6]!.isEndedEarly).toBe(true);
  });

  it('computeGroupLoggedSpendUsd computes group 5H/7D spend cleanly without rounding jitter', () => {
    const rowAlice: FamilyMemberPoolRow = {
      user_id: 'alice',
      display_name: 'Alice',
      member_status: 'active',
      w5h: makeSnapshot({ user_quota_usd: 12.5 }),
      w7d: makeSnapshot({ user_quota_usd: 80 }),
      member_7d_exhausted: false,
    };
    const rowBob: FamilyMemberPoolRow = {
      user_id: 'bob',
      display_name: 'Bob',
      member_status: 'active',
      w5h: makeSnapshot({ user_quota_usd: 7.5 }),
      w7d: makeSnapshot({ user_quota_usd: 40 }),
      member_7d_exhausted: false,
    };
    const snap5h = makeSnapshot({ cap_usd: 600, logged_group_used_pct: 3.33 });
    expect(computeGroupLoggedSpendUsd(snap5h, [rowAlice, rowBob], '5h')).toBe(20);

    // Fallback to logged_group_used_pct when rows are empty
    expect(
      computeGroupLoggedSpendUsd(
        makeSnapshot({ cap_usd: 600, logged_group_used_pct: 10 }),
        [],
        '5h',
      ),
    ).toBe(60);

    // Zero spend
    expect(
      computeGroupLoggedSpendUsd(
        makeSnapshot({ cap_usd: 600, logged_group_used_pct: 0 }),
        [],
        '5h',
      ),
    ).toBe(0);
  });

  it('resolveShareProgressTone maps 7D share progress and alert states consistently', () => {
    expect(resolveShareProgressTone(makeSnapshot({ user_share_progress_pct: 42.3 }))).toBe('ok');
    expect(
      resolveShareProgressTone(makeSnapshot({ user_share_progress_pct: 82, status: 'WARN_80' })),
    ).toBe('warn');
    expect(
      resolveShareProgressTone(makeSnapshot({ user_share_progress_pct: 96, status: 'WARN_95' })),
    ).toBe('warn');
    expect(
      resolveShareProgressTone(makeSnapshot({ user_share_progress_pct: 100, status: 'WARN_95' })),
    ).toBe('danger');
    expect(
      resolveShareProgressTone(
        makeSnapshot({
          user_share_progress_pct: 70,
          remaining_reason: 'personal_7d_exhausted',
        }),
      ),
    ).toBe('danger');
    expect(
      resolveShareProgressTone(makeSnapshot({ user_share_progress_pct: 110, status: 'OVER_100' })),
    ).toBe('danger');
    expect(
      resolveShareProgressTone(makeSnapshot({ user_share_progress_pct: null, status: 'OK' })),
    ).toBe('muted');
    expect(
      resolveShareProgressTone(
        makeSnapshot({
          user_share_progress_pct: 0,
          status: 'N_A',
          remaining_reason: 'paused_or_zero_weight',
        }),
      ),
    ).toBe('muted');
  });

  describe('consumeLoginTokenFromHash', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('returns null when no token is present in location.hash', async () => {
      vi.stubGlobal('window', {
        location: { hash: '#other=1', pathname: '/', search: '' },
        history: { replaceState: vi.fn() },
      });
      await expect(consumeLoginTokenFromHash()).resolves.toBeNull();
    });

    it('exchanges #token=..., clears hash, and preserves returned group_id', async () => {
      const replaceState = vi.fn();
      vi.stubGlobal('window', {
        location: { hash: '#token=mem_tok_2', pathname: '/', search: '?group=grp_1' },
        history: { replaceState },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              user_id: 'u2',
              group_id: 'grp_2',
              role: 'member',
              expires_at: '2026-12-20T00:00:00Z',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      );

      await expect(consumeLoginTokenFromHash()).resolves.toEqual({
        ok: true,
        groupId: 'grp_2',
      });
      expect(replaceState).toHaveBeenCalledWith(null, '', '/?group=grp_1');
    });

    it('returns error result when token exchange fails', async () => {
      const replaceState = vi.fn();
      vi.stubGlobal('window', {
        location: { hash: '#token=bad_tok', pathname: '/', search: '' },
        history: { replaceState },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ error: 'unauthorized', message: 'Invalid token' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );

      await expect(consumeLoginTokenFromHash('Fallback error')).resolves.toEqual({
        ok: false,
        error: 'Invalid token',
      });
      expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    });
  });

  describe('recentEventsCache', () => {
    afterEach(() => {
      clearRecentEventsCache();
    });

    it('enforces current (30s) and historical (300s) TTLs and LRU cap of 20', () => {
      const t0 = 1_700_000_000_000;
      setRecentEventsCacheEntry('cur', {
        events: [],
        nextCursor: null,
        hasMore: false,
        windowSpan: null,
        fetchedAt: t0,
      });
      setRecentEventsCacheEntry('hist', {
        events: [],
        nextCursor: null,
        hasMore: false,
        windowSpan: null,
        fetchedAt: t0,
      });

      expect(getFreshRecentEventsCacheEntry('cur', 0, t0 + 29_999)).not.toBeNull();
      expect(getFreshRecentEventsCacheEntry('cur', 0, t0 + 30_000)).toBeNull();
      expect(getRecentEventsCacheEntry('cur')).toBeUndefined();

      expect(getFreshRecentEventsCacheEntry('hist', -1, t0 + 299_999)).not.toBeNull();
      expect(getFreshRecentEventsCacheEntry('hist', -1, t0 + 300_000)).toBeNull();

      for (let i = 0; i < 22; i++) {
        setRecentEventsCacheEntry(`k${i}`, {
          events: [],
          nextCursor: null,
          hasMore: false,
          windowSpan: null,
          fetchedAt: t0,
        });
      }
      expect(getRecentEventsCacheEntry('k0')).toBeUndefined();
      expect(getRecentEventsCacheEntry('k1')).toBeUndefined();
      expect(getRecentEventsCacheEntry('k2')).toBeDefined();
      expect(getRecentEventsCacheEntry('k21')).toBeDefined();
    });
  });
});
