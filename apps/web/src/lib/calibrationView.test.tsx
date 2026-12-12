import { createDefaultGroupConfig } from '@agy-fairshare/shared/constants';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HeroQuotaCard } from '@/components/overview/HeroQuotaCard';
import { resolveMemberGapDisplay } from '@/components/overview/overviewHelpers';
import { CalibrationWindowPanel } from '@/components/settings/CalibrationWindowPanel';
import {
  CalibrationHowItWorks,
  PoolCalibrationCard,
  WindowCapsCard,
} from '@/components/settings/WindowCapsCard';
import { TooltipProvider } from '@/components/ui/tooltip';
import { I18nProvider, type Locale } from '@/i18n';
import {
  buildCalibrationChartModel,
  deriveFormulaModel,
  deriveLedgerModel,
  formatCapUncertainty,
  formatCompactPct,
  formatCompactUsd,
  formatCyclePeriod,
  formatDeviationPct,
} from '@/lib/calibrationView';
import type {
  AdminCalibrationResponse,
  CalibrationPoint,
  CalibrationWindowDetail,
  FamilyMemberPoolRow,
  WindowSnapshot,
} from '@/types';

const NOW_ISO = '2026-12-12T12:00:00Z';
const NOW_MS = Date.parse(NOW_ISO);
const CYCLE_START_ISO = '2026-12-07T00:00:00Z';
const CYCLE_END_ISO = '2026-12-14T00:00:00Z';
const TRUST_START_ISO = '2026-12-11T00:00:00Z';

type DetailOverrides = {
  pool_id?: CalibrationWindowDetail['pool_id'];
  window_type?: CalibrationWindowDetail['window_type'];
  current?: Partial<CalibrationWindowDetail['current']>;
  gaps?: Partial<CalibrationWindowDetail['gaps']>;
  alert?: Partial<CalibrationWindowDetail['alert']>;
  points?: CalibrationWindowDetail['points'];
  cycles?: CalibrationWindowDetail['cycles'];
};

function makeDetail(overrides: DetailOverrides = {}): CalibrationWindowDetail {
  return {
    pool_id: overrides.pool_id ?? 'gemini',
    window_type: overrides.window_type ?? '7d',
    current: {
      cap_usd: 2400,
      rel_sd: 0.03,
      prior_cap_usd: 2000,
      prior_rel_sd: 0.5,
      prior_source: 'preset',
      trust_start_at: TRUST_START_ISO,
      p_trust_pct: 45,
      p_now_pct: 54,
      u_pre_usd: 1008,
      u_post_usd: 216,
      u_post_received_usd: 206.4,
      p_post_pct: 9,
      observation_valid: true,
      delta_pp: 0.5,
      cycle_start_at: CYCLE_START_ISO,
      cycle_end_at: CYCLE_END_ISO,
      coarse_granularity_warning: false,
      inferred_step_pp: null,
      ...(overrides.current ?? {}),
    },
    gaps: {
      pre_trust_gap_pct: 3,
      syncing_pct: 0.4,
      not_joined_count: 0,
      ...(overrides.gaps ?? {}),
    },
    alert: {
      active: false,
      deviation_pct: null,
      prev_cap_usd: null,
      ...(overrides.alert ?? {}),
    },
    points: overrides.points ?? [
      {
        point_at: '2026-12-11T00:00:00Z',
        cap_usd: 2000,
        rel_sd: 0.5,
        p_used_pct: 45,
        p_post_pct: 0,
        u_post_usd: 0,
        syncing_pct: 0,
        pre_trust_gap_pct: 3,
        alert: false,
        not_joined_count: 0,
      },
      {
        point_at: '2026-12-11T18:00:00Z',
        cap_usd: 2320,
        rel_sd: 0.08,
        p_used_pct: 50,
        p_post_pct: 5,
        u_post_usd: 120,
        syncing_pct: 0.5,
        pre_trust_gap_pct: 3,
        alert: false,
        not_joined_count: 0,
      },
      {
        point_at: NOW_ISO,
        cap_usd: 2400,
        rel_sd: 0.03,
        p_used_pct: 54,
        p_post_pct: 9,
        u_post_usd: 216,
        syncing_pct: 0.4,
        pre_trust_gap_pct: 3,
        alert: false,
        not_joined_count: 0,
      },
    ],
    cycles: overrides.cycles ?? [
      {
        cycle_start_at: '2026-11-30T00:00:00Z',
        cycle_end_at: '2026-12-07T00:00:00Z',
        trust_start_at: '2026-11-30T00:10:00Z',
        p_trust_pct: 0,
        prior_cap_usd: 2350,
        prior_rel_sd: 0.2,
        prior_source: 'prev_cycle',
        cap_usd: 2400,
        rel_sd: 0.02,
        u_post_usd: 2160,
        p_post_pct: 90,
        pre_trust_gap_pct: 0,
        deviation_pct: 2.1,
        finalized_at: '2026-12-07T00:30:00Z',
      },
    ],
  };
}

