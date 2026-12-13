import { createDefaultGroupConfig } from '@agy-fairshare/shared/constants';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CalibrationWindowPanel } from '@/components/settings/CalibrationWindowPanel';
import {
  CalibrationHowItWorks,
  PoolCalibrationCard,
  WindowCapsCard,
} from '@/components/settings/WindowCapsCard';
import { I18nProvider, type Locale } from '@/i18n';
import {
  buildCalibrationChartModel,
  formatCompactPct,
  formatCompactUsd,
  formatCyclePeriod,
  formatDeviationPct,
  formatRatioFraction,
} from '@/lib/calibrationView';
import type { AdminCalibrationResponse, Calibration5hDetail, Calibration7dDetail } from '@/types';

const NOW_ISO = '2026-12-12T12:00:00Z';
const NOW_MS = Date.parse(NOW_ISO);

function make7dDetail(overrides?: Partial<Calibration7dDetail>): Calibration7dDetail {
  return {
    pool_id: 'gemini',
    cap_usd: 2500,
    cap_source: 'auto_median',
    manual_locked: false,
    preset_cap_usd: 2400,
    prior_cap_usd: 2400,
    prior_source: 'prev_cycle',
    cycle_start_at: '2026-12-07T00:00:00Z',
    cycle_end_at: '2026-12-14T00:00:00Z',
    is_full_cycle: true,
    trust_start_at: null,
    p_now_pct: 48.5,
    u_total_usd: 1212.5,
    u_post_usd: 1212.5,
    p_delta_pct: 48.5,
    last_calibrated_step: 3,
    next_milestone_pct: 60,
    quiet_status: 'ready',
    not_joined_count: 0,
    device_readings_count: 3,
    device_spread_pp: 0.4,
    device_spread_warning: false,
    last_sample: {
      measured_at: '2026-12-11T03:00:00Z',
      p_used_pct: 46.2,
      u_usd: 1155,
      implied_cap_usd: 2500,
      milestone_pct: 45,
      is_diff_mode: false,
    },
    drop_alert: {
      active: false,
      measured_cap_usd: null,
      deviation_pct: null,
      measured_at: null,
      p_used_pct: null,
      u_usd: null,
    },
    gaps: {
      pre_trust_gap_pct: 0,
      syncing_pct: 0,
      not_joined_count: 0,
    },
    points: [
      {
        point_at: '2026-12-08T03:00:00Z',
        cap_usd: 2450,
        p_used_pct: 18,
        p_measured_pct: 18,
        u_measured_usd: 441,
        alert: false,
        not_joined_count: 0,
      },
      {
        point_at: '2026-12-11T03:00:00Z',
        cap_usd: 2500,
        p_used_pct: 46.2,
        p_measured_pct: 46.2,
        u_measured_usd: 1155,
        alert: false,
        not_joined_count: 0,
      },
    ],
    cycles: [
      {
        cycle_start_at: '2026-11-30T00:00:00Z',
        cycle_end_at: '2026-12-07T00:00:00Z',
        prior_cap_usd: 2400,
        prior_source: 'preset',
        cap_usd: 2400,
        u_measured_usd: 1800,
        p_measured_pct: 75,
        deviation_pct: 0,
        finalized_at: '2026-12-07T00:05:00Z',
      },
    ],
    ...overrides,
  };
}

function make5hDetail(overrides?: Partial<Calibration5hDetail>): Calibration5hDetail {
  return {
    pool_id: 'gemini',
    cap_usd: 625,
    cap_source: 'auto_median',
    manual_locked: false,
    linked_to_7d: true,
    ratio_of_7d: 0.25,
    derived_cap_usd: 625,
    p_now_pct: 10,
    reset_at: '2026-12-12T17:00:00Z',
    idle: false,
    device_readings_count: 3,
    device_spread_pp: 0.2,
    ...overrides,
  };
}

function renderWithLocale(node: React.ReactElement, locale: Locale = 'zh-CN'): string {
  return renderToStaticMarkup(<I18nProvider initialLocale={locale}>{node}</I18nProvider>);
}

