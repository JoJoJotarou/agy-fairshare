import { CAL_MILESTONES_PCT } from '@agy-fairshare/shared/constants';
import { AlertTriangle, Check, ChevronDown, ChevronUp, Radio } from 'lucide-react';
import { useState } from 'react';
import { CalibrationChart } from '@/components/settings/CalibrationChart';
import { Button } from '@/components/ui/button';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import {
  formatCompactPct,
  formatCompactUsd,
  formatCyclePeriod,
  formatDeviationPct,
} from '@/lib/calibrationView';
import { cn } from '@/lib/utils';
import type { Calibration7dDetail, CalibrationQuietStatus } from '@/types';

const INITIAL_HISTORY_ROWS = 5;

export interface CalibrationWindowPanelProps {
  detail: Calibration7dDetail;
  nowMs: number;
  busy?: boolean;
  onApplyMeasured: () => void;
}

function quietStatusText(
  status: CalibrationQuietStatus,
  notJoinedCount: number,
  t: ReturnType<typeof useI18n>['t'],
): string {
  switch (status) {
    case 'ready':
      return t('settings.caps.quietReady');
    case 'not_joined':
      return t('settings.caps.quietNotJoined', { count: notJoinedCount });
    case 'idle_window':
      return t('settings.caps.quietIdle');
    case 'below_threshold':
      return t('settings.caps.quietBelow');
    case 'active_usage':
      return t('settings.caps.quietActive');
    case 'waiting_samples':
      return t('settings.caps.quietWaitingSamples');
    case 'waiting_rebound':
      return t('settings.caps.quietWaitingRebound');
    case 'waiting_flush':
      return t('settings.caps.quietWaitingFlush');
  }
}

