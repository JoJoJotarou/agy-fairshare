import { extractTimeZoneDateParts } from '@/lib/timezone';
import type {
  CalibrationPoint,
  CalibrationPriorSource,
  CalibrationWindowDetail,
  WindowType,
} from '@/types';

export const CAP_UNCERTAINTY_WARN_THRESHOLD_PCT = 10;
export const FORMULA_MIN_POST_PCT = 2;
export const FORMULA_BLEND_DIFF_THRESHOLD = 0.015;
export const ALERT_DEVIATION_THRESHOLD_PCT = 8;

const WINDOW_DURATION_MS: Record<WindowType, number> = {
  '5h': 5 * 3_600_000,
  '7d': 7 * 86_400_000,
};

export interface CapUncertaintyDisplay {
  pct: number;
  text: string;
  isWarning: boolean;
}

/**
 * Convert a relative standard deviation (e.g. `0.04` -> `±4%`) into display metadata.
 * Returns `null` when missing, non-finite, or negative.
 */
export function formatCapUncertainty(relSd?: number | null): CapUncertaintyDisplay | null {
  if (typeof relSd !== 'number' || !Number.isFinite(relSd) || relSd < 0) {
    return null;
  }
  const pct = Math.round(relSd * 100);
  return {
    pct,
    text: `±${pct}%`,
    isWarning: pct > CAP_UNCERTAINTY_WARN_THRESHOLD_PCT,
  };
}

/**
 * Compact dollar formatting for formulas, axis labels, and cycle summaries:
 * whole dollars drop `.00` (`$2400`), fractional dollars keep 2 decimals (`$216.50`).
 */
export function formatCompactUsd(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return '$0';
  }
  const rounded = Math.round(amount * 100) / 100;
  if (Math.abs(rounded - Math.round(rounded)) < 0.005) {
    return `$${Math.round(rounded)}`;
  }
  return `$${rounded.toFixed(2)}`;
}

/**
 * Compact percentage formatting: 1 decimal, dropping `.0` (`9%`, `8.6%`, `0.4%`).
 */
export function formatCompactPct(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) {
    return '0%';
  }
  const rounded = Math.round(pct * 10) / 10;
  if (Object.is(rounded, -0) || Math.abs(rounded) < 0.05) {
    return '0%';
  }
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// Ledger Bars Model (D7 / midweek.html)
// ---------------------------------------------------------------------------

export interface ReadyLedgerModel {
  status: 'ready';
  scaleMaxPct: number;
  official: {
    totalPct: number;
    prePct: number;
    postPct: number;
    preWidthPct: number;
    postWidthPct: number;
  };
  reported: {
    totalPct: number;
    prePct: number;
    postPct: number;
    preWidthPct: number;
    postWidthPct: number;
  };
  gap: {
    totalPct: number;
    preGapPct: number;
    syncingPct: number;
    preGapLeftPct: number;
    preGapWidthPct: number;
    syncingLeftPct: number;
    syncingWidthPct: number;
  };
}

export type LedgerModel =
  | {
      status: 'not_joined';
      notJoinedCount: number;
      officialUsedPct: number | null;
    }
  | {
      status: 'waiting_trust';
      officialUsedPct: number | null;
    }
  | ReadyLedgerModel;

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Derive the 3-row ledger bar layout (official used / reported / gap),
 * aligned on a shared horizontal percentage scale just like midweek.html.
 */