function makeSnapshot(overrides: Partial<WindowSnapshot> = {}): WindowSnapshot {
  return {
    idle: false,
    cap_usd: 2400,
    cap_source: 'auto_median',
    official_remaining_pct: 46,
    logged_group_used_pct: 50.6,
    unexplained_pct: 3.4,
    pre_trust_gap_pct: 3,
    syncing_pct: 0.4,
    not_joined_count: 0,
    tail_borrow_open: false,
    shared_borrow_usd: 0,
    reset_at: CYCLE_END_ISO,
    observed_at: '2026-12-12T11:55:00Z',
    user_api_usd: 360,
    user_quota_usd: 360,
    user_pool_pct: 15,
    user_fair_share_pct: 25,
    user_share_progress_pct: 60,
    user_remaining_quota_usd: 240,
    remaining_reason: 'normal',
    status: 'OK',
    ...overrides,
  };
}

function renderWithProviders(node: React.ReactElement, locale: Locale = 'zh-CN'): string {
  return renderToStaticMarkup(
    <I18nProvider initialLocale={locale}>
      <TooltipProvider>{node}</TooltipProvider>
    </I18nProvider>,
  );
}

describe('calibrationView formatting helpers', () => {
  it('formats cap uncertainty and flags >10% as warning', () => {
    expect(formatCapUncertainty(null)).toBeNull();
    expect(formatCapUncertainty(-0.1)).toBeNull();
    expect(formatCapUncertainty(0.03)).toEqual({ pct: 3, text: '±3%', isWarning: false });
    expect(formatCapUncertainty(0.1)).toEqual({ pct: 10, text: '±10%', isWarning: false });
    expect(formatCapUncertainty(0.11)).toEqual({ pct: 11, text: '±11%', isWarning: true });
    expect(formatCapUncertainty(0.5)).toEqual({ pct: 50, text: '±50%', isWarning: true });
  });

  it('formats compact USD and percentages cleanly', () => {
    expect(formatCompactUsd(2400)).toBe('$2400');
    expect(formatCompactUsd(216.001)).toBe('$216');
    expect(formatCompactUsd(216.5)).toBe('$216.50');
    expect(formatCompactPct(9.0)).toBe('9%');
    expect(formatCompactPct(8.6)).toBe('8.6%');
    expect(formatCompactPct(0.02)).toBe('0%');
  });

  it('formats deviation badges and flags >8% magnitude', () => {
    expect(formatDeviationPct(null)).toBeNull();
    expect(formatDeviationPct(0)).toEqual({ text: '0%', direction: 'flat', isLarge: false });
    expect(formatDeviationPct(2.1)).toEqual({ text: '+2.1%', direction: 'up', isLarge: false });
    expect(formatDeviationPct(-12)).toEqual({ text: '−12%', direction: 'down', isLarge: true });
  });

  it('formats cycle period for 7d and 5h in a given timezone', () => {
    expect(formatCyclePeriod('2026-11-30T00:00:00Z', '2026-12-07T00:00:00Z', '7d', 'UTC')).toBe(
      '11/30 – 12/07',
    );
    expect(formatCyclePeriod('2026-12-12T01:00:00Z', '2026-12-12T06:00:00Z', '5h', 'UTC')).toBe(
      '12/12 01:00–06:00',
    );
  });
});

