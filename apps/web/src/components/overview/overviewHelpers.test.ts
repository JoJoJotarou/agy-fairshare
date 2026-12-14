import {
  compareCliVersions,
  getCliVersionStatus,
  RECOMMENDED_CLI_VERSION,
} from '@agy-fairshare/shared';
import { describe, expect, it } from 'vitest';
import {
  CLI_INSTALL_CMD_POSIX,
  CLI_INSTALL_CMD_WINDOWS,
  computeWeeklyPaceAdvisory,
  formatOverviewWindowSpan,
  getCliUpgradeCommand,
  isMaterialPoolConstraint,
  isOverviewWindowSyncing,
  resolveMemberGapDisplay,
  resolveOverviewWindowForPool,
  rowStatusLabel,
  stateBadge,
  summarizeOutdatedCliDevices,
} from '@/components/overview/overviewHelpers';
import { translate, type MessageKey, type MessageParams } from '@/i18n';

const tZh = (key: MessageKey, params?: MessageParams) => translate('zh-CN', key, params);

describe('formatOverviewWindowSpan', () => {
  it('formats 7D anchored span with month/day and time', () => {
    expect(
      formatOverviewWindowSpan({ idle: false, reset_at: '2026-12-14T02:00:00Z' }, '7d', 'UTC'),
    ).toBe('12/07 02:00 – 12/14 02:00');
  });

  it('formats 5H same-day span without repeating month/day', () => {
    expect(
      formatOverviewWindowSpan({ idle: false, reset_at: '2026-12-10T18:00:00Z' }, '5h', 'UTC'),
    ).toBe('13:00 – 18:00');
  });

  it('formats 5H cross-midnight span with month/day on both ends', () => {
    expect(
      formatOverviewWindowSpan({ idle: false, reset_at: '2026-12-11T02:00:00Z' }, '5h', 'UTC'),
    ).toBe('12/10 21:00 – 12/11 02:00');
  });

  it('converts spans accurately across timezones such as Asia/Shanghai vs UTC', () => {
    // 10:00 UTC -> 18:00 Asia/Shanghai (same-day 13:00 - 18:00 in Shanghai)
    expect(
      formatOverviewWindowSpan(
        { idle: false, reset_at: '2026-12-10T10:00:00Z' },
        '5h',
        'Asia/Shanghai',
      ),
    ).toBe('13:00 – 18:00');

    // 18:00 UTC -> 02:00+1 Asia/Shanghai (crosses midnight in Shanghai, same-day in UTC)
    expect(
      formatOverviewWindowSpan(
        { idle: false, reset_at: '2026-12-10T18:00:00Z' },
        '5h',
        'Asia/Shanghai',
      ),
    ).toBe('12/10 21:00 – 12/11 02:00');

    // 7D in Asia/Shanghai (+8h)
    expect(
      formatOverviewWindowSpan(
        { idle: false, reset_at: '2026-12-14T02:00:00Z' },
        '7d',
        'Asia/Shanghai',
      ),
    ).toBe('12/07 10:00 – 12/14 10:00');
  });

  it('returns null when window is idle, reset_at is null, or date is invalid', () => {
    expect(
      formatOverviewWindowSpan({ idle: true, reset_at: '2026-12-14T02:00:00Z' }, '7d', 'UTC'),
    ).toBeNull();
    expect(formatOverviewWindowSpan({ idle: false, reset_at: null }, '5h', 'UTC')).toBeNull();
    expect(
      formatOverviewWindowSpan({ idle: false, reset_at: 'not-a-date' }, '5h', 'UTC'),
    ).toBeNull();
  });
});

describe('resolveOverviewWindowForPool & isOverviewWindowSyncing', () => {
  it('defaults to 7d when 5h is idle and 7d is active unless user explicitly selected 5h', () => {
    const pool = {
      w5h: { idle: true },
      w7d: { idle: false },
    };
    expect(resolveOverviewWindowForPool(pool, null)).toBe('7d');
    expect(resolveOverviewWindowForPool(pool, '5h')).toBe('5h');
    expect(resolveOverviewWindowForPool(pool, '7d')).toBe('7d');
  });

  it('defaults to 5h when 5h is active or both windows are idle', () => {
    expect(
      resolveOverviewWindowForPool(
        {
          w5h: { idle: false },
          w7d: { idle: false },
        },
        null,
      ),
    ).toBe('5h');
    expect(
      resolveOverviewWindowForPool(
        {
          w5h: { idle: true },
          w7d: { idle: true },
        },
        null,
      ),
    ).toBe('5h');
  });

  it('identifies post-expiry awaiting_new_cycle or unanchored active windows as syncing rather than idle', () => {
    expect(isOverviewWindowSyncing({ idle: true, reset_at: null, awaiting_new_cycle: true })).toBe(
      true,
    );
    expect(
      isOverviewWindowSyncing({ idle: false, reset_at: null, awaiting_new_cycle: false }),
    ).toBe(true);
    expect(
      isOverviewWindowSyncing({
        idle: false,
        reset_at: '2026-12-21T02:07:13Z',
        awaiting_new_cycle: false,
      }),
    ).toBe(false);
    expect(isOverviewWindowSyncing({ idle: true, reset_at: null, awaiting_new_cycle: false })).toBe(
      false,
    );
  });
});

