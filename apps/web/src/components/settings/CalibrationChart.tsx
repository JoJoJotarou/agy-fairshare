import { useId } from 'react';
import { useI18n } from '@/i18n';
import {
  buildCalibrationChartModel,
  formatCapUncertainty,
  formatCompactUsd,
} from '@/lib/calibrationView';
import type { CalibrationWindowDetail } from '@/types';

export interface CalibrationChartProps {
  detail: CalibrationWindowDetail;
  nowMs: number;
}

export function CalibrationChart({ detail, nowMs }: CalibrationChartProps) {
  const { t } = useI18n();
  const rawId = useId();
  const patternId = `cal_hatch_${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const model = buildCalibrationChartModel(detail, nowMs);
  const { width: W, height: H, pad } = model;
  const plotH = H - pad.top - pad.bottom;

  const accentVar = detail.pool_id === 'gemini' ? 'var(--pool-gemini)' : 'var(--pool-3p)';
  const poolLabel = detail.pool_id === 'gemini' ? 'Gemini' : '3P';
  const winLabel = detail.window_type === '7d' ? '7D' : '5H';
  const uncertainty = formatCapUncertainty(detail.current.rel_sd);

  const priorLabel =
    model.priorLine.source === 'prev_cycle'
      ? t(
          detail.window_type === '7d'
            ? 'settings.caps.chartPriorPrev'
            : 'settings.caps.chartPriorPrev5h',
          { cap: formatCompactUsd(model.priorLine.capUsd) },
        )
      : t('settings.caps.chartPriorPreset', {
          cap: formatCompactUsd(model.priorLine.capUsd),
        });

  const priorLegendLabel =
    model.priorLine.source === 'prev_cycle'
      ? t(
          detail.window_type === '7d'
            ? 'settings.caps.chartLegendPriorPrev'
            : 'settings.caps.chartLegendPriorPrev5h',
        )
      : t('settings.caps.chartLegendPriorPreset');

  const statusText =
    detail.gaps.not_joined_count > 0
      ? t('settings.caps.chartStatusNotJoined', { count: detail.gaps.not_joined_count })
      : detail.alert.active
        ? t('settings.caps.chartStatusAlert')
        : detail.current.trust_start_at === null
          ? t('settings.caps.chartStatusWaiting')
          : t('settings.caps.chartStatusLearning');

  const ariaLabel = t('settings.caps.chartAria', {
    pool: poolLabel,
    win: winLabel,
    cap: formatCompactUsd(detail.current.cap_usd),
    sd: uncertainty ? uncertainty.text : '',
    prior: priorLabel,
    status: statusText,
  });

  const hasAlertSpans = model.alertSpans.length > 0;

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-xl border border-border/70 bg-background/75 px-2.5 pt-2.5 pb-1.5 dark:bg-background/45">
        <svg
          role="img"
          aria-label={ariaLabel}
          viewBox={`0 0 ${W} ${H}`}
          className="block h-56 w-full select-none"
        >
          <defs>
            <pattern
              id={patternId}
              width="8"
              height="8"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line x1="0" y1="0" x2="0" y2="8" stroke="var(--border)" strokeWidth="3.5" />
            </pattern>
          </defs>

          {/* Horizontal Y gridlines & labels */}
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
                : tick.kind === 'day'
                  ? t('settings.caps.chartTickDay', { n: tick.index })
                  : t('settings.caps.chartTickHour', { n: tick.index });
            const anchor = idx === 0 ? 'start' : idx === model.xTicks.length - 1 ? 'end' : 'middle';
            return (
              <text
                key={`${tick.kind}-${tick.index}`}
                x={tick.x}
                y={H - 8}
                textAnchor={anchor}
                fontSize="11"
                fill="var(--muted-foreground)"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {label}
              </text>
            );
          })}

          {/* Shaded pre-trust / not-joined region */}
          {model.preTrustShade && model.preTrustShade.width > 0 && (
            <g>
              <rect
                x={model.preTrustShade.x}
                y={pad.top}
                width={model.preTrustShade.width}
                height={plotH}
                fill={`url(#${patternId})`}
                opacity="0.75"
              />
              <rect
                x={model.preTrustShade.x}
                y={pad.top}
                width={model.preTrustShade.width}
                height={plotH}
                fill="var(--secondary)"
                opacity="0.32"
              />
              {model.preTrustShade.showLabel && (
                <text
                  x={model.preTrustShade.centerX}
                  y={model.priorLine.y - pad.top >= 36 ? pad.top + 18 : H - pad.bottom - 14}
                  textAnchor="middle"
                  fontSize="11"
                  fill="var(--muted-foreground)"
                  paintOrder="stroke"
                  stroke="var(--background)"
                  strokeWidth="4"
                  strokeLinejoin="round"
                >
                  {model.preTrustShade.reason === 'not_joined'
                    ? t('settings.caps.chartShadeNotJoined', {
                        count: detail.gaps.not_joined_count,
                      })
                    : t('settings.caps.chartShadePreTrust')}
                </text>
              )}
            </g>
          )}

          {/* Alert time spans */}
          {model.alertSpans.map((span, idx) => (
            <g key={`alert-${idx}`}>
              <rect
                x={span.x}
                y={pad.top}
                width={span.width}
                height={plotH}
                fill="var(--warning)"
                opacity="0.06"
              />
              <line
                x1={span.x + 2}
                x2={span.x + span.width - 2}
                y1={H - pad.bottom - 5}
                y2={H - pad.bottom - 5}
                stroke="var(--warning)"
                strokeWidth="4"
                strokeLinecap="round"
              />
            </g>
          ))}

          {/* Prior / previous-cycle dashed horizontal reference line */}
          <line
            x1={pad.left}
            x2={W - pad.right}
            y1={model.priorLine.y}
            y2={model.priorLine.y}
            stroke="var(--muted-foreground)"
            strokeDasharray="5 4"
            strokeWidth="1.5"
            opacity="0.85"
          />
          <text
            x={W - pad.right - 4}
            y={model.priorLine.labelAbove ? model.priorLine.y - 6 : model.priorLine.y + 14}
            textAnchor="end"
            fontSize="11"
            fill="var(--muted-foreground)"
            style={{ fontVariantNumeric: 'tabular-nums' }}
          >
            {priorLabel}
          </text>

          {/* ±rel_sd uncertainty band */}
          {model.bandPath && <path d={model.bandPath} fill={accentVar} opacity="0.16" />}

          {/* Estimate line */}
          {model.linePath && (
            <path
              d={model.linePath}
              fill="none"
              stroke={accentVar}
              strokeWidth="2.5"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {/* Vertical trust-start marker */}
          {model.trustMarker && (
            <g>
              <line
                x1={model.trustMarker.x}
                x2={model.trustMarker.x}
                y1={pad.top - 4}
                y2={H - pad.bottom}
                stroke="var(--success)"
                strokeWidth="2"
              />
              <circle cx={model.trustMarker.x} cy={pad.top - 4} r="3.5" fill="var(--success)" />
              <text
                x={
                  model.trustMarker.labelAlign === 'start'
                    ? model.trustMarker.x + 7
                    : model.trustMarker.x - 7
                }
                y={pad.top - 1}
                textAnchor={model.trustMarker.labelAlign}
                fontSize="11"
                fontWeight="600"
                fill="var(--success)"
              >
                {t('settings.caps.chartTrustStart')}
              </text>
            </g>
          )}

          {/* Latest estimate dot */}
          {model.latestPoint && (
            <circle
              cx={model.latestPoint.x}
              cy={model.latestPoint.y}
              r="4.5"
              fill={model.latestPoint.alert ? 'var(--warning)' : accentVar}
              stroke="var(--background)"
              strokeWidth="2"
            />
          )}

          {/* Empty state subtle prompt inside chart when there are no points yet */}
          {!model.hasPoints && (
            <g>
              <circle
                cx={model.nowX}
                cy={model.priorLine.y}
                r="4"
                fill={accentVar}
                stroke="var(--background)"
                strokeWidth="2"
              />
              <text
                x={pad.left + (W - pad.left - pad.right) / 2}
                y={H - pad.bottom - 14}
                textAnchor="middle"
                fontSize="11"
                fill="var(--muted-foreground)"
              >
                {t('settings.caps.chartEmptyHint')}
              </text>
            </g>
          )}
        </svg>
      </div>

      {/* Legend (never rely on color alone) */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-0.5 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span
            className="inline-flex h-2.5 w-4 items-center justify-center rounded-xs"
            style={{ background: `color-mix(in srgb, ${accentVar} 20%, transparent)` }}
            aria-hidden="true"
          >
            <span className="h-0.5 w-full rounded-full" style={{ background: accentVar }} />
          </span>
          <span>{t('settings.caps.chartLegendEstimate')}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            className="inline-block w-4 border-t-2 border-dashed border-muted-foreground/80"
            aria-hidden="true"
          />
          <span>{priorLegendLabel}</span>
        </span>
        {model.trustMarker && (
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-3 w-0.5 rounded-full bg-success" aria-hidden="true" />
            <span>{t('settings.caps.chartLegendTrust')}</span>
          </span>
        )}
        {hasAlertSpans && (
          <span className="inline-flex items-center gap-1.5 text-warning">
            <span className="inline-block h-2 w-3.5 rounded-xs bg-warning/70" aria-hidden="true" />
            <span>{t('settings.caps.chartLegendAlert')}</span>
          </span>
        )}
      </div>
    </div>
  );
}