export function deriveLedgerModel(detail: CalibrationWindowDetail): LedgerModel {
  const { current, gaps } = detail;

  if (gaps.not_joined_count > 0) {
    return {
      status: 'not_joined',
      notJoinedCount: gaps.not_joined_count,
      officialUsedPct: current.p_now_pct !== null ? round1(clampPct(current.p_now_pct)) : null,
    };
  }

  if (current.trust_start_at === null || current.p_trust_pct === null) {
    return {
      status: 'waiting_trust',
      officialUsedPct: current.p_now_pct !== null ? round1(clampPct(current.p_now_pct)) : null,
    };
  }

  const cap = current.cap_usd > 0 ? current.cap_usd : 1;
  const officialPre = clampPct(current.p_trust_pct);
  const officialPost =
    current.p_now_pct !== null
      ? clampPct(Math.max(0, current.p_now_pct - officialPre))
      : clampPct(current.p_post_pct);
  const officialTotal = clampPct(officialPre + officialPost);

  const reportedPre = clampPct((100 * Math.max(0, current.u_pre_usd)) / cap);
  const reportedPost = clampPct((100 * Math.max(0, current.u_post_received_usd)) / cap);
  const reportedTotal = clampPct(reportedPre + reportedPost);

  const preGapPct = clampPct(
    gaps.pre_trust_gap_pct !== null
      ? gaps.pre_trust_gap_pct
      : Math.max(0, officialPre - reportedPre),
  );
  const syncingPct = clampPct(
    gaps.syncing_pct !== null ? gaps.syncing_pct : Math.max(0, officialPost - reportedPost),
  );
  const gapTotal = clampPct(preGapPct + syncingPct);

  const maxBar = Math.max(officialTotal, reportedTotal, officialPre + officialPost, 10);
  // Pick a clean scale ceiling (multiple of 10%, min 20%, max 100%) so mid-cycle bars fill the track nicely
  const scaleMaxPct =
    maxBar >= 85 ? 100 : Math.min(100, Math.max(20, Math.ceil((maxBar * 1.1) / 10) * 10));
  const toTrackPct = (val: number) => Math.max(0, Math.min(100, (val / scaleMaxPct) * 100));

  // Align gap bars directly under the deficits of Bar 1 (official used):
  // - preGap sits right before officialPre
  // - syncing sits right before officialPre + officialPost (never overlapping preGap)
  const preGapStart = Math.max(0, officialPre - preGapPct);
  const syncingStart = Math.max(officialPre, officialPre + officialPost - syncingPct);

  return {
    status: 'ready',
    scaleMaxPct,
    official: {
      totalPct: round1(officialTotal),
      prePct: round1(officialPre),
      postPct: round1(officialPost),
      preWidthPct: toTrackPct(officialPre),
      postWidthPct: toTrackPct(officialPost),
    },
    reported: {
      totalPct: round1(reportedTotal),
      prePct: round1(reportedPre),
      postPct: round1(reportedPost),
      preWidthPct: toTrackPct(reportedPre),
      postWidthPct: toTrackPct(reportedPost),
    },
    gap: {
      totalPct: round1(gapTotal),
      preGapPct: round1(preGapPct),
      syncingPct: round1(syncingPct),
      preGapLeftPct: toTrackPct(preGapStart),
      preGapWidthPct: toTrackPct(preGapPct),
      syncingLeftPct: toTrackPct(syncingStart),
      syncingWidthPct: toTrackPct(syncingPct),
    },
  };
}

// ---------------------------------------------------------------------------
// Formula Summary Model (D11 / plain language)
// ---------------------------------------------------------------------------

export type FormulaModel =
  | {
      kind: 'waiting_prior';
      priorSource: CalibrationPriorSource;
      priorCapUsd: number;
      relSdPct: number;
    }
  | {
      kind: 'early_prior';
      priorSource: CalibrationPriorSource;
      priorCapUsd: number;
      relSdPct: number;
      pPostPct: number;
    }
  | {
      kind: 'no_usage_prior';
      priorSource: CalibrationPriorSource;
      priorCapUsd: number;
      relSdPct: number;
      pPostPct: number;
    }
  | {
      kind: 'learned';
      uPostUsd: number;
      pPostPct: number;
      observedCapUsd: number;
      capUsd: number;
      relSdPct: number;
      differsFromObserved: boolean;
      priorSource: CalibrationPriorSource;
    };

