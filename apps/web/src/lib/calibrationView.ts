import { extractTimeZoneDateParts } from '@/lib/timezone';
import type { Calibration7dDetail, CalibrationPoint, CalibrationPriorSource } from '@/types';

const CYCLE_7D_DURATION_MS = 7 * 86_400_000;

export function formatCompactUsd(amount: number): string {
  if (!Number.isFinite(amount)) return '$0';
  const rounded = Math.round(amount);
  if (Math.abs(amount) >= 100 || Math.abs(amount - rounded) < 0.005) {
    return `$${rounded}`;
  }
  return `$${amount.toFixed(1)}`;
}

export function formatCompactPct(pct: number): string {
  if (!Number.isFinite(pct)) return '0%';
  const clamped = Math.max(0, Math.min(100, pct));
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function formatDeviationPct(deviationPct?: number | null): string {
  if (typeof deviationPct !== 'number' || !Number.isFinite(deviationPct)) {
    return '—';
  }
  const rounded = Math.round(deviationPct * 10) / 10;
  if (Math.abs(rounded) < 0.05) return '0%';
  const sign = rounded > 0 ? '+' : '';
  return Number.isInteger(rounded) ? `${sign}${rounded}%` : `${sign}${rounded.toFixed(1)}%`;
}

export function formatCyclePeriod(
  startIso: string,
  endIso: string | null,
  timeZone?: string | null,
): string {
  const s = extractTimeZoneDateParts(startIso, timeZone);
  if (!s) return startIso.slice(0, 10);
  const startLabel = `${s.month}/${s.day}`;
  if (!endIso) return startLabel;
  const e = extractTimeZoneDateParts(endIso, timeZone);
  if (!e) return startLabel;
  return `${startLabel} – ${e.month}/${e.day}`;
}

export function formatRatioFraction(ratio: number): string {
  if (Math.abs(ratio - 0.25) < 0.001) return '1/4';
  if (Math.abs(ratio - 0.5) < 0.001) return '1/2';
  return `${Math.round(ratio * 100)}%`;
}

export interface ChartYTick {
  value: number;
  y: number;
  label: string;
}

export interface ChartXTick {
  x: number;
  kind: 'start' | 'day';
  index: number;
}

export interface ChartPlotPoint {
  x: number;
  y: number;
  capUsd: number;
  alert: boolean;
  point: CalibrationPoint;
}

export interface CalibrationChartModel {
  width: number;
  height: number;
  pad: { top: number; right: number; bottom: number; left: number };
  yMin: number;
  yMax: number;
  yTicks: ChartYTick[];
  xTicks: ChartXTick[];
  priorLine: { y: number; capUsd: number; source: CalibrationPriorSource };
  activeLine: { y: number; capUsd: number };
  points: ChartPlotPoint[];
  linePath: string;
}

function niceStep(range: number, targetTicks: number): number {
  if (!Number.isFinite(range) || range <= 0) return 100;
  const rough = range / Math.max(1, targetTicks);
  const pow = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / pow;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return nice * pow;
}

export function buildCalibrationChartModel(
  detail: Calibration7dDetail,
  nowMs: number,
): CalibrationChartModel {
  const width = 620;
  const height = 200;
  const pad = { top: 18, right: 16, bottom: 26, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const startMs = detail.cycle_start_at
    ? Date.parse(detail.cycle_start_at)
    : nowMs - CYCLE_7D_DURATION_MS;
  const endMs = detail.cycle_end_at
    ? Date.parse(detail.cycle_end_at)
    : startMs + CYCLE_7D_DURATION_MS;
  const spanMs = Math.max(1, endMs - startMs);

  const values: number[] = [detail.cap_usd, detail.prior_cap_usd];
  if (detail.drop_alert.active && detail.drop_alert.measured_cap_usd !== null) {
    values.push(detail.drop_alert.measured_cap_usd);
  }
  for (const pt of detail.points) {
    values.push(pt.cap_usd);
  }

  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const spread = Math.max(rawMax - rawMin, rawMax * 0.25, 10);
  const step = niceStep(spread, 4);
  const yMin = Math.max(0, Math.floor((rawMin - spread * 0.2) / step) * step);
  const yMax = Math.max(yMin + step, Math.ceil((rawMax + spread * 0.2) / step) * step);

  const mapX = (tsMs: number) => {
    const ratio = Math.max(0, Math.min(1, (tsMs - startMs) / spanMs));
    return pad.left + ratio * plotW;
  };
  const mapY = (val: number) => {
    const ratio = (val - yMin) / Math.max(1e-6, yMax - yMin);
    return pad.top + (1 - Math.max(0, Math.min(1, ratio))) * plotH;
  };

  const yTicks: ChartYTick[] = [];
  for (let v = yMin; v <= yMax + step * 0.01; v += step) {
    yTicks.push({
      value: v,
      y: mapY(v),
      label: formatCompactUsd(v),
    });
  }

  const xTicks: ChartXTick[] = [
    { x: pad.left, kind: 'start', index: 0 },
    { x: pad.left + (plotW * 2) / 7, kind: 'day', index: 2 },
    { x: pad.left + (plotW * 4) / 7, kind: 'day', index: 4 },
    { x: pad.left + (plotW * 6) / 7, kind: 'day', index: 6 },
    { x: pad.left + plotW, kind: 'day', index: 7 },
  ];

  const sortedPts = [...detail.points].sort(
    (a, b) => Date.parse(a.point_at) - Date.parse(b.point_at),
  );
  const points: ChartPlotPoint[] = sortedPts.map((pt) => ({
    x: mapX(Date.parse(pt.point_at)),
    y: mapY(pt.cap_usd),
    capUsd: pt.cap_usd,
    alert: pt.alert,
    point: pt,
  }));

  const linePath =
    points.length > 0
      ? points
          .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
          .join(' ')
      : '';

  return {
    width,
    height,
    pad,
    yMin,
    yMax,
    yTicks,
    xTicks,
    priorLine: {
      y: mapY(detail.prior_cap_usd),
      capUsd: detail.prior_cap_usd,
      source: detail.prior_source,
    },
    activeLine: {
      y: mapY(detail.cap_usd),
      capUsd: detail.cap_usd,
    },
    points,
    linePath,
  };
}