describe('calibrationView helpers & UI components', () => {
  it('formats USD, percentages, deviations, cycle periods, and 5H ratios cleanly', () => {
    expect(formatCompactUsd(2500)).toBe('$2500');
    expect(formatCompactUsd(22.5)).toBe('$22.5');
    expect(formatCompactPct(46.2)).toBe('46.2%');
    expect(formatDeviationPct(-28.0)).toBe('-28%');
    expect(formatDeviationPct(null)).toBe('—');
    expect(formatRatioFraction(0.25)).toBe('1/4');
    expect(formatRatioFraction(0.5)).toBe('1/2');
    expect(formatCyclePeriod('2026-12-07T00:00:00Z', '2026-12-14T00:00:00Z', 'UTC')).toBe(
      '12/07 – 12/14',
    );
  });

  it('builds 7D milestone chart model with prior line and plotted points', () => {
    const model = buildCalibrationChartModel(make7dDetail(), NOW_MS);
    expect(model.points.length).toBe(2);
    expect(model.linePath.startsWith('M ')).toBe(true);
    expect(model.priorLine.capUsd).toBe(2400);
    expect(model.yTicks.length).toBeGreaterThanOrEqual(3);
  });

  it('renders drop alert with one-click apply button, device spread warning, and 5H ratio link', () => {
    const w7d = make7dDetail({
      device_spread_pp: 5.87,
      device_spread_warning: true,
      drop_alert: {
        active: true,
        measured_cap_usd: 1800,
        deviation_pct: -28,
        measured_at: NOW_ISO,
        p_used_pct: 45,
        u_usd: 810,
      },
    });
    const w5h = make5hDetail();

    const htmlZh = renderWithLocale(
      <PoolCalibrationCard
        poolId="gemini"
        w7d={w7d}
        w5h={w5h}
        nowMs={NOW_MS}
        busyKey={null}
        onSaveManualCap={async () => {}}
        onRestoreAutoCap={async () => {}}
        onApplyMeasured={async () => {}}
        onRequestAction={() => {}}
      />,
      'zh-CN',
    );
    expect(htmlZh).toContain('采用 $1800');
    expect(htmlZh).toContain('5.9%');
    expect(htmlZh).toContain('1/4');
    expect(htmlZh).toContain('$625');
    expect(htmlZh).toContain('已完成 45% 档');

    const htmlEn = renderWithLocale(
      <CalibrationWindowPanel detail={w7d} nowMs={NOW_MS} onApplyMeasured={() => {}} />,
      'en',
    );
    expect(htmlEn).toContain('Apply $1800');
    expect(htmlEn).toContain('45% milestone');
  });

  it('renders WindowCapsCard and explainer without errors', () => {
    const cal: AdminCalibrationResponse = {
      group_id: 'home-ultra',
      server_time_utc: NOW_ISO,
      pools: {
        gemini: { w5h: make5hDetail(), w7d: make7dDetail() },
        '3p': {
          w5h: make5hDetail({ pool_id: '3p', ratio_of_7d: 0.5, cap_usd: 50, derived_cap_usd: 50 }),
          w7d: make7dDetail({
            pool_id: '3p',
            cap_usd: 100,
            preset_cap_usd: 100,
            prior_cap_usd: 100,
          }),
        },
      },
    };
    const html = renderWithLocale(
      <WindowCapsCard
        section="rules"
        groupId="home-ultra"
        groupConfig={createDefaultGroupConfig('Home', 'ultra_20x')}
        calibration={cal}
        onRefresh={async () => {}}
        notify={() => {}}
      />,
      'zh-CN',
    );
    expect(html).toContain('Gemini · 7D 周限');
    expect(html).toContain('Claude / GPT (3P) · 7D 周限');

    const howHtml = renderWithLocale(<CalibrationHowItWorks defaultOpen />, 'zh-CN');
    expect(howHtml).toContain('15% 阶梯一步除法');
  });
});