describe('deriveLedgerModel', () => {
  it('returns not_joined before all members join', () => {
    const detail = makeDetail({
      current: { trust_start_at: null, p_trust_pct: null, p_now_pct: 18 },
      gaps: { pre_trust_gap_pct: null, syncing_pct: null, not_joined_count: 2 },
    });
    expect(deriveLedgerModel(detail)).toEqual({
      status: 'not_joined',
      notJoinedCount: 2,
      officialUsedPct: 18,
    });
  });

  it('returns waiting_trust when everyone joined but trust_start_at is still null', () => {
    const detail = makeDetail({
      current: { trust_start_at: null, p_trust_pct: null, p_now_pct: 5 },
      gaps: { pre_trust_gap_pct: null, syncing_pct: null, not_joined_count: 0 },
    });
    expect(deriveLedgerModel(detail)).toEqual({
      status: 'waiting_trust',
      officialUsedPct: 5,
    });
  });

  it('computes aligned pre/post official, reported, and gap bars for mid-cycle state', () => {
    const ledger = deriveLedgerModel(makeDetail());
    expect(ledger.status).toBe('ready');
    if (ledger.status !== 'ready') return;

    expect(ledger.official.prePct).toBe(45);
    expect(ledger.official.postPct).toBe(9);
    expect(ledger.official.totalPct).toBe(54);

    expect(ledger.reported.prePct).toBe(42);
    expect(ledger.reported.postPct).toBe(8.6);
    expect(ledger.reported.totalPct).toBe(50.6);

    expect(ledger.gap.preGapPct).toBe(3);
    expect(ledger.gap.syncingPct).toBe(0.4);
    expect(ledger.gap.totalPct).toBe(3.4);

    // Pre-trust gap ends right where pre-trust official ends
    expect(ledger.gap.preGapLeftPct + ledger.gap.preGapWidthPct).toBeCloseTo(
      ledger.official.preWidthPct,
      4,
    );
    // Syncing gap ends right where post-trust official ends and never overlaps pre-trust gap
    expect(ledger.gap.syncingLeftPct).toBeGreaterThanOrEqual(ledger.official.preWidthPct - 1e-6);
    expect(ledger.gap.syncingLeftPct + ledger.gap.syncingWidthPct).toBeCloseTo(
      ledger.official.preWidthPct + ledger.official.postWidthPct,
      4,
    );
  });

  it('clamps over-backfilled pre-trust usage cleanly without negative gaps', () => {
    const detail = makeDetail({
      current: { p_trust_pct: 30, p_now_pct: 40, u_pre_usd: 900, u_post_received_usd: 240 },
      gaps: { pre_trust_gap_pct: 0, syncing_pct: 0, not_joined_count: 0 },
    });
    const ledger = deriveLedgerModel(detail);
    expect(ledger.status).toBe('ready');
    if (ledger.status !== 'ready') return;
    expect(ledger.gap.preGapPct).toBe(0);
    expect(ledger.gap.syncingPct).toBe(0);
    expect(ledger.gap.totalPct).toBe(0);
  });
});

