import {
  formatShareHeadline,
  stateBadge,
  toneBarClass,
  toneDotClass,
  toneTextClass,
} from '@/components/overview/overviewHelpers';
import { InfoTip } from '@/components/shared/AppPrimitives';
import { SEG_COLORS } from '@/components/shared/TokenStats';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { FamilyMemberPoolRow, WindowSnapshot, WindowType } from '@/types';
import { formatCountdown, formatRelativeTime, formatUsd } from '@/utils';

export function HeroQuotaCard({
  activeSnap,
  activeRows,
  win,
  nowMs,
}: {
  activeSnap: WindowSnapshot;
  activeRows: FamilyMemberPoolRow[];
  win: WindowType;
  nowMs: number;
}) {
  const { locale, t } = useI18n();
  const heroState = stateBadge(t, activeSnap.status, activeSnap.remaining_reason);
  const heroHeadline = formatShareHeadline(t, activeSnap);
  const myFairUsd = (activeSnap.cap_usd * activeSnap.user_fair_share_pct) / 100;

  const heroNote =
    activeSnap.remaining_reason === 'paused_or_zero_weight' || activeSnap.status === 'N_A'
      ? t('overview.hero.notePaused')
      : activeSnap.tail_borrow_open
        ? t('overview.hero.noteTail', {
            usd: formatUsd(activeSnap.shared_borrow_usd),
            reset: formatCountdown(activeSnap.reset_at, nowMs, locale),
          })
        : '';

  const progressFillWidth =
    heroHeadline.usedPct === null || heroHeadline.isPaused
      ? 0
      : Math.min(100, Math.max(0, heroHeadline.usedPct));

  return (
    <section className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
      {/* Left Card: Personal Share Remaining % First */}
      <div className="flex flex-col justify-between gap-5 rounded-2xl bg-card p-5 sm:p-6">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t('overview.hero.personalTitle')}
            </span>
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-0.5 text-xs font-medium',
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
                heroHeadline.isOver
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
                  'h-full rounded-full transition-[width] duration-300',
                  toneBarClass(heroState.tone),
                )}
                style={{ width: `${progressFillWidth}%` }}
              />
            </div>

            <div className="tnum mt-3 flex flex-col gap-1">
              <div className="text-sm font-medium text-muted-foreground">
                {myFairUsd > 0 && !heroHeadline.isPaused
                  ? t('overview.hero.estimateLeft', {
                      left: formatUsd(activeSnap.user_remaining_quota_usd),
                      fair: formatUsd(myFairUsd),
                    })
                  : t('overview.hero.notParticipating')}
              </div>
              <div className="text-xs text-muted-foreground">
                {heroHeadline.isPaused
                  ? t('overview.hero.pausedPoolPct', {
                      pct: activeSnap.user_pool_pct.toFixed(1),
                    })
                  : heroHeadline.usedPct !== null
                    ? t('overview.hero.usedPoolPct', {
                        used: heroHeadline.usedPct.toFixed(1),
                        pool: activeSnap.user_pool_pct.toFixed(1),
                      })
                    : t('overview.hero.noDataPoolPct', {
                        pct: activeSnap.user_pool_pct.toFixed(1),
                      })}
              </div>
            </div>
            {heroNote && (
              <p className="tnum mt-3 text-xs leading-relaxed text-muted-foreground">{heroNote}</p>
            )}
          </div>
        </div>

        <div className="tnum grid grid-cols-3 gap-3 border-t border-border pt-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{t('overview.hero.fairShare')}</span>
            <span className="text-sm font-semibold text-foreground">
              {Number.isInteger(activeSnap.user_fair_share_pct)
                ? `${activeSnap.user_fair_share_pct}%`
                : `${activeSnap.user_fair_share_pct.toFixed(1)}%`}
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{t('overview.hero.used')}</span>
            <span
              className={cn(
                'text-sm font-semibold',
                heroHeadline.isOver
                  ? 'text-destructive'
                  : heroHeadline.isPaused || heroHeadline.usedPct === null
                    ? 'text-muted-foreground'
                    : heroState.tone === 'warn'
                      ? 'text-warning'
                      : 'text-foreground',
              )}
            >
              {heroHeadline.isPaused || heroHeadline.usedPct === null
                ? '—'
                : `${heroHeadline.usedPct.toFixed(1)}%`}
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{t('overview.hero.windowSpent')}</span>
            <span className="text-sm font-semibold text-foreground">
              ~{formatUsd(activeSnap.user_quota_usd)}
            </span>
          </div>
        </div>
      </div>

      {/* Right Card: Official Shared Pool Waterline & Stacked Composition */}
      <div className="flex flex-col justify-between gap-5 rounded-2xl bg-card p-5 sm:p-6">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t('overview.hero.groupPoolTitle')}
            </span>
            <span className="tnum text-xs text-muted-foreground">
              {t('overview.hero.officialSnapshot', {
                time: formatRelativeTime(activeSnap.observed_at, nowMs, locale),
              })}
            </span>
          </div>

          <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="tnum text-4xl font-semibold tracking-tight text-foreground sm:text-5xl">
              {activeSnap.official_remaining_pct === null
                ? t('overview.hero.pendingRefresh')
                : `${activeSnap.official_remaining_pct.toFixed(1)}%`}
            </span>
            <span className="tnum text-sm text-muted-foreground">
              {activeSnap.official_remaining_pct !== null
                ? t('overview.hero.poolLeftEstimate', {
                    left: formatUsd((activeSnap.cap_usd * activeSnap.official_remaining_pct) / 100),
                    cap: formatUsd(activeSnap.cap_usd),
                  })
                : t('overview.hero.poolCapEstimate', { cap: formatUsd(activeSnap.cap_usd) })}
            </span>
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
                        className="h-full transition-[width] duration-300 focus-visible:outline-none"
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
            {activeSnap.unexplained_pct !== null && activeSnap.unexplained_pct > 0.4 && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <div
                      tabIndex={0}
                      aria-label={t('overview.hero.unexplained', {
                        pct: activeSnap.unexplained_pct.toFixed(1),
                      })}
                      className="bg-unexplained-stripe h-full transition-[width] duration-300 focus-visible:outline-none"
                      style={{ width: `${Math.min(100, activeSnap.unexplained_pct)}%` }}
                    />
                  }
                />
                <TooltipContent>
                  {t('overview.hero.unexplained', {
                    pct: activeSnap.unexplained_pct.toFixed(1),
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
                  <span className="text-muted-foreground">{pct.toFixed(0)}%</span>
                </span>
              );
            })}
            {activeSnap.unexplained_pct !== null && activeSnap.unexplained_pct > 0.4 && (
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 shrink-0 rounded-full bg-warning opacity-75" />
                <span>{t('overview.hero.unexplainedLegend')}</span>
                <span className="text-warning">{activeSnap.unexplained_pct.toFixed(1)}%</span>
              </span>
            )}
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 shrink-0 rounded-full border border-input bg-accent" />
              <span>{t('overview.hero.remainingLegend')}</span>
            </span>
          </div>
        </div>

        <div className="tnum grid grid-cols-3 gap-3 border-t border-border pt-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{t('overview.hero.groupLogged')}</span>
            <span className="text-sm font-semibold text-foreground">
              {activeSnap.logged_group_used_pct.toFixed(1)}%
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <span>{t('overview.hero.unexplainedDelta')}</span>
              <InfoTip
                content={t('overview.hero.unexplainedTip')}
                label={t('overview.hero.unexplainedTipLabel')}
              />
            </span>
            <span
              className={cn(
                'text-sm font-semibold',
                activeSnap.unexplained_pct !== null && activeSnap.unexplained_pct > 15
                  ? 'text-warning'
                  : 'text-foreground',
              )}
            >
              {activeSnap.unexplained_pct === null
                ? '—'
                : `${activeSnap.unexplained_pct.toFixed(1)}%`}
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
              <span className="text-xs text-muted-foreground">{t('overview.hero.toReset')}</span>
              <span className="text-sm font-semibold text-foreground">
                {formatCountdown(activeSnap.reset_at, nowMs, locale)}
              </span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
