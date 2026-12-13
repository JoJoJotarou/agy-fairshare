import { useI18n } from '@/i18n';
import { buildCalibrationChartModel, formatCompactUsd } from '@/lib/calibrationView';
import type { Calibration7dDetail } from '@/types';

export interface CalibrationChartProps {
  detail: Calibration7dDetail;
  nowMs: number;
}

export function CalibrationChart({ detail, nowMs }: CalibrationChartProps) {
  const { t } = useI18n();
  const model = buildCalibrationChartModel(detail, nowMs);
  const { width: W, height: H, pad } = model;

  const accentVar = detail.pool_id === 'gemini' ? 'var(--pool-gemini)' : 'var(--pool-3p)';
  const poolLabel = detail.pool_id === 'gemini' ? 'Gemini' : '3P';

  const priorLabel =
    model.priorLine.source === 'prev_cycle'
      ? t('settings.caps.chartPriorPrev', { cap: formatCompactUsd(model.priorLine.capUsd) })
      : t('settings.caps.chartPriorPreset', { cap: formatCompactUsd(model.priorLine.capUsd) });

  const priorLegendLabel =
    model.priorLine.source === 'prev_cycle'
      ? t('settings.caps.chartLegendPriorPrev')
      : t('settings.caps.chartLegendPriorPreset');

  const ariaLabel = t('settings.caps.chartAria', {
    pool: poolLabel,
    cap: formatCompactUsd(detail.cap_usd),
    prior: priorLabel,
  });

  const hasAlertPoints = model.points.some((pt) => pt.alert);

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-xl border border-border/70 bg-background/75 px-2.5 pt-2.5 pb-1.5 dark:bg-background/45">
        <svg
          role="img"
          aria-label={ariaLabel}
          viewBox={`0 0 ${W} ${H}`}
          className="block h-48 w-full select-none"
        >
          {/* Horizontal gridlines */}
          {model.yTicks.map((tick) => (
            <g key={tick.value}>
              <line
                x1={pad.left}
                x2={W - pad.right}
                y1={tick.y}
                y2={tick.y}
                stroke="var(--border)"
                strokeWidth="1"
              />
              <text
                x={pad.left - 8}
                y={tick.y + 4}
                textAnchor="end"
                fontSize="11"
                fill="var(--muted-foreground)"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {tick.label}
              </text>
            </g>
          ))}

          {/* X-axis ticks */}
          {model.xTicks.map((tick, idx) => {
            const label =
              tick.kind === 'start'
                ? t('settings.caps.chartTickStart')
                : t('settings.caps.chartTickDay', { n: tick.index });
            const anchor = idx === 0 ? 'start' : idx === model.xTicks.length - 1 ? 'end' : 'middle';
            return (
              <text
                key={`${tick.kind}-${tick.index}`}
                x={tick.x}
                y={H - 6}
                textAnchor={anchor}
                fontSize="11"
                fill="var(--muted-foreground)"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {label}
              </text>
            );
          })}

          {/* Reference prior dashed line */}
          <line
            x1={pad.left}
            x2={W - pad.right}
            y1={model.priorLine.y}
            y2={model.priorLine.y}
            stroke="var(--muted-foreground)"
            strokeWidth="1.25"
            strokeDasharray="4 4"
            opacity="0.7"
          />
          <text
            x={W - pad.right - 2}
            y={Math.max(pad.top + 11, model.priorLine.y - 5)}
            textAnchor="end"
            fontSize="10.5"
            fill="var(--muted-foreground)"
          >
            {priorLabel}
          </text>

          {/* Active cap horizontal line when no points yet */}
          {model.points.length === 0 ? (
            <g>
              <line
                x1={pad.left}
                x2={W - pad.right}
                y1={model.activeLine.y}
                y2={model.activeLine.y}
                stroke={accentVar}
                strokeWidth="2"
                opacity="0.85"
              />
              <text
                x={(pad.left + W - pad.right) / 2}
                y={H / 2 + 4}
                textAnchor="middle"
                fontSize="11.5"
                fill="var(--muted-foreground)"
              >
                {t('settings.caps.chartEmptyHint')}
              </text>
            </g>
          ) : (
            <g>
              <path
                d={model.linePath}
                fill="none"
                stroke={accentVar}
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {model.points.map((pt) => (
                <circle
                  key={pt.point.point_at}
                  cx={pt.x}
                  cy={pt.y}
                  r={pt.alert ? 4.5 : 3.5}
                  fill={pt.alert ? 'var(--warning)' : accentVar}
                  stroke="var(--card)"
                  strokeWidth="1.5"
                />
              ))}
            </g>
          )}
        </svg>
      </div>

      {/* Compact legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span
            className="inline-block h-0.5 w-3.5 rounded-full"
            style={{ backgroundColor: accentVar }}
            aria-hidden="true"
          />
          <span>{t('settings.caps.chartLegendCap')}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            className="inline-block w-3.5 border-t border-dashed border-muted-foreground"
            aria-hidden="true"
          />
          <span>{priorLegendLabel}</span>
        </span>
        {hasAlertPoints && (
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2 rounded-full bg-warning" aria-hidden="true" />
            <span>{t('settings.caps.chartLegendAlert')}</span>
          </span>
        )}
      </div>
    </div>
  );
}