describe('deriveFormulaModel', () => {
  it('returns waiting_prior before trust start', () => {
    const detail = makeDetail({
      current: {
        trust_start_at: null,
        prior_source: 'preset',
        prior_cap_usd: 2000,
        prior_rel_sd: 0.5,
      },
      gaps: { pre_trust_gap_pct: null, syncing_pct: null, not_joined_count: 2 },
    });
    expect(deriveFormulaModel(detail)).toEqual({
      kind: 'waiting_prior',
      priorSource: 'preset',
      priorCapUsd: 2000,
      relSdPct: 50,
    });
  });

  it('returns early_prior when p_post_pct < 2', () => {
    const detail = makeDetail({
      current: {
        prior_source: 'prev_cycle',
        prior_cap_usd: 2400,
        rel_sd: 0.19,
        p_post_pct: 1.2,
        observation_valid: false,
      },
    });
    expect(deriveFormulaModel(detail)).toEqual({
      kind: 'early_prior',
      priorSource: 'prev_cycle',
      priorCapUsd: 2400,
      relSdPct: 19,
      pPostPct: 1.2,
    });
  });

  it('uses observation_valid flag and returns no_usage_prior (never "$0 ÷ ...") when U_post = 0 and p_post_pct >= 2', () => {
    const detail = makeDetail({
      current: {
        cap_usd: 2000,
        rel_sd: 0.5,
        prior_source: 'preset',
        prior_cap_usd: 2000,
        prior_rel_sd: 0.5,
        u_post_usd: 0,
        p_post_pct: 4.5,
        observation_valid: false,
      },
    });
    expect(deriveFormulaModel(detail)).toEqual({
      kind: 'no_usage_prior',
      priorSource: 'preset',
      priorCapUsd: 2000,
      relSdPct: 50,
      pPostPct: 4.5,
    });
    const html = renderWithProviders(
      <CalibrationWindowPanel detail={detail} nowMs={NOW_MS} onRequestRelearn={() => {}} />,
      'zh-CN',
    );
    expect(html).not.toContain('$0 ÷');
    expect(html).toContain('起点后尚无已结算上报用量');
  });

  it('returns learned exact formula when observed ratio matches current cap', () => {
    const res = deriveFormulaModel(makeDetail());
    expect(res.kind).toBe('learned');
    if (res.kind !== 'learned') return;
    expect(res.uPostUsd).toBe(216);
    expect(res.pPostPct).toBe(9);
    expect(res.observedCapUsd).toBeCloseTo(2400, 2);
    expect(res.differsFromObserved).toBe(false);
  });

  it('flags differsFromObserved when prior blend noticeably shifts cap from raw ratio', () => {
    const detail = makeDetail({
      current: {
        cap_usd: 2180,
        rel_sd: 0.08,
        prior_source: 'prev_cycle',
        prior_cap_usd: 2400,
        u_post_usd: 126,
        p_post_pct: 6,
      },
    });
    const res = deriveFormulaModel(detail);
    expect(res.kind).toBe('learned');
    if (res.kind !== 'learned') return;
    expect(res.observedCapUsd).toBeCloseTo(2100, 2);
    expect(res.differsFromObserved).toBe(true);
  });
});