export function CalibrationWindowPanel({
  detail,
  nowMs,
  busy = false,
  onApplyMeasured,
}: CalibrationWindowPanelProps) {
  const { t } = useI18n();
  const prefs = useOptionalUserPreferences();
  const timeZone = prefs?.effectiveTimezone ?? null;
  const [showAllHistory, setShowAllHistory] = useState(false);

  const poolLabel = detail.pool_id === 'gemini' ? 'Gemini' : '3P';
  const visibleCycles = showAllHistory
    ? detail.cycles
    : detail.cycles.slice(0, INITIAL_HISTORY_ROWS);

  const formulaText = (() => {
    if (detail.not_joined_count > 0) {
      return t('settings.caps.formulaNotJoined', { count: detail.not_joined_count });
    }
    if (detail.last_sample) {
      const key = detail.last_sample.is_diff_mode
        ? 'settings.caps.formulaSampleDiff'
        : 'settings.caps.formulaSampleFull';
      return t(key, {
        u: formatCompactUsd(detail.last_sample.u_usd),
        p: formatCompactPct(detail.last_sample.p_used_pct),
        implied: formatCompactUsd(detail.last_sample.implied_cap_usd),
        milestone: detail.last_sample.milestone_pct,
      });
    }
    if (detail.p_now_pct === null) {
      return t('settings.caps.formulaIdle');
    }
    if (!detail.is_full_cycle) {
      return t('settings.caps.formulaWaitingMidweek', {
        cap: formatCompactUsd(detail.cap_usd),
      });
    }
    return t('settings.caps.formulaWaitingFull', {
      u: formatCompactUsd(detail.u_total_usd),
      p: formatCompactPct(detail.p_now_pct),
    });
  })();

  const dropPctAbs =
    detail.drop_alert.active && detail.drop_alert.deviation_pct !== null
      ? Math.round(Math.abs(detail.drop_alert.deviation_pct))
      : null;

  return (
    <div className="flex flex-col gap-4">
      {/* >15% Downward Drop Confirmation Alert */}
      {detail.drop_alert.active &&
        detail.drop_alert.measured_cap_usd !== null &&
        dropPctAbs !== null && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              <span className="leading-relaxed text-foreground">
                {t('settings.caps.dropAlertTitle', {
                  measured: formatCompactUsd(detail.drop_alert.measured_cap_usd),
                  pct: dropPctAbs,
                })}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={onApplyMeasured}
              className="shrink-0"
            >
              {t('settings.caps.dropAlertApplyBtn', {
                cap: formatCompactUsd(detail.drop_alert.measured_cap_usd),
              })}
            </Button>
          </div>
        )}

      {/* Multi-device Official Waterline Spread Warning */}
      {detail.device_spread_warning && detail.device_spread_pp !== null && (
        <div className="flex items-start gap-2 rounded-xl border border-border/80 bg-secondary/60 px-3 py-2 text-xs text-muted-foreground">
          <Radio className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span className="leading-relaxed">
            {t('settings.caps.spreadWarning', {
              count: detail.device_readings_count,
              spread: detail.device_spread_pp.toFixed(1),
            })}
          </span>
        </div>
      )}

      {/* 7D Milestone Curve */}
      <CalibrationChart detail={detail} nowMs={nowMs} />

      {/* Plain-Language Formula + Quiet Status */}
      <div className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-background/60 p-3 dark:bg-background/35">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-medium text-foreground">{formulaText}</span>
          <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
            {quietStatusText(detail.quiet_status, detail.not_joined_count, t)}
          </span>
        </div>

        {/* 15% Milestone Stepper */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{t('settings.caps.milestoneProgress')}</span>
            <span>
              {detail.next_milestone_pct !== null
                ? t('settings.caps.nextMilestone', { pct: detail.next_milestone_pct })
                : t('settings.caps.allMilestonesDone')}
            </span>
          </div>
          <div className="grid grid-cols-6 gap-1.5">
            {CAL_MILESTONES_PCT.map((pct, idx) => {
              const stepNum = idx + 1;
              const done = detail.last_calibrated_step >= stepNum;
              const isNext = detail.last_calibrated_step + 1 === stepNum;
              return (
                <div
                  key={pct}
                  className={cn(
                    'tnum flex items-center justify-center gap-1 rounded-md border px-1.5 py-1 text-xs font-medium',
                    done
                      ? 'border-success/40 bg-success/12 text-success'
                      : isNext
                        ? 'border-primary/40 bg-primary/8 text-foreground'
                        : 'border-border/60 bg-card/50 text-muted-foreground',
                  )}
                >
                  {done && <Check className="size-3 shrink-0" aria-hidden="true" />}
                  <span>{pct}%</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Finalized 7D History Table */}
      <div className="flex flex-col gap-2">
        <h5 className="text-xs font-semibold text-foreground">{t('settings.caps.historyTitle')}</h5>
        {detail.cycles.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border/70 px-3 py-2.5 text-xs text-muted-foreground">
            {t('settings.caps.historyEmpty')}
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border/70">
            <table
              className="w-full border-collapse text-xs"
              aria-label={t('settings.caps.historyTableAria', { pool: poolLabel })}
            >
              <thead>
                <tr className="border-b border-border/70 bg-secondary/50 text-left text-xs text-muted-foreground">
                  <th className="px-3 py-2 font-medium">{t('settings.caps.historyColPeriod')}</th>
                  <th className="px-3 py-2 font-medium">{t('settings.caps.historyColCap')}</th>
                  <th className="px-3 py-2 font-medium">{t('settings.caps.historyColSample')}</th>
                  <th className="px-3 py-2 text-right font-medium">
                    {t('settings.caps.historyColDelta')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {visibleCycles.map((cycle) => (
                  <tr key={cycle.cycle_start_at} className="tnum">
                    <td className="px-3 py-2 text-muted-foreground">
                      {formatCyclePeriod(cycle.cycle_start_at, cycle.cycle_end_at, timeZone)}
                    </td>
                    <td className="px-3 py-2 font-semibold text-foreground">
                      {formatCompactUsd(cycle.cap_usd)}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {cycle.p_measured_pct > 0
                        ? `${formatCompactUsd(cycle.u_measured_usd)} / ${formatCompactPct(cycle.p_measured_pct)}`
                        : '—'}
                    </td>
                    <td className="px-3 py-2 text-right text-muted-foreground">
                      {formatDeviationPct(cycle.deviation_pct)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {detail.cycles.length > INITIAL_HISTORY_ROWS && (
              <div className="border-t border-border/60 p-1">
                <Button
                  type="button"
                  variant="list-row"
                  size="filter-row"
                  onClick={() => setShowAllHistory((v) => !v)}
                  className="w-full justify-center gap-1"
                >
                  {showAllHistory ? (
                    <>
                      <ChevronUp className="size-3.5" aria-hidden="true" />
                      <span>{t('settings.caps.historyShowLess')}</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="size-3.5" aria-hidden="true" />
                      <span>
                        {t('settings.caps.historyShowMore', { count: detail.cycles.length })}
                      </span>
                    </>
                  )}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
