import {
  computeGroupLoggedSpendUsd,
  computeWeeklyPaceAdvisory,
  formatShareHeadline,
  isMaterialPoolConstraint,
  resolveMemberGapDisplay,
  stateBadge,
  type Tone,
  toneBarClass,
  toneDotClass,
  toneTextClass,
} from '@/components/overview/overviewHelpers';
import { WaterlineSparkline } from '@/components/overview/WaterlineSparkline';
import { InfoTip } from '@/components/shared/AppPrimitives';
import { SEG_COLORS } from '@/components/shared/TokenStats';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { FamilyMemberPoolRow, WindowSnapshot, WindowType } from '@/types';
import { formatCountdown, formatRelativeTime, formatUsd } from '@/utils';

function tonePillBgClass(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'bg-success/10 dark:bg-success/15';
    case 'warn':
      return 'bg-warning/10 dark:bg-warning/15';
    case 'danger':
      return 'bg-destructive/10 dark:bg-destructive/15';
    case 'tail':
      return 'bg-tail/12 dark:bg-tail/15';
    default:
      return 'bg-secondary';
  }
}

export function HeroQuotaCard({
  activeSnap,
  w7dSnap,
  activeRows,
  win,
  nowMs,
}: {
  activeSnap: WindowSnapshot;
  w7dSnap: WindowSnapshot;
  activeRows: FamilyMemberPoolRow[];
  win: WindowType;
  nowMs: number;
}) {
  const { locale, t } = useI18n();
  const winLabel = t(win === '5h' ? 'overview.pool.window5h' : 'overview.pool.window7d');
  const heroState = stateBadge(
    t,
    activeSnap.status,
    activeSnap.remaining_reason,
    activeSnap.user_remaining_quota_usd <= 1e-6,
  );
  const heroHeadline = formatShareHeadline(t, activeSnap);
  const myFairUsd = (activeSnap.cap_usd * activeSnap.user_fair_share_pct) / 100;
  const personalUsedColorClass = heroHeadline.isOver
    ? 'text-destructive'
    : heroHeadline.isPaused || heroHeadline.usedPct === null
      ? 'text-muted-foreground'
      : heroState.tone === 'warn'
        ? 'text-warning'
        : 'text-foreground';
  const personalUsedText =
    heroHeadline.isPaused || heroHeadline.usedPct === null
      ? '—'
      : `${heroHeadline.usedPct.toFixed(1)}%`;

  const is5hMateriallyCappedBy7d =
    win === '5h' &&
    isMaterialPoolConstraint(w7dSnap) &&
    activeSnap.user_remaining_quota_usd <= w7dSnap.user_remaining_quota_usd + 0.02;
  const isMateriallyConstrained = isMaterialPoolConstraint(activeSnap) || is5hMateriallyCappedBy7d;
  const activeGap = resolveMemberGapDisplay(activeSnap);
  const notJoinedText =
    activeGap.mode === 'not_joined'
      ? activeGap.notJoinedCount === 1
        ? t('overview.hero.gapNotJoinedOne')
        : t('overview.hero.gapNotJoined', { count: activeGap.notJoinedCount })
      : null;

  const weeklyPace = computeWeeklyPaceAdvisory(activeSnap, win, nowMs);
  const paceSummaryText = weeklyPace
    ? weeklyPace.dailySharePct !== null && weeklyPace.dailyUsd !== null
      ? t('overview.pace.dailyBudget', {
          days: weeklyPace.remainingDays.toFixed(1),
          pct: weeklyPace.dailySharePct.toFixed(1),
          usd: formatUsd(weeklyPace.dailyUsd),
        })
      : weeklyPace.remainingHours >= 1
        ? t('overview.pace.finalDay', {
            hours: weeklyPace.remainingHours,
            pct: weeklyPace.remainingSharePct.toFixed(1),
            usd: formatUsd(weeklyPace.remainingUsd),
          })
        : t('overview.pace.finalMinutes', {
            pct: weeklyPace.remainingSharePct.toFixed(1),
            usd: formatUsd(weeklyPace.remainingUsd),
          })
    : '';
  const paceStatusLabel =
    weeklyPace && weeklyPace.status !== 'early'
      ? t(
          weeklyPace.status === 'fast'
            ? 'overview.pace.fast'
            : weeklyPace.status === 'surplus'
              ? 'overview.pace.surplus'
              : 'overview.pace.steady',
        )
      : '';

  const heroNote =
    activeSnap.remaining_reason === 'paused_or_zero_weight' || activeSnap.status === 'N_A'
      ? t('overview.hero.notePaused')
      : activeSnap.tail_borrow_open
        ? t('overview.hero.noteTail', {
            usd: formatUsd(activeSnap.shared_borrow_usd),
            reset: formatCountdown(activeSnap.reset_at, nowMs, locale),
          })
        : activeSnap.remaining_reason === 'personal_7d_exhausted'
          ? t(
              win === '5h'
                ? 'overview.hero.noteWeekExhausted5h'
                : 'overview.hero.noteWeekExhausted7d',
            )
          : isMateriallyConstrained
            ? t('overview.hero.notePoolConstrained', {
                usd: formatUsd(activeSnap.user_remaining_quota_usd),
              })
            : paceSummaryText
              ? paceStatusLabel
                ? `${paceSummaryText} · ${paceStatusLabel}`
                : paceSummaryText
              : '';

  const progressFillWidth = heroHeadline.barFillPct;

  return (
    <section className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
      {/* Left Card: Personal Share Remaining % First */}
      <div className="flex flex-col justify-between gap-5 rounded-2xl bg-card p-5 sm:p-6">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-muted-foreground">
              {t('overview.hero.personalTitle', { win: winLabel })}
            </h2>
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium',
                tonePillBgClass(heroState.tone),
                toneTextClass(heroState.tone),
              )}
            >
              <span
                className={cn('size-1.5 rounded-full', toneDotClass(heroState.tone))}
                aria-hidden="true"
              />
              {heroState.text}
            </span>
          </div>

          <div className="mt-4">
            <div
              className={cn(
                'tnum text-4xl font-semibold tracking-tight sm:text-5xl',
                heroHeadline.isOver || heroHeadline.isConstrainedZero
                  ? 'text-destructive'
                  : heroHeadline.isPaused || heroHeadline.usedPct === null
                    ? 'text-muted-foreground'
                    : 'text-foreground',
              )}
            >
              {heroHeadline.text}
            </div>

            <div
              className="mt-3.5 h-2 w-full overflow-hidden rounded-full bg-secondary"
              aria-label={t('overview.hero.progressAria')}
            >
              <div
                className={cn(
                  'h-full rounded-full transition-[width] duration-300 motion-reduce:transition-none',
                  heroHeadline.isConstrainedZero ? 'bg-destructive' : toneBarClass(heroState.tone),
                )}
                style={{ width: `${progressFillWidth}%` }}
              />
            </div>

            <div className="tnum mt-3 text-sm font-medium text-muted-foreground">
              {myFairUsd > 0 && !heroHeadline.isPaused
                ? t('overview.hero.estimateLeft', {
                    left: formatUsd(activeSnap.user_remaining_quota_usd),
                    fair: formatUsd(myFairUsd),
                  })
                : t('overview.hero.notParticipating')}
            </div>
            {heroNote && (
              <p className="tnum mt-3 text-xs leading-relaxed text-muted-foreground">{heroNote}</p>
            )}
          </div>
        </div>

        <div className="tnum grid grid-cols-3 gap-3 pt-1">
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{t('overview.hero.used')}</span>
            <span className={cn('text-sm font-semibold', personalUsedColorClass)}>
              {personalUsedText}
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{t('overview.hero.poolShare')}</span>
            <span className="text-sm font-semibold text-foreground">
              {activeSnap.user_pool_pct.toFixed(1)}%
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{t('overview.hero.windowQuota')}</span>
            <span className="text-sm font-semibold text-foreground">
              {formatUsd(activeSnap.user_quota_usd)}
            </span>
          </div>
        </div>
      </div>

      {/* Right Card: Official Shared Pool Waterline & Stacked Composition */}
      <div className="flex flex-col justify-between gap-5 rounded-2xl bg-card p-5 sm:p-6">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-muted-foreground">
              {t('overview.hero.groupPoolTitle', { win: winLabel })}
            </h2>
            <span className="tnum flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
              <span>{formatCountdown(activeSnap.reset_at, nowMs, locale)}</span>
              <span aria-hidden="true">·</span>
              <span>
                {t('overview.hero.snapshotShort', {
                  time: formatRelativeTime(activeSnap.observed_at, nowMs, locale),
                })}
              </span>
            </span>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1.5">
              <span className="tnum text-4xl font-semibold tracking-tight text-foreground sm:text-5xl">
                {activeSnap.official_remaining_pct === null
                  ? t('overview.hero.pendingRefresh')
                  : `${activeSnap.official_remaining_pct.toFixed(1)}%`}
              </span>
              <span className="tnum inline-flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
                <span>
                  {activeSnap.official_remaining_pct !== null
                    ? t('overview.hero.poolLeftEstimate', {
                        left: formatUsd(
                          (activeSnap.cap_usd * activeSnap.official_remaining_pct) / 100,
                        ),
                        cap: formatUsd(activeSnap.cap_usd),
                      })
                    : t('overview.hero.poolCapEstimate', { cap: formatUsd(activeSnap.cap_usd) })}
                </span>
                <InfoTip
                  content={t('overview.pool.capTip')}
                  label={t('overview.pool.capTipLabel')}
                  align="right"
                />
              </span>
            </div>
            <WaterlineSparkline series={activeSnap.recent_remaining_series} win={win} />
          </div>

          <div
            className="mt-4 flex h-2.5 w-full overflow-hidden rounded-full bg-secondary"
            aria-label={t('overview.hero.poolDistAria')}
          >
            {activeRows.map((r, i) => {
              const pct = (win === '5h' ? r.w5h : r.w7d).user_pool_pct;
              if (pct <= 0.1) return null;
              const segLabel = t('overview.hero.segLabel', {
                name: r.display_name,
                pct: pct.toFixed(1),
              });
              return (
                <Tooltip key={r.user_id}>
                  <TooltipTrigger
                    render={
                      <div
                        tabIndex={0}
                        aria-label={segLabel}
                        className="h-full transition-[width] duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 motion-reduce:transition-none"
                        style={{
                          width: `${Math.min(100, pct)}%`,
                          background: SEG_COLORS[i % SEG_COLORS.length],
                        }}
                      />
                    }
                  />
                  <TooltipContent>{segLabel}</TooltipContent>
                </Tooltip>
              );
            })}
            {activeGap.mode === 'not_joined' && activeGap.barPct > 0 && notJoinedText && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <div
                      tabIndex={0}
                      aria-label={notJoinedText}
                      className="bg-unexplained-stripe h-full transition-[width] duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 motion-reduce:transition-none"
                      style={{ width: `${Math.min(100, activeGap.barPct)}%`, minWidth: '3px' }}
                    />
                  }
                />
                <TooltipContent>{notJoinedText}</TooltipContent>
              </Tooltip>
            )}
            {activeGap.mode === 'split' && activeGap.preTrustGapPct > 0 && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <div
                      tabIndex={0}
                      aria-label={t('overview.hero.gapPreTrustSeg', {
                        pct: activeGap.preTrustGapPct.toFixed(1),
                      })}
                      className="h-full bg-warning/80 transition-[width] duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 motion-reduce:transition-none"
                      style={{
                        width: `${Math.min(100, activeGap.preTrustGapPct)}%`,
                        minWidth: '3px',
                      }}
                    />
                  }
                />
                <TooltipContent>
                  {t('overview.hero.gapPreTrustSeg', {
                    pct: activeGap.preTrustGapPct.toFixed(1),
                  })}
                </TooltipContent>
              </Tooltip>
            )}
            {activeGap.mode === 'split' && activeGap.syncingPct > 0 && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <div
                      tabIndex={0}
                      aria-label={t('overview.hero.gapSyncingSeg', {
                        pct: activeGap.syncingPct.toFixed(1),
                      })}
                      className="bg-syncing-stripe h-full transition-[width] duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 motion-reduce:transition-none"
                      style={{
                        width: `${Math.min(100, activeGap.syncingPct)}%`,
                        minWidth: '3px',
                      }}
                    />
                  }
                />
                <TooltipContent>
                  {t('overview.hero.gapSyncingSeg', {
                    pct: activeGap.syncingPct.toFixed(1),
                  })}
                </TooltipContent>
              </Tooltip>
            )}
            {activeGap.mode === 'unexplained' && activeGap.gapPct > 0 && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <div
                      tabIndex={0}
                      aria-label={t('overview.hero.gapEstimatedSeg', {
                        pct: activeGap.gapPct.toFixed(1),
                      })}
                      className="bg-syncing-stripe h-full transition-[width] duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 motion-reduce:transition-none"
                      style={{
                        width: `${Math.min(100, activeGap.gapPct)}%`,
                        minWidth: '3px',
                      }}
                    />
                  }
                />
                <TooltipContent>
                  {t('overview.hero.gapEstimatedSeg', {
                    pct: activeGap.gapPct.toFixed(1),
                  })}
                </TooltipContent>
              </Tooltip>
            )}
          </div>

          <div className="tnum mt-3 flex min-h-10 flex-wrap content-start gap-x-3.5 gap-y-1.5 text-xs text-muted-foreground">
            {activeRows.map((r, i) => {
              const pct = (win === '5h' ? r.w5h : r.w7d).user_pool_pct;
              return (
                <span className="inline-flex items-center gap-1.5" key={r.user_id}>
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ background: SEG_COLORS[i % SEG_COLORS.length] }}
                  />
                  <span>{r.display_name}</span>
                  <span className="text-muted-foreground">{pct.toFixed(1)}%</span>
                </span>
              );
            })}
            {activeGap.mode === 'not_joined' && notJoinedText && (
              <span className="inline-flex items-center gap-1.5 text-warning">
                <span className="size-2 shrink-0 rounded-full bg-warning opacity-80" />
                <span>{notJoinedText}</span>
              </span>
            )}
            {activeGap.mode === 'split' && activeGap.preTrustGapPct > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 shrink-0 rounded-full bg-warning opacity-80" />
                <span>{t('overview.hero.gapPreTrustLabel')}</span>
                <span className="text-warning">{activeGap.preTrustGapPct.toFixed(1)}%</span>
              </span>
            )}
            {activeGap.mode === 'split' && activeGap.syncingPct > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <span className="bg-syncing-stripe size-2 shrink-0 rounded-full" />
                <span>{t('overview.hero.gapSyncingLabel')}</span>
                <span className="text-info">{activeGap.syncingPct.toFixed(1)}%</span>
              </span>
            )}
            {activeGap.mode === 'unexplained' && activeGap.gapPct > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <span className="bg-syncing-stripe size-2 shrink-0 rounded-full" />
                <span>{t('overview.hero.gapEstimatedLabel')}</span>
                <span className="text-muted-foreground">{activeGap.gapPct.toFixed(1)}%</span>
              </span>
            )}
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 shrink-0 rounded-full bg-foreground/15" />
              <span>{t('overview.hero.remainingLegend')}</span>
            </span>
          </div>
        </div>

        <div className="tnum grid grid-cols-3 gap-3 pt-1">
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{t('overview.hero.groupLogged')}</span>
            <span className="text-sm font-semibold text-foreground">
              {activeSnap.logged_group_used_pct.toFixed(1)}%
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <span>{t('overview.hero.gapStatLabel')}</span>
              <InfoTip
                content={t(
                  activeSnap.cap_source === 'preset'
                    ? 'overview.hero.gapStatTipPreset'
                    : 'overview.hero.gapStatTip',
                )}
                label={t('overview.hero.gapStatTipLabel')}
              />
            </span>
            <span
              className={cn(
                'text-sm font-semibold',
                activeGap.mode === 'not_joined' ||
                  (activeGap.mode === 'split' && activeGap.totalGapPct > 15) ||
                  (activeGap.mode === 'unexplained' && activeGap.gapPct > 15)
                  ? 'text-warning'
                  : 'text-foreground',
              )}
            >
              {activeGap.mode === 'not_joined' && notJoinedText
                ? notJoinedText
                : activeGap.mode === 'split'
                  ? `${activeGap.totalGapPct.toFixed(1)}%`
                  : activeGap.mode === 'unexplained'
                    ? `${activeGap.gapPct.toFixed(1)}%`
                    : '—'}
            </span>
          </div>
          {win === '7d' ? (
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">{t('overview.hero.tailBorrow')}</span>
              <span
                className={cn(
                  'text-sm font-semibold',
                  activeSnap.tail_borrow_open ? 'text-tail' : 'text-muted-foreground',
                )}
              >
                {activeSnap.tail_borrow_open
                  ? t('overview.hero.tailOpen')
                  : t('overview.hero.tailClosed')}
              </span>
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">
                {t('overview.hero.windowSpent')}
              </span>
              <span className="text-sm font-semibold text-foreground">
                {formatUsd(computeGroupLoggedSpendUsd(activeSnap, activeRows, win))}
              </span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