describe('resolveMemberGapDisplay, isMaterialPoolConstraint, and simplified stateBadge', () => {
  it('falls back to unexplained_pct in v4 full/0-15% cycles when split fields are null', () => {
    expect(
      resolveMemberGapDisplay({
        not_joined_count: 0,
        pre_trust_gap_pct: null,
        syncing_pct: null,
        unexplained_pct: 1.73,
        official_remaining_pct: 96.53,
      }),
    ).toEqual({
      mode: 'unexplained',
      gapPct: 1.7,
      isMaterialGap: false,
    });

    expect(
      resolveMemberGapDisplay({
        not_joined_count: 0,
        pre_trust_gap_pct: null,
        syncing_pct: null,
        unexplained_pct: 6.4,
        official_remaining_pct: 80,
      }),
    ).toEqual({
      mode: 'unexplained',
      gapPct: 6.4,
      isMaterialGap: true,
    });

    expect(
      resolveMemberGapDisplay({
        not_joined_count: 0,
        pre_trust_gap_pct: null,
        syncing_pct: null,
        unexplained_pct: null,
        official_remaining_pct: null,
      }),
    ).toEqual({
      mode: 'none',
      isMaterialGap: false,
    });
  });

  it('triggers material pool constraint when cut >= 10pp or clamped to $0, while ignoring small early gaps', () => {
    // Small temporary 2.8pp gap -> NOT materially constrained
    expect(
      isMaterialPoolConstraint({
        remaining_reason: 'pool_squeezed',
        cap_usd: 2400,
        user_fair_share_pct: 33.33,
        user_share_progress_pct: 1.5,
        user_remaining_quota_usd: 775,
      }),
    ).toBe(false);

    // Nominal left cut by >= 10pp (even if pool remaining >= 30%) -> materially constrained
    expect(
      isMaterialPoolConstraint({
        remaining_reason: 'pool_squeezed',
        cap_usd: 2400,
        user_fair_share_pct: 33.33,
        user_share_progress_pct: 15,
        user_remaining_quota_usd: 380,
      }),
    ).toBe(true);

    // Clamped to $0 -> always materially constrained
    expect(
      isMaterialPoolConstraint({
        remaining_reason: 'pool_squeezed',
        cap_usd: 600,
        user_fair_share_pct: 20,
        user_share_progress_pct: 10,
        user_remaining_quota_usd: 0,
      }),
    ).toBe(true);

    // Non-zero pool_squeezed simplifies away the separate "全池偏紧" badge,
    // while $0 pool exhaustion shows danger "全池已耗尽" / "全池耗尽" instead of green "余量充裕"
    expect(stateBadge(tZh, 'OK', 'pool_squeezed', false)).toEqual({
      text: '余量充裕',
      tone: 'ok',
    });
    expect(stateBadge(tZh, 'OK', 'pool_squeezed', true)).toEqual({
      text: '全池已耗尽',
      tone: 'danger',
    });
    expect(rowStatusLabel(tZh, 'OK', 'pool_squeezed', false)).toEqual({
      text: '正常',
      tone: 'muted',
    });
    expect(rowStatusLabel(tZh, 'OK', 'pool_squeezed', true)).toEqual({
      text: '全池耗尽',
      tone: 'danger',
    });
  });
});