export function deriveFormulaModel(detail: CalibrationWindowDetail): FormulaModel {
  const { current, gaps } = detail;
  const relSdPct = Math.round(Math.max(0, current.rel_sd) * 100);

  if (gaps.not_joined_count > 0 || current.trust_start_at === null) {
    return {
      kind: 'waiting_prior',
      priorSource: current.prior_source,
      priorCapUsd: current.prior_cap_usd,
      relSdPct: Math.round(Math.max(0, current.prior_rel_sd) * 100),
    };
  }

  if (!current.observation_valid) {
    if (current.p_post_pct < FORMULA_MIN_POST_PCT) {
      return {
        kind: 'early_prior',
        priorSource: current.prior_source,
        priorCapUsd: current.prior_cap_usd,
        relSdPct,
        pPostPct: round1(current.p_post_pct),
      };
    }
    return {
      kind: 'no_usage_prior',
      priorSource: current.prior_source,
      priorCapUsd: current.prior_cap_usd,
      relSdPct,
      pPostPct: round1(current.p_post_pct),
    };
  }

  if (current.p_post_pct <= 0) {
    return {
      kind: 'early_prior',
      priorSource: current.prior_source,
      priorCapUsd: current.prior_cap_usd,
      relSdPct,
      pPostPct: round1(current.p_post_pct),
    };
  }

  const observedCapUsd = (current.u_post_usd / current.p_post_pct) * 100;
  const relDiff =
    current.cap_usd > 0 ? Math.abs(observedCapUsd - current.cap_usd) / current.cap_usd : 0;

  return {
    kind: 'learned',
    uPostUsd: current.u_post_usd,
    pPostPct: round1(current.p_post_pct),
    observedCapUsd,
    capUsd: current.cap_usd,
    relSdPct,
    differsFromObserved: relDiff > FORMULA_BLEND_DIFF_THRESHOLD,
    priorSource: current.prior_source,
  };
}

// ---------------------------------------------------------------------------
// Inline SVG Chart Geometry (D11 / midweek.html + weekly-relearn.html)
// ---------------------------------------------------------------------------

export interface ChartYTick {
  value: number;
  y: number;
  label: string;
}

export interface ChartXTick {
  x: number;
  kind: 'start' | 'day' | 'hour';
  index: number;
}

export interface ChartAlertSpan {
  x: number;
  width: number;
  centerX: number;
}

export interface CalibrationChartModel {
  width: number;
  height: number;
  pad: { left: number; right: number; top: number; bottom: number };
  startMs: number;
  endMs: number;
  nowX: number;
  yMin: number;
  yMax: number;
  yTicks: ChartYTick[];
  xTicks: ChartXTick[];
  priorLine: {
    y: number;
    capUsd: number;
    source: CalibrationPriorSource;
    labelAbove: boolean;
  };
  preTrustShade: {
    x: number;
    width: number;
    centerX: number;
    showLabel: boolean;
    reason: 'not_joined' | 'pre_trust';
  } | null;
  trustMarker: {
    x: number;
    labelAlign: 'start' | 'end';
  } | null;
  alertSpans: ChartAlertSpan[];
  bandPath: string | null;
  linePath: string | null;
  latestPoint: {
    x: number;
    y: number;
    capUsd: number;
    alert: boolean;
  } | null;
  hasPoints: boolean;
}

const CHART_WIDTH = 700;
const CHART_HEIGHT = 224;
const CHART_PAD = { left: 58, right: 16, top: 28, bottom: 28 };

function pickNiceStep(range: number): number {
  if (!Number.isFinite(range) || range <= 0) return 100;
  const rawStep = range / 4;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  if (norm <= 1) return mag;
  if (norm <= 2) return 2 * mag;
  if (norm <= 2.5) return 2.5 * mag;
  if (norm <= 5) return 5 * mag;
  return 10 * mag;
}

function roundCoord(n: number): number {
  return Math.round(n * 10) / 10;
}

