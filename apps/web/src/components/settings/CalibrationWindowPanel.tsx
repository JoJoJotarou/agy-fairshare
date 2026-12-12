import { AlertTriangle, ChevronDown, ChevronUp, Clock, RefreshCw, Users } from 'lucide-react';
import { useState } from 'react';
import { CalibrationChart } from '@/components/settings/CalibrationChart';
import { Button } from '@/components/ui/button';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import {
  deriveFormulaModel,
  deriveLedgerModel,
  formatCapUncertainty,
  formatCompactPct,
  formatCompactUsd,
  formatCyclePeriod,
  formatDeviationPct,
} from '@/lib/calibrationView';
import { cn } from '@/lib/utils';
import type { CalibrationWindowDetail } from '@/types';

const INITIAL_HISTORY_ROWS = 5;

export interface CalibrationWindowPanelProps {
  detail: CalibrationWindowDetail;
  nowMs: number;
  busy?: boolean;
  onRequestRelearn: () => void;
}

export function CalibrationWindowPanel({
  detail,
  nowMs,
  busy = false,
  onRequestRelearn,
}: CalibrationWindowPanelProps) {
  const { t } = useI18n();
  const prefs = useOptionalUserPreferences();
  const timeZone = prefs?.effectiveTimezone ?? null;
  const [showAllHistory, setShowAllHistory] = useState(false);

  const ledger = deriveLedgerModel(detail);
  const formula = deriveFormulaModel(detail);
  const poolLabel = detail.pool_id === 'gemini' ? 'Gemini' : '3P';
  const winLabel = detail.window_type === '7d' ? '7D' : '5H';
  const accentVar = detail.pool_id === 'gemini' ? 'var(--pool-gemini)' : 'var(--pool-3p)';

  // Alert banner copy (D6)
  const alertPct =
    detail.alert.deviation_pct !== null ? Math.round(Math.abs(detail.alert.deviation_pct)) : null;
  const alertIsLower = (detail.alert.deviation_pct ?? 0) < 0;
  const alertMessage =
    detail.alert.active && alertPct !== null
      ? t(
          detail.window_type === '7d'
            ? alertIsLower
              ? 'settings.caps.alertLower'
              : 'settings.caps.alertHigher'
            : alertIsLower
              ? 'settings.caps.alertLower5h'
              : 'settings.caps.alertHigher5h',
          { pct: alertPct },
        )
      : null;

  // Formula plain-language line (D11)
  const formulaText = (() => {
    if (formula.kind === 'waiting_prior') {
      return t(
        formula.priorSource === 'prev_cycle'
          ? 'settings.caps.formulaWaitingPrev'
          : 'settings.caps.formulaWaitingPreset',
        {
          cap: formatCompactUsd(formula.priorCapUsd),
          sd: formula.relSdPct,
        },
      );
    }
    if (formula.kind === 'early_prior') {
      return t(
        formula.priorSource === 'prev_cycle'
          ? 'settings.caps.formulaEarlyPrev'
          : 'settings.caps.formulaEarlyPreset',
        {
          pPost: formatCompactPct(formula.pPostPct),
          cap: formatCompactUsd(formula.priorCapUsd),
          sd: formula.relSdPct,
        },
      );
    }
    if (formula.kind === 'no_usage_prior') {
      return t(
        formula.priorSource === 'prev_cycle'
          ? 'settings.caps.formulaNoUsagePrev'
          : 'settings.caps.formulaNoUsagePreset',
        {
          cap: formatCompactUsd(formula.priorCapUsd),
          sd: formula.relSdPct,
        },
      );
    }
    if (formula.differsFromObserved) {
      return t(
        formula.priorSource === 'prev_cycle'
          ? 'settings.caps.formulaLearnedBlendedPrev'
          : 'settings.caps.formulaLearnedBlendedPreset',
        {
          uPost: formatCompactUsd(formula.uPostUsd),
          pPost: formatCompactPct(formula.pPostPct),
          obs: formatCompactUsd(formula.observedCapUsd),
          cap: formatCompactUsd(formula.capUsd),
          sd: formula.relSdPct,
        },
      );
    }
    return t('settings.caps.formulaLearned', {
      uPost: formatCompactUsd(formula.uPostUsd),
      pPost: formatCompactPct(formula.pPostPct),
      cap: formatCompactUsd(formula.capUsd),
      sd: formula.relSdPct,
    });
  })();

  const visibleCycles = showAllHistory
    ? detail.cycles
    : detail.cycles.slice(0, INITIAL_HISTORY_ROWS);

  return (
    <div className="flex flex-col gap-4">
      {/* Deviation Alert Banner (D6 / D8) */}
      {alertMessage && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/35 bg-warning/10 px-3.5 py-2.5 text-xs text-foreground dark:bg-warning/15"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <p className="leading-relaxed">{alertMessage}</p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={onRequestRelearn}
            className="shrink-0"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>{t('settings.caps.alertRelearnBtn')}</span>
          </Button>
        </div>
      )}

      {/* Inline SVG Estimate Curve */}
      <CalibrationChart detail={detail} nowMs={nowMs} />

      {/* Ledger Bars (midweek.html) */}
      <div className="flex flex-col gap-2.5">
        <div className="text-xs font-medium text-muted-foreground">
          {t('settings.caps.ledgerTitle')}
        </div>

        {ledger.status === 'not_joined' ? (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-secondary/60 px-3.5 py-3">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <Users className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-foreground">
                  {t('settings.caps.ledgerNotJoinedTitle', { count: ledger.notJoinedCount })}
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {t('settings.caps.ledgerNotJoinedDesc', { count: ledger.notJoinedCount })}
                </p>
              </div>
            </div>
            {ledger.officialUsedPct !== null && (
              <span className="tnum shrink-0 rounded-full bg-background/80 px-2.5 py-1 text-xs font-medium text-muted-foreground dark:bg-background/50">
                {t('settings.caps.ledgerNotJoinedOfficial', {
                  pct: formatCompactPct(ledger.officialUsedPct),
                })}
              </span>
            )}
          </div>
        ) : ledger.status === 'waiting_trust' ? (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-secondary/60 px-3.5 py-3">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <Clock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-foreground">
                  {t('settings.caps.ledgerWaitingTitle')}
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {t('settings.caps.ledgerWaitingDesc')}
                </p>
              </div>
            </div>
            {ledger.officialUsedPct !== null && (
              <span className="tnum shrink-0 rounded-full bg-background/80 px-2.5 py-1 text-xs font-medium text-muted-foreground dark:bg-background/50">
                {t('settings.caps.ledgerNotJoinedOfficial', {
                  pct: formatCompactPct(ledger.officialUsedPct),
                })}
              </span>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="tnum grid grid-cols-1 gap-2 sm:grid-cols-[minmax(116px,auto)_minmax(0,1fr)] sm:items-center sm:gap-x-3 sm:gap-y-2">
              {/* Row 1: Official Used */}
              <div className="flex items-baseline justify-between gap-2 text-xs sm:justify-start">
                <span className="font-medium text-foreground">
                  {t('settings.caps.ledgerOfficial')}
                </span>
                <span className="text-muted-foreground">
                  {formatCompactPct(ledger.official.totalPct)}
                </span>
              </div>
              <div className="relative flex h-6 w-full overflow-hidden rounded-md bg-secondary">
                {ledger.official.preWidthPct > 0 && (
                  <div
                    className="flex h-full items-center justify-center overflow-hidden px-1 text-xs font-medium whitespace-nowrap text-foreground"
                    style={{
                      width: `${ledger.official.preWidthPct}%`,
                      background: 'color-mix(in srgb, var(--chart-2) 26%, transparent)',
                    }}
                  >
                    {ledger.official.preWidthPct >= 24
                      ? t('settings.caps.ledgerPreSeg', {
                          pct: formatCompactPct(ledger.official.prePct),
                        })
                      : ledger.official.preWidthPct >= 11
                        ? formatCompactPct(ledger.official.prePct)
                        : null}
                  </div>
                )}
                {ledger.official.postWidthPct > 0 && (
                  <div
                    className="flex h-full items-center justify-center overflow-hidden px-1 text-xs font-medium whitespace-nowrap text-foreground"
                    style={{
                      width: `${ledger.official.postWidthPct}%`,
                      background: `color-mix(in srgb, ${accentVar} 30%, transparent)`,
                    }}
                  >
                    {ledger.official.postWidthPct >= 24
                      ? t('settings.caps.ledgerPostSeg', {
                          pct: formatCompactPct(ledger.official.postPct),
                        })
                      : ledger.official.postWidthPct >= 11
                        ? formatCompactPct(ledger.official.postPct)
                        : null}
                  </div>
                )}
              </div>

              {/* Row 2: Reported */}
              <div className="flex items-baseline justify-between gap-2 text-xs sm:justify-start">
                <span className="font-medium text-foreground">
                  {t('settings.caps.ledgerReported')}
                </span>
                <span className="text-muted-foreground">
                  {formatCompactPct(ledger.reported.totalPct)}
                </span>
              </div>
              <div className="relative flex h-6 w-full overflow-hidden rounded-md bg-secondary">
                {ledger.reported.preWidthPct > 0 && (
                  <div
                    className="flex h-full items-center justify-center overflow-hidden px-1 text-xs font-medium whitespace-nowrap text-foreground"
                    style={{
                      width: `${ledger.reported.preWidthPct}%`,
                      background: 'color-mix(in srgb, var(--chart-2) 26%, transparent)',
                    }}
                  >
                    {ledger.reported.preWidthPct >= 24
                      ? t('settings.caps.ledgerPreSeg', {
                          pct: formatCompactPct(ledger.reported.prePct),
                        })
                      : ledger.reported.preWidthPct >= 11
                        ? formatCompactPct(ledger.reported.prePct)
                        : null}
                  </div>
                )}
                {ledger.reported.postWidthPct > 0 && (
                  <div
                    className="flex h-full items-center justify-center overflow-hidden px-1 text-xs font-medium whitespace-nowrap text-foreground"
                    style={{
                      width: `${ledger.reported.postWidthPct}%`,
                      background: `color-mix(in srgb, ${accentVar} 30%, transparent)`,
                    }}
                  >
                    {ledger.reported.postWidthPct >= 24
                      ? t('settings.caps.ledgerPostSeg', {
                          pct: formatCompactPct(ledger.reported.postPct),
                        })
                      : ledger.reported.postWidthPct >= 11
                        ? formatCompactPct(ledger.reported.postPct)
                        : null}
                  </div>
                )}
              </div>

              {/* Row 3: Gap (aligned under Official Used deficits) */}
              <div className="flex items-baseline justify-between gap-2 text-xs sm:justify-start">
                <span className="font-medium text-foreground">{t('settings.caps.ledgerGap')}</span>
                <span
                  className={cn(ledger.gap.totalPct > 0 ? 'text-warning' : 'text-muted-foreground')}
                >
                  {formatCompactPct(ledger.gap.totalPct)}
                </span>
              </div>
              <div className="relative h-6 w-full overflow-hidden rounded-md bg-secondary">
                {ledger.gap.preGapPct > 0 && (
                  <div
                    className="absolute inset-y-0 flex items-center justify-center overflow-hidden bg-warning px-0.5 text-xs font-semibold whitespace-nowrap text-primary-foreground"
                    style={{
                      left: `${ledger.gap.preGapLeftPct}%`,
                      width: `${ledger.gap.preGapWidthPct}%`,
                      minWidth: '4px',
                    }}
                  >
                    {ledger.gap.preGapWidthPct >= 9 ? formatCompactPct(ledger.gap.preGapPct) : null}
                  </div>
                )}
                {ledger.gap.syncingPct > 0 && (
                  <div
                    className="bg-syncing-stripe absolute inset-y-0"
                    style={{
                      left: `${ledger.gap.syncingLeftPct}%`,
                      width: `${ledger.gap.syncingWidthPct}%`,
                      minWidth: '4px',
                    }}
                  />
                )}
              </div>
            </div>

            {/* Ledger Breakdown Key */}
            <div className="tnum flex flex-wrap gap-x-4 gap-y-1.5 pt-0.5 text-xs text-muted-foreground">
              {(ledger.official.prePct > 0 || ledger.reported.prePct > 0) && (
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="inline-block h-2.5 w-3.5 shrink-0 rounded-xs"
                    style={{ background: 'color-mix(in srgb, var(--chart-2) 26%, transparent)' }}
                    aria-hidden="true"
                  />
                  <span>
                    {t('settings.caps.ledgerKeyPre', {
                      official: formatCompactPct(ledger.official.prePct),
                      reported: formatCompactPct(ledger.reported.prePct),
                    })}
                  </span>
                </span>
              )}
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-3.5 shrink-0 rounded-xs"
                  style={{ background: `color-mix(in srgb, ${accentVar} 30%, transparent)` }}
                  aria-hidden="true"
                />
                <span>
                  {t('settings.caps.ledgerKeyPost', {
                    official: formatCompactPct(ledger.official.postPct),
                    reported: formatCompactPct(ledger.reported.postPct),
                  })}
                </span>
              </span>
              {ledger.gap.preGapPct > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="inline-block h-2.5 w-3.5 shrink-0 rounded-xs bg-warning"
                    aria-hidden="true"
                  />
                  <span>
                    {t('settings.caps.ledgerKeyPreGap', {
                      pct: formatCompactPct(ledger.gap.preGapPct),
                    })}
                  </span>
                </span>
              )}
              {ledger.gap.syncingPct > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="bg-syncing-stripe inline-block h-2.5 w-3.5 shrink-0 rounded-xs"
                    aria-hidden="true"
                  />
                  <span>
                    {t('settings.caps.ledgerKeySyncing', {
                      pct: formatCompactPct(ledger.gap.syncingPct),
                    })}
                  </span>
                </span>
              )}
              {ledger.gap.preGapPct === 0 && ledger.gap.syncingPct === 0 && (
                <span className="text-muted-foreground">{t('settings.caps.ledgerKeyZeroGap')}</span>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Formula Line + Coarse Granularity Warning */}
      <div className="flex flex-col gap-2">
        <div className="tnum rounded-xl bg-secondary/55 px-3.5 py-2.5 text-xs leading-relaxed text-foreground">
          {formulaText}
        </div>
        {detail.current.coarse_granularity_warning && (
          <div className="flex items-start gap-1.5 px-1 text-xs text-warning" role="status">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>
              {detail.current.inferred_step_pp !== null
                ? t('settings.caps.coarseWarningWithStep', {
                    step: detail.current.inferred_step_pp,
                  })
                : t('settings.caps.coarseWarningNoStep')}
            </span>
          </div>
        )}
      </div>

      {/* Finalized History Table */}
      <div className="flex flex-col gap-2">
        <div className="text-xs font-medium text-muted-foreground">
          {t('settings.caps.historyTitle')}
        </div>
        {detail.cycles.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('settings.caps.historyEmpty')}</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            <div
              tabIndex={0}
              role="region"
              aria-label={t('settings.caps.historyTableAria', {
                pool: poolLabel,
                win: winLabel,
              })}
              className="overflow-x-auto rounded-xl border border-border/60 bg-background/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-background/35"
            >
              <table className="tnum w-full min-w-96 border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border/60 text-muted-foreground">
                    <th className="px-3 py-2 font-medium">{t('settings.caps.historyColPeriod')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings.caps.historyColCap')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings.caps.historyColRange')}</th>
                    <th className="px-3 py-2 text-right font-medium">
                      {t('settings.caps.historyColDelta')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleCycles.map((cycle) => {
                    const unc = formatCapUncertainty(cycle.rel_sd);
                    const dev = formatDeviationPct(cycle.deviation_pct);
                    return (
                      <tr
                        key={cycle.cycle_start_at}
                        className="border-b border-border/40 last:border-b-0 transition-colors hover:bg-secondary/50"
                      >
                        <td className="px-3 py-2 text-foreground">
                          {formatCyclePeriod(
                            cycle.cycle_start_at,
                            cycle.cycle_end_at,
                            detail.window_type,
                            timeZone,
                          )}
                        </td>
                        <td className="px-3 py-2 font-medium text-foreground">
                          {formatCompactUsd(cycle.cap_usd)}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">{unc ? unc.text : '—'}</td>
                        <td className="px-3 py-2 text-right">
                          {dev ? (
                            <span
                              className={cn(
                                'font-medium',
                                dev.isLarge ? 'text-warning' : 'text-muted-foreground',
                              )}
                            >
                              {dev.text}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {detail.cycles.length > INITIAL_HISTORY_ROWS && (
              <div className="flex justify-start">
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="xs"
                  onClick={() => setShowAllHistory((v) => !v)}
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