describe('computeWeeklyPaceAdvisory', () => {
  const base7d = {
    idle: false,
    reset_at: '2026-12-21T02:00:00Z',
    cap_usd: 2400,
    user_fair_share_pct: 33.33,
    user_share_progress_pct: 2,
    user_remaining_quota_usd: 784,
    remaining_reason: 'normal' as const,
    status: 'OK' as const,
    tail_borrow_open: false,
  };

  it('returns early status during the first 12h or <5% usage and computes daily budget', () => {
    const nowMs = Date.parse('2026-12-14T06:00:00Z'); // 6.83 days left
    const res = computeWeeklyPaceAdvisory(base7d, '7d', nowMs);
    expect(res).not.toBeNull();
    expect(res!.status).toBe('early');
    expect(res!.remainingDays).toBe(6.8);
    expect(res!.dailySharePct).toBeCloseTo(14.3, 1);
    expect(res!.dailyUsd).toBeGreaterThan(100);
  });

  it('classifies fast, steady, and surplus paces accurately mid-cycle', () => {
    const midMs = Date.parse('2026-12-17T14:00:00Z'); // exactly 3.5 days left (expected 50% remaining)
    expect(
      computeWeeklyPaceAdvisory(
        { ...base7d, user_share_progress_pct: 70, user_remaining_quota_usd: 240 },
        '7d',
        midMs,
      )?.status,
    ).toBe('fast');
    expect(
      computeWeeklyPaceAdvisory(
        { ...base7d, user_share_progress_pct: 48, user_remaining_quota_usd: 416 },
        '7d',
        midMs,
      )?.status,
    ).toBe('steady');
    expect(
      computeWeeklyPaceAdvisory(
        { ...base7d, user_share_progress_pct: 25, user_remaining_quota_usd: 600 },
        '7d',
        midMs,
      )?.status,
    ).toBe('surplus');
  });

  it('avoids dividing by fractional days in the final 24h and returns null for 5h / idle / over-limit', () => {
    const final6hMs = Date.parse('2026-12-20T20:00:00Z');
    const res = computeWeeklyPaceAdvisory(
      { ...base7d, user_share_progress_pct: 80, user_remaining_quota_usd: 160 },
      '7d',
      final6hMs,
    );
    expect(res).not.toBeNull();
    expect(res!.remainingHours).toBe(6);
    expect(res!.dailySharePct).toBeNull();
    expect(res!.dailyUsd).toBeNull();

    expect(computeWeeklyPaceAdvisory(base7d, '5h', final6hMs)).toBeNull();
    expect(computeWeeklyPaceAdvisory({ ...base7d, idle: true }, '7d', final6hMs)).toBeNull();
    expect(
      computeWeeklyPaceAdvisory({ ...base7d, status: 'OVER_100' }, '7d', final6hMs),
    ).toBeNull();
  });
});

describe('CLI version comparison and upgrade helpers', () => {
  it('compares SemVer prereleases and classifies legacy, outdated, and current CLI versions', () => {
    expect(compareCliVersions('0.1.0-beta.1', '0.1.0-beta.2')).toBe(-1);
    expect(compareCliVersions('v0.1.0-beta.4', '0.1.0-beta.4')).toBe(0);
    expect(compareCliVersions('0.1.0', '0.1.0-beta.4')).toBe(1);
    expect(compareCliVersions('0.1.0-beta.10', '0.1.0-beta.4')).toBe(1);
    expect(compareCliVersions('invalid', '0.1.0-beta.4')).toBeNull();

    expect(getCliVersionStatus('0.1.0-beta.1')).toBe('legacy');
    expect(getCliVersionStatus('0.1.0-beta.2')).toBe('outdated');
    expect(getCliVersionStatus('0.1.0-beta.3')).toBe('outdated');
    expect(getCliVersionStatus(RECOMMENDED_CLI_VERSION)).toBe('current');
    expect(getCliVersionStatus('0.1.0')).toBe('current');
  });

  it('summarizes outdated active devices and selects OS-specific upgrade commands', () => {
    expect(getCliUpgradeCommand('windows')).toBe(CLI_INSTALL_CMD_WINDOWS);
    expect(getCliUpgradeCommand('macos')).toBe(CLI_INSTALL_CMD_POSIX);
    expect(getCliUpgradeCommand('linux')).toBe(CLI_INSTALL_CMD_POSIX);

    expect(
      summarizeOutdatedCliDevices([
        { os: 'macos', agent_version: RECOMMENDED_CLI_VERSION, status: 'active' },
        { os: 'windows', agent_version: '0.1.0-beta.1', status: 'revoked' },
      ]),
    ).toBeNull();

    expect(
      summarizeOutdatedCliDevices([
        { os: 'macos', agent_version: '0.1.0-beta.3', status: 'active' },
        { os: 'windows', agent_version: '0.1.0-beta.1', status: 'active' },
      ]),
    ).toEqual({
      worstStatus: 'legacy',
      lowestVersion: '0.1.0-beta.1',
      targetVersion: RECOMMENDED_CLI_VERSION,
      outdatedCount: 2,
      hasWindows: true,
      hasPosix: true,
    });

    // Prefers a parseable SemVer string over an unparseable version string
    expect(
      summarizeOutdatedCliDevices([
        { os: 'linux', agent_version: 'dev', status: 'active' },
        { os: 'macos', agent_version: '0.1.0-beta.2', status: 'active' },
      ])?.lowestVersion,
    ).toBe('0.1.0-beta.2');
  });
});
