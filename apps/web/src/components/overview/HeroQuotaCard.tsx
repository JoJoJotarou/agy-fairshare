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
  const heroState = stateBadge(activeSnap.status, activeSnap.remaining_reason);
  const heroHeadline = formatShareHeadline(activeSnap);
  const myFairUsd = (activeSnap.cap_usd * activeSnap.user_fair_share_pct) / 100;

  const heroNote =
    activeSnap.remaining_reason === 'paused_or_zero_weight' || activeSnap.status === 'N_A'
      ? '当前成员处于暂停或零权重状态，不参与本周期配额分配。'
      : activeSnap.tail_borrow_open
        ? `7 日末期余量共享已开放，当前可共享全组余量约 ~${formatUsd(activeSnap.shared_borrow_usd)}（${formatCountdown(activeSnap.reset_at, nowMs)}）。`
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
            <span className="text-xs font-medium text-muted-foreground">个人可用额度</span>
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
              aria-label="个人份额已用进度"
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
                  ? `估算约剩 ~${formatUsd(activeSnap.user_remaining_quota_usd)} / ~${formatUsd(myFairUsd)} 约定份额`
                  : '当前不参与本轮分配'}
              </div>
              <div className="text-xs text-muted-foreground">
                {heroHeadline.isPaused
                  ? `已暂停 · 占全池 ${activeSnap.user_pool_pct.toFixed(1)}%`
                  : heroHeadline.usedPct !== null
                    ? `个人已用 ${heroHeadline.usedPct.toFixed(1)}% · 占全池 ${activeSnap.user_pool_pct.toFixed(1)}%`
                    : `暂无个人份额数据 · 占全池 ${activeSnap.user_pool_pct.toFixed(1)}%`}
              </div>
            </div>
            {heroNote && (
              <p className="tnum mt-3 text-xs leading-relaxed text-muted-foreground">{heroNote}</p>
            )}
          </div>
        </div>

        <div className="tnum grid grid-cols-3 gap-3 border-t border-border pt-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">约定份额</span>
            <span className="text-sm font-semibold text-foreground">
              {Number.isInteger(activeSnap.user_fair_share_pct)
                ? `${activeSnap.user_fair_share_pct}%`
                : `${activeSnap.user_fair_share_pct.toFixed(1)}%`}
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">个人已用</span>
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
            <span className="text-xs text-muted-foreground">本窗已耗</span>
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
            <span className="text-xs font-medium text-muted-foreground">全组官方共享池</span>
            <span className="tnum text-xs text-muted-foreground">
              官方快照 · {formatRelativeTime(activeSnap.observed_at, nowMs)}
            </span>
          </div>

          <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="tnum text-4xl font-semibold tracking-tight text-foreground sm:text-5xl">
              {activeSnap.official_remaining_pct === null
                ? '待刷新'
                : `${activeSnap.official_remaining_pct.toFixed(1)}%`}
            </span>
            <span className="tnum text-sm text-muted-foreground">
              {activeSnap.official_remaining_pct !== null
                ? `约剩 ~${formatUsd((activeSnap.cap_usd * activeSnap.official_remaining_pct) / 100)} / 估算满池 ~${formatUsd(activeSnap.cap_usd)}`
                : `估算满池 ~${formatUsd(activeSnap.cap_usd)}`}
            </span>
          </div>

          <div
            className="mt-4 flex h-2.5 w-full overflow-hidden rounded-full bg-secondary"
            aria-label="全池成员占用分布"
          >
            {activeRows.map((r, i) => {
              const pct = (win === '5h' ? r.w5h : r.w7d).user_pool_pct;
              if (pct <= 0.1) return null;
              const segLabel = `${r.display_name} 占池 ${pct.toFixed(1)}%`;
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
                      aria-label={`未同步差额 ${activeSnap.unexplained_pct.toFixed(1)}%`}
                      className="bg-unexplained-stripe h-full transition-[width] duration-300 focus-visible:outline-none"
                      style={{ width: `${Math.min(100, activeSnap.unexplained_pct)}%` }}
                    />
                  }
                />
                <TooltipContent>未同步差额 {activeSnap.unexplained_pct.toFixed(1)}%</TooltipContent>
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
                <span>未同步</span>
                <span className="text-warning">{activeSnap.unexplained_pct.toFixed(1)}%</span>
              </span>
            )}
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 shrink-0 rounded-full border border-input bg-accent" />
              <span>剩余可用</span>
            </span>
          </div>
        </div>

        <div className="tnum grid grid-cols-3 gap-3 border-t border-border pt-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">全组已上报</span>
            <span className="text-sm font-semibold text-foreground">
              {activeSnap.logged_group_used_pct.toFixed(1)}%
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <span>未同步差额</span>
              <InfoTip
                content="官方全池剩余百分比与家庭组已上报消耗之间的差额（可能来自未监控设备、短时预扣或套餐预设误差），绝不会摊派或计入任何已绑定成员的消耗。"
                label="未同步差额说明"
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
              <span className="text-xs text-muted-foreground">末期余量共享</span>
              <span
                className={cn(
                  'text-sm font-semibold',
                  activeSnap.tail_borrow_open ? 'text-tail' : 'text-muted-foreground',
                )}
              >
                {activeSnap.tail_borrow_open ? '已开放' : '未开放'}
              </span>
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">距重置</span>
              <span className="text-sm font-semibold text-foreground">
                {formatCountdown(activeSnap.reset_at, nowMs)}
              </span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