export function buildCalibrationChartModel(
  detail: CalibrationWindowDetail,
  nowMs: number,
): CalibrationChartModel {
  const { current, gaps, alert, window_type } = detail;
  const durationMs = WINDOW_DURATION_MS[window_type];

  const sortedPoints: CalibrationPoint[] = [...detail.points].sort(
    (a, b) => Date.parse(a.point_at) - Date.parse(b.point_at),
  );

  // Determine cycle start/end timestamps
  let startMs = current.cycle_start_at ? Date.parse(current.cycle_start_at) : Number.NaN;
  let endMs = current.cycle_end_at ? Date.parse(current.cycle_end_at) : Number.NaN;

  if (!Number.isFinite(startMs) && Number.isFinite(endMs)) {
    startMs = endMs - durationMs;
  }
  if (!Number.isFinite(startMs)) {
    const firstPtMs = sortedPoints.length > 0 ? Date.parse(sortedPoints[0]!.point_at) : Number.NaN;
    startMs = Number.isFinite(firstPtMs)
      ? Math.min(firstPtMs, nowMs - durationMs * 0.25)
      : nowMs - durationMs * 0.5;
  }
  if (!Number.isFinite(endMs) || endMs <= startMs) {
    endMs = startMs + durationMs;
  }

  const spanMs = Math.max(1, endMs - startMs);
  const plotW = CHART_WIDTH - CHART_PAD.left - CHART_PAD.right;
  const plotH = CHART_HEIGHT - CHART_PAD.top - CHART_PAD.bottom;

  const toX = (ms: number) => {
    const t = Math.max(0, Math.min(1, (ms - startMs) / spanMs));
    return roundCoord(CHART_PAD.left + t * plotW);
  };

  // Compute Y domain from current cap, prior cap, prev cycle cap, and the actually drawn band bounds
  const ySamples: number[] = [current.cap_usd, current.prior_cap_usd];
  if (alert.prev_cap_usd !== null) ySamples.push(alert.prev_cap_usd);

  const trustStartMsRaw =
    gaps.not_joined_count === 0 && current.trust_start_at
      ? Date.parse(current.trust_start_at)
      : Number.NaN;

  let hasPostTrustBandPoint = false;
  for (const pt of sortedPoints) {
    const ptMs = Date.parse(pt.point_at);
    const isPostTrust = Number.isFinite(trustStartMsRaw) && ptMs >= trustStartMsRaw;
    ySamples.push(pt.cap_usd);
    if (isPostTrust) {
      hasPostTrustBandPoint = true;
      const sd = Math.max(0, pt.rel_sd);
      ySamples.push(pt.cap_usd * (1 + sd), pt.cap_usd * Math.max(0, 1 - sd));
    }
  }
  if (!hasPostTrustBandPoint && Number.isFinite(trustStartMsRaw)) {
    const curSd = Math.max(0, current.rel_sd);
    ySamples.push(current.cap_usd * (1 + curSd), current.cap_usd * Math.max(0, 1 - curSd));
  }

  const rawMin = Math.min(...ySamples);
  const rawMax = Math.max(...ySamples);
  const coreSpan = Math.max(rawMax - rawMin, Math.max(20, current.cap_usd * 0.22));
  const step = pickNiceStep(coreSpan * 1.15);

  const yMin = Math.max(0, Math.floor((rawMin - coreSpan * 0.1) / step) * step);
  let yMax = Math.ceil((rawMax + coreSpan * 0.12) / step) * step;
  if (yMax <= yMin) yMax = yMin + step * 4;

  const toY = (val: number) => {
    const clamped = Math.max(yMin, Math.min(yMax, val));
    const ratio = (clamped - yMin) / Math.max(1e-6, yMax - yMin);
    return roundCoord(CHART_PAD.top + (1 - ratio) * plotH);
  };

  const yTicks: ChartYTick[] = [];
  for (let v = yMin; v <= yMax + step * 0.01; v += step) {
    const cleanVal = Math.round(v * 100) / 100;
    yTicks.push({
      value: cleanVal,
      y: toY(cleanVal),
      label: formatCompactUsd(cleanVal),
    });
  }

  // X ticks: 0..7 days for 7d, 0..5 hours for 5h
  const tickCount = window_type === '7d' ? 7 : 5;
  const xTicks: ChartXTick[] = [];
  for (let i = 0; i <= tickCount; i++) {
    xTicks.push({
      x: roundCoord(CHART_PAD.left + (i / tickCount) * plotW),
      kind: i === 0 ? 'start' : window_type === '7d' ? 'day' : 'hour',
      index: i,
    });
  }

  const nowX = toX(nowMs);
  const priorY = toY(current.prior_cap_usd);
  // Put prior label below the dashed line if it's very near the top edge
  const priorLabelAbove = priorY - CHART_PAD.top >= 18;

  // Pre-trust / not-joined shaded region & trust marker
  let trustMarker: CalibrationChartModel['trustMarker'] = null;
  let preTrustShade: CalibrationChartModel['preTrustShade'] = null;

  const trustStartMs =
    gaps.not_joined_count === 0 && current.trust_start_at
      ? Date.parse(current.trust_start_at)
      : Number.NaN;

  if (gaps.not_joined_count > 0) {
    const shadeRightX = Math.max(CHART_PAD.left + plotW * 0.35, nowX);
    const width = roundCoord(Math.max(0, shadeRightX - CHART_PAD.left));
    preTrustShade = {
      x: CHART_PAD.left,
      width,
      centerX: roundCoord(CHART_PAD.left + width / 2),
      showLabel: width >= 120,
      reason: 'not_joined',
    };
  } else if (Number.isFinite(trustStartMs)) {
    const tx = toX(trustStartMs);
    trustMarker = {
      x: tx,
      labelAlign: tx > CHART_WIDTH - CHART_PAD.right - 96 ? 'end' : 'start',
    };
    const shadeW = roundCoord(Math.max(0, tx - CHART_PAD.left));
    if (shadeW > 6) {
      preTrustShade = {
        x: CHART_PAD.left,
        width: shadeW,
        centerX: roundCoord(CHART_PAD.left + shadeW / 2),
        showLabel: shadeW >= 110,
        reason: 'pre_trust',
      };
    }
  }

  // Build estimate curve + ±rel_sd error band (post-trust only so pre-trust doesn't draw a full-height curtain) + alert spans
  const plotted = sortedPoints.map((pt) => {
    const ms = Date.parse(pt.point_at);
    const sd = Math.max(0, pt.rel_sd);
    const isPostTrust = Number.isFinite(trustStartMs) && ms >= trustStartMs;
    return {
      ms,
      x: toX(ms),
      y: toY(pt.cap_usd),
      yHi: toY(pt.cap_usd * (1 + sd)),
      yLo: toY(pt.cap_usd * Math.max(0, 1 - sd)),
      capUsd: pt.cap_usd,
      alert: pt.alert,
      isPostTrust,
    };
  });

  let linePath: string | null = null;
  let bandPath: string | null = null;
  let latestPoint: CalibrationChartModel['latestPoint'] = null;

  const bandPoints = plotted.filter((p) => p.isPostTrust);

  if (plotted.length >= 2) {
    linePath = `M${plotted.map((p) => `${p.x},${p.y}`).join(' L')}`;
    if (bandPoints.length >= 2) {
      const upper = bandPoints.map((p) => `${p.x},${p.yHi}`).join(' L');
      const lowerParts: string[] = [];
      for (let i = bandPoints.length - 1; i >= 0; i--) {
        const p = bandPoints[i]!;
        lowerParts.push(`${p.x},${p.yLo}`);
      }
      const lower = lowerParts.join(' L');
      bandPath = `M${upper} L${lower} Z`;
    } else if (bandPoints.length === 1) {
      const only = bandPoints[0]!;
      const x0 = Math.max(CHART_PAD.left, only.x - 12);
      bandPath = `M${x0},${only.yHi} L${only.x},${only.yHi} L${only.x},${only.yLo} L${x0},${only.yLo} Z`;
    }
    const last = plotted[plotted.length - 1]!;
    latestPoint = {
      x: last.x,
      y: last.y,
      capUsd: last.capUsd,
      alert: alert.active || last.alert,
    };
  } else if (plotted.length === 1) {
    const only = plotted[0]!;
    const x0 = Math.max(CHART_PAD.left, only.x - 16);
    linePath = `M${x0},${only.y} L${only.x},${only.y}`;
    if (only.isPostTrust) {
      bandPath = `M${x0},${only.yHi} L${only.x},${only.yHi} L${only.x},${only.yLo} L${x0},${only.yLo} Z`;
    }
    latestPoint = {
      x: only.x,
      y: only.y,
      capUsd: only.capUsd,
      alert: alert.active || only.alert,
    };
  }

  // Group contiguous alert points into spans
  const alertSpans: ChartAlertSpan[] = [];
  let runStartX: number | null = null;
  let runEndX: number | null = null;

  const flushRun = () => {
    if (runStartX === null || runEndX === null) return;
    const minW = 12;
    let x = runStartX;
    let width = runEndX - runStartX;
    if (width < minW) {
      x = Math.max(CHART_PAD.left, runStartX - (minW - width) / 2);
      width = Math.min(minW, CHART_WIDTH - CHART_PAD.right - x);
    }
    alertSpans.push({
      x: roundCoord(x),
      width: roundCoord(Math.max(4, width)),
      centerX: roundCoord(x + width / 2),
    });
    runStartX = null;
    runEndX = null;
  };

  for (const pt of plotted) {
    if (pt.alert) {
      if (runStartX === null) {
        runStartX = pt.x;
      }
      runEndX = pt.x;
    } else {
      flushRun();
    }
  }
  flushRun();

  return {
    width: CHART_WIDTH,
    height: CHART_HEIGHT,
    pad: CHART_PAD,
    startMs,
    endMs,
    nowX,
    yMin,
    yMax,
    yTicks,
    xTicks,
    priorLine: {
      y: priorY,
      capUsd: current.prior_cap_usd,
      source: current.prior_source,
      labelAbove: priorLabelAbove,
    },
    preTrustShade,
    trustMarker,
    alertSpans,
    bandPath,
    linePath,
    latestPoint,
    hasPoints: plotted.length > 0,
  };
}