describe('buildCalibrationChartModel', () => {
  it('handles empty points cleanly without NaN coordinates', () => {
    const detail = makeDetail({
      current: {
        trust_start_at: null,
        p_trust_pct: null,
        cycle_start_at: null,
        cycle_end_at: null,
      },
      gaps: { pre_trust_gap_pct: null, syncing_pct: null, not_joined_count: 1 },
      points: [],
    });
    const chart = buildCalibrationChartModel(detail, NOW_MS);
    expect(chart.hasPoints).toBe(false);
    expect(chart.linePath).toBeNull();
    expect(chart.bandPath).toBeNull();
    expect(chart.trustMarker).toBeNull();
    expect(chart.preTrustShade?.reason).toBe('not_joined');
    expect(Number.isFinite(chart.priorLine.y)).toBe(true);
    expect(chart.yTicks.length).toBeGreaterThanOrEqual(3);
    expect(chart.xTicks).toHaveLength(8);
  });

  it('handles single point, mid-cycle trust start, and alert spans', () => {
    const alertPts: CalibrationPoint[] = [
      {
        point_at: '2026-12-08T00:00:00Z',
        cap_usd: 2380,
        rel_sd: 0.14,
        p_used_pct: 4,
        p_post_pct: 4,
        u_post_usd: 95,
        syncing_pct: 0.2,
        pre_trust_gap_pct: 0,
        alert: false,
        not_joined_count: 0,
      },
      {
        point_at: '2026-12-09T00:00:00Z',
        cap_usd: 2120,
        rel_sd: 0.06,
        p_used_pct: 12,
        p_post_pct: 12,
        u_post_usd: 254,
        syncing_pct: 0.3,
        pre_trust_gap_pct: 0,
        alert: true,
        not_joined_count: 0,
      },
      {
        point_at: '2026-12-10T00:00:00Z',
        cap_usd: 2110,
        rel_sd: 0.04,
        p_used_pct: 20,
        p_post_pct: 20,
        u_post_usd: 422,
        syncing_pct: 0.1,
        pre_trust_gap_pct: 0,
        alert: true,
        not_joined_count: 0,
      },
    ];
    const detail = makeDetail({
      current: {
        cap_usd: 2110,
        rel_sd: 0.04,
        prior_cap_usd: 2400,
        prior_source: 'prev_cycle',
        trust_start_at: '2026-12-07T02:00:00Z',
        p_trust_pct: 0,
      },
      alert: { active: true, deviation_pct: -12.1, prev_cap_usd: 2400 },
      points: alertPts,
    });
    const chart = buildCalibrationChartModel(detail, NOW_MS);
    expect(chart.hasPoints).toBe(true);
    expect(chart.linePath).toContain('M');
    expect(chart.bandPath).toContain('Z');
    expect(chart.trustMarker).not.toBeNull();
    expect(chart.alertSpans).toHaveLength(1);
    expect(chart.alertSpans[0]!.width).toBeGreaterThan(20);
    expect(chart.latestPoint?.alert).toBe(true);
  });

  it('aligns trust marker label to the left when trust start is near cycle end and emits 5h ticks', () => {
    const detail = makeDetail({
      window_type: '5h',
      current: {
        cycle_start_at: '2026-12-12T07:00:00Z',
        cycle_end_at: '2026-12-12T12:00:00Z',
        trust_start_at: '2026-12-12T11:30:00Z',
      },
      points: [
        {
          point_at: '2026-12-12T11:45:00Z',
          cap_usd: 600,
          rel_sd: 0.12,
          p_used_pct: 12,
          p_post_pct: 4,
          u_post_usd: 24,
          syncing_pct: 0,
          pre_trust_gap_pct: 0,
          alert: false,
          not_joined_count: 0,
        },
      ],
    });
    const chart = buildCalibrationChartModel(detail, NOW_MS);
    expect(chart.xTicks).toHaveLength(6);
    expect(chart.xTicks[1]!.kind).toBe('hour');
    expect(chart.trustMarker?.labelAlign).toBe('end');
    expect(chart.linePath).toContain('M');
  });

  it('computes y-domain from the real drawn ±50% preset band without clipping', () => {
    const detail = makeDetail({
      current: {
        cap_usd: 2000,
        rel_sd: 0.5,
        prior_cap_usd: 2000,
        prior_rel_sd: 0.5,
        prior_source: 'preset',
        trust_start_at: '2026-12-11T00:00:00Z',
        p_trust_pct: 10,
        u_post_usd: 0,
        p_post_pct: 0,
        observation_valid: false,
      },
      points: [
        {
          point_at: '2026-12-11T00:00:00Z',
          cap_usd: 2000,
          rel_sd: 0.5,
          p_used_pct: 10,
          p_post_pct: 0,
          u_post_usd: 0,
          syncing_pct: 0,
          pre_trust_gap_pct: 0,
          alert: false,
          not_joined_count: 0,
        },
        {
          point_at: '2026-12-11T06:00:00Z',
          cap_usd: 2100,
          rel_sd: 0.25,
          p_used_pct: 15,
          p_post_pct: 5,
          u_post_usd: 105,
          syncing_pct: 0,
          pre_trust_gap_pct: 0,
          alert: false,
          not_joined_count: 0,
        },
      ],
    });
    const chart = buildCalibrationChartModel(detail, NOW_MS);
    // Point 1 draws upper = 2000 * 1.5 = 3000 and lower = 2000 * 0.5 = 1000
    expect(chart.yMax).toBeGreaterThanOrEqual(3000);
    expect(chart.yMin).toBeLessThanOrEqual(1000);
    expect(chart.bandPath).toContain('Z');
  });
});

describe('resolveMemberGapDisplay', () => {
  it('handles not_joined, split gaps, zero gaps, and none', () => {
    expect(
      resolveMemberGapDisplay({
        not_joined_count: 2,
        pre_trust_gap_pct: null,
        syncing_pct: null,
        unexplained_pct: 12,
      }),
    ).toEqual({ mode: 'not_joined', notJoinedCount: 2, barPct: 12, isMaterialGap: true });

    expect(
      resolveMemberGapDisplay({
        not_joined_count: 0,
        pre_trust_gap_pct: 3,
        syncing_pct: 0.4,
        unexplained_pct: 3.4,
      }),
    ).toEqual({
      mode: 'split',
      preTrustGapPct: 3,
      syncingPct: 0.4,
      totalGapPct: 3.4,
      isMaterialGap: false,
    });

    expect(
      resolveMemberGapDisplay({
        not_joined_count: 0,
        pre_trust_gap_pct: 0.02,
        syncing_pct: 0,
        unexplained_pct: 0,
      }),
    ).toEqual({
      mode: 'split',
      preTrustGapPct: 0,
      syncingPct: 0,
      totalGapPct: 0,
      isMaterialGap: false,
    });

    expect(
      resolveMemberGapDisplay({
        not_joined_count: 0,
        pre_trust_gap_pct: null,
        syncing_pct: null,
        unexplained_pct: null,
      }),
    ).toEqual({ mode: 'none', isMaterialGap: false });
  });
});