// ---------------------------------------------------------------------------
// History Cycle Formatting
// ---------------------------------------------------------------------------

export function formatCyclePeriod(
  cycleStartAt: string,
  cycleEndAt: string | null,
  windowType: WindowType,
  timeZone?: string | null,
): string {
  const start = extractTimeZoneDateParts(cycleStartAt, timeZone);
  if (!start) return cycleStartAt;
  const end = cycleEndAt ? extractTimeZoneDateParts(cycleEndAt, timeZone) : null;

  if (windowType === '7d') {
    const startLabel = `${start.month}/${start.day}`;
    if (!end) return startLabel;
    return `${startLabel} – ${end.month}/${end.day}`;
  }

  const startDate = `${start.month}/${start.day}`;
  const startTime = `${start.hour}:${start.minute}`;
  if (!end) return `${startDate} ${startTime}`;
  const endDate = `${end.month}/${end.day}`;
  const endTime = `${end.hour}:${end.minute}`;
  if (startDate === endDate) {
    return `${startDate} ${startTime}–${endTime}`;
  }
  return `${startDate} ${startTime} – ${endDate} ${endTime}`;
}

export interface DeviationBadgeDisplay {
  text: string;
  direction: 'up' | 'down' | 'flat';
  isLarge: boolean;
}

export function formatDeviationPct(
  deviationPct: number | null | undefined,
): DeviationBadgeDisplay | null {
  if (deviationPct === null || deviationPct === undefined || !Number.isFinite(deviationPct)) {
    return null;
  }
  const rounded = Math.round(deviationPct * 10) / 10;
  if (Math.abs(rounded) < 0.05) {
    return { text: '0%', direction: 'flat', isLarge: false };
  }
  const absStr = Number.isInteger(Math.abs(rounded))
    ? String(Math.abs(rounded))
    : Math.abs(rounded).toFixed(1);
  const sign = rounded > 0 ? '+' : '−';
  return {
    text: `${sign}${absStr}%`,
    direction: rounded > 0 ? 'up' : 'down',
    isLarge: Math.abs(rounded) > ALERT_DEVIATION_THRESHOLD_PCT,
  };
}