describe('WindowCapsCard & CalibrationHowItWorks (admin SSR)', () => {
  const groupConfig = createDefaultGroupConfig('Test Group', 'ultra_20x', 'g1');

  it('renders mid-cycle learning, alert banner, coarse warning, history table, and zero jargon', () => {
    const midCycle = makeDetail({
      current: { coarse_granularity_warning: true, inferred_step_pp: 5 },
    });
    const alertDetail = makeDetail({
      pool_id: '3p',
      current: {
        cap_usd: 2110,
        rel_sd: 0.04,
        prior_cap_usd: 2400,
        prior_rel_sd: 0.2,
        prior_source: 'prev_cycle',
        trust_start_at: '2026-12-07T01:00:00Z',
        p_trust_pct: 0,
        p_now_pct: 25,
        u_pre_usd: 0,
        u_post_usd: 527.5,
        u_post_received_usd: 527.5,
        p_post_pct: 25,
      },
      gaps: { pre_trust_gap_pct: 0, syncing_pct: 0, not_joined_count: 0 },
      alert: { active: true, deviation_pct: -12.1, prev_cap_usd: 2400 },
    });
    const w5h = makeDetail({
      window_type: '5h',
      current: { cap_usd: 600, rel_sd: 0.05, prior_cap_usd: 600, prior_source: 'prev_cycle' },
    });

    const calibration: AdminCalibrationResponse = {
      group_id: 'g1',
      server_time_utc: NOW_ISO,
      pools: {
        gemini: { w7d: midCycle, w5h },
        '3p': { w7d: alertDetail, w5h: { ...w5h, pool_id: '3p' } },
      },
    };

    const htmlZh = renderWithProviders(
      <>
        <WindowCapsCard
          section="rules"
          groupId="g1"
          groupConfig={groupConfig}
          calibration={calibration}
          onRefresh={async () => {}}
          notify={() => {}}
        />
        <CalibrationHowItWorks defaultOpen />
      </>,
      'zh-CN',
    );

    expect(htmlZh).toContain('窗口额度估算');
    expect(htmlZh).toContain('起点后已上报 $216 ÷ 起点后官方已用 9% = $2400（±3%）');
    expect(htmlZh).toContain('起点前缺口 3%');
    expect(htmlZh).toContain('同步中 0.4%');
    expect(htmlZh).toContain('官方剩余百分比跳变步长偏粗（约 5 个百分点）');
    expect(htmlZh).toContain('本周周限比上周低 12%：可能是官方调整了额度，也可能有设备漏采');
    expect(htmlZh).toContain('重新学习');
    expect(htmlZh).toContain('这个数怎么来的？');
    expect(htmlZh).toContain(
      formatCyclePeriod('2026-11-30T00:00:00Z', '2026-12-07T00:00:00Z', '7d'),
    );
    expect(htmlZh).toContain('role="img"');

    // No technical jargon in UI copy
    expect(htmlZh).not.toMatch(/Kalman|posterior|rel_sd|先验/i);

    const htmlEn = renderWithProviders(
      <>
        <WindowCapsCard
          section="rules"
          groupId="g1"
          groupConfig={groupConfig}
          calibration={calibration}
          onRefresh={async () => {}}
          notify={() => {}}
        />
        <CalibrationHowItWorks defaultOpen />
      </>,
      'en',
    );

    expect(htmlEn).toContain('Pool Limit Estimates');
    expect(htmlEn).toContain('Post-trust reported $216 ÷ post-trust official 9% = $2400 (±3%)');
    expect(htmlEn).toContain('12% lower than last week');
    expect(htmlEn).toContain('How this estimate works');
    expect(htmlEn).not.toMatch(/Kalman|posterior|rel_sd/i);
  });

  it('renders before-trust-start state cleanly with not joined count', () => {
    const beforeTrust = makeDetail({
      current: {
        cap_usd: 2000,
        rel_sd: 0.5,
        prior_cap_usd: 2000,
        prior_rel_sd: 0.5,
        prior_source: 'preset',
        trust_start_at: null,
        p_trust_pct: null,
        p_now_pct: 14,
        u_pre_usd: 180,
        u_post_usd: 0,
        u_post_received_usd: 0,
        p_post_pct: 0,
      },
      gaps: { pre_trust_gap_pct: null, syncing_pct: null, not_joined_count: 2 },
      points: [],
      cycles: [],
    });

    const html = renderWithProviders(
      <PoolCalibrationCard
        poolId="gemini"
        w7d={beforeTrust}
        w5h={{ ...beforeTrust, window_type: '5h' }}
        nowMs={NOW_MS}
        busyKey={null}
        onRequestAction={() => {}}
      />,
      'zh-CN',
    );

    expect(html).toContain('还有 2 人未接入');
    expect(html).toContain('暂未开始学习，当前沿用套餐预设 $2000（±50%）');
    expect(html).not.toContain('起点前缺口');
  });
});

describe('HeroQuotaCard (member-facing dashboard)', () => {
  const rows: FamilyMemberPoolRow[] = [
    {
      user_id: 'alice',
      display_name: 'Alice',
      member_status: 'active',
      w5h: makeSnapshot(),
      w7d: makeSnapshot(),
      member_7d_exhausted: false,
    },
  ];

  it('shows split pre-trust gap & syncing without ± and without legacy 未同步差额 copy', () => {
    const snap = makeSnapshot({ pre_trust_gap_pct: 3, syncing_pct: 0.4, not_joined_count: 0 });
    const htmlZh = renderWithProviders(
      <HeroQuotaCard activeSnap={snap} w7dSnap={snap} activeRows={rows} win="7d" nowMs={NOW_MS} />,
      'zh-CN',
    );

    expect(htmlZh).toContain('约剩 $1104.00 / $2400.00');
    expect(htmlZh).not.toContain('±');
    expect(htmlZh).not.toContain('未同步差额');
    expect(htmlZh).toContain('起点前缺口');
    expect(htmlZh).toContain('3.0%');
    expect(htmlZh).toContain('同步中');
    expect(htmlZh).toContain('0.4%');
    expect(htmlZh).toContain('3.4%');

    const htmlEn = renderWithProviders(
      <HeroQuotaCard activeSnap={snap} w7dSnap={snap} activeRows={rows} win="7d" nowMs={NOW_MS} />,
      'en',
    );
    expect(htmlEn).toContain('Pre-trust gap');
    expect(htmlEn).toContain('Syncing');
    expect(htmlEn).not.toContain('Unsynced gap');
    expect(htmlEn).not.toContain('±');
  });

  it('shows not joined count before trust start and omits zero-value split legends', () => {
    const notJoinedSnap = makeSnapshot({
      not_joined_count: 2,
      pre_trust_gap_pct: null,
      syncing_pct: null,
      unexplained_pct: 10,
    });
    const htmlNotJoined = renderWithProviders(
      <HeroQuotaCard
        activeSnap={notJoinedSnap}
        w7dSnap={notJoinedSnap}
        activeRows={rows}
        win="7d"
        nowMs={NOW_MS}
      />,
      'zh-CN',
    );
    expect(htmlNotJoined).toContain('还有 2 人未接入');
    expect(htmlNotJoined).not.toContain('起点前缺口');
    expect(htmlNotJoined).not.toContain('同步中');

    const syncingOnlySnap = makeSnapshot({
      not_joined_count: 0,
      pre_trust_gap_pct: 0,
      syncing_pct: 0.6,
      unexplained_pct: 0.6,
    });
    const htmlSyncOnly = renderWithProviders(
      <HeroQuotaCard
        activeSnap={syncingOnlySnap}
        w7dSnap={syncingOnlySnap}
        activeRows={rows}
        win="7d"
        nowMs={NOW_MS}
      />,
      'zh-CN',
    );
    expect(htmlSyncOnly).not.toContain('起点前缺口');
    expect(htmlSyncOnly).toContain('同步中');
    expect(htmlSyncOnly).toContain('0.6%');
  });
});
