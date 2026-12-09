import { CalendarDays, Clock } from 'lucide-react';
import {
  formatShareHeadline,
  stateBadge,
  toneBarClass,
} from '@/components/overview/overviewHelpers';
import { InfoTip } from '@/components/shared/AppPrimitives';
import { PoolBrandIcon } from '@/components/shared/BrandIcons';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import type { PoolId, PoolSnapshot, WindowSnapshot, WindowType } from '@/types';
import { formatCapSource, formatCountdown, formatUsd } from '@/utils';

export function PoolWindowSwitcher({
  pool,
  onPoolChange,
  win,
  onWinChange,
  activePoolState,
  activeSnap,
  nowMs,
}: {
  pool: PoolId;
  onPoolChange: (pool: PoolId) => void;
  win: WindowType;
  onWinChange: (win: WindowType) => void;
  activePoolState: PoolSnapshot;
  activeSnap: WindowSnapshot;
  nowMs: number;
}) {
  return (
    <>
      {/* Top Pool Switcher & Baseline Meta Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={pool} onValueChange={(v) => onPoolChange(v as PoolId)}>
          <TabsList tone={pool} aria-label="额度池">
            <TabsTrigger value="gemini" tone="gemini">
              <PoolBrandIcon poolId="gemini" className="size-3.5" />
              <span>Gemini 池</span>
            </TabsTrigger>
            <TabsTrigger value="3p" tone="3p">
              <PoolBrandIcon poolId="3p" className="size-3.5" />
              <span>3P 池</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="tnum flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            满池估算基准{' '}
            <strong className="font-semibold text-foreground">
              ~{formatUsd(activeSnap.cap_usd)}
            </strong>
          </span>
          <Badge variant="muted">{formatCapSource(activeSnap.cap_source)}</Badge>
          <InfoTip
            content="Google 官方仅公布全池剩余 %，不公布美元额度。满池基准始终是用于家庭公平分摊的估算尺子：初始按套餐经验预设；攒够 3 段干净官方快照后按「本地估算消耗 ÷ 官方降幅」取中位数自动校准（仍为估算）；管理员也可在组配置中手动设定。"
            label="满池估算基准说明"
            align="right"
          />
        </div>
      </div>

      {/* Dual-Window Overview Switcher Strip (5h / 7d) */}
      <section aria-label="统计窗口切换">
        <Tabs value={win} onValueChange={(v) => onWinChange(v as WindowType)}>
          <TabsList variant="cards" aria-label="时间窗口">
            {(['5h', '7d'] as WindowType[]).map((wt) => {
              const s = wt === '5h' ? activePoolState.w5h : activePoolState.w7d;
              const summary = formatShareHeadline(s);
              const summaryTone = stateBadge(s.status, s.remaining_reason).tone;
              const barW =
                summary.usedPct === null || summary.isPaused
                  ? 0
                  : Math.min(100, Math.max(0, summary.usedPct));
              const PeriodIcon = wt === '5h' ? Clock : CalendarDays;
              const isSelectedWin = win === wt;

              return (
                <TabsTrigger key={wt} value={wt} variant="card" tone={pool}>
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium whitespace-nowrap">
                      <PeriodIcon
                        className={cn(
                          'size-3.5 shrink-0 transition-colors',
                          isSelectedWin &&
                            (pool === 'gemini' ? 'text-pool-gemini' : 'text-pool-3p'),
                        )}
                        aria-hidden="true"
                      />
                      <span>{wt === '5h' ? '5 小时周期' : '7 天周期'}</span>
                    </span>
                    <span className="tnum text-xs whitespace-nowrap text-muted-foreground">
                      {formatCountdown(s.reset_at, nowMs)}
                    </span>
                  </div>

                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
                    <div
                      className={cn(
                        'h-full rounded-full transition-[width] duration-300',
                        toneBarClass(summaryTone),
                      )}
                      style={{ width: `${barW}%` }}
                    />
                  </div>

                  <div className="tnum flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span
                      className={cn(
                        'font-medium',
                        summary.isOver
                          ? 'text-destructive'
                          : summary.isPaused || summary.usedPct === null
                            ? 'text-muted-foreground'
                            : summaryTone === 'tail'
                              ? 'text-tail'
                              : summaryTone === 'warn'
                                ? 'text-warning'
                                : 'text-foreground',
                      )}
                    >
                      {summary.compactUsedText}
                    </span>
                    <span className="text-muted-foreground">
                      {s.official_remaining_pct !== null
                        ? `全池剩 ${s.official_remaining_pct.toFixed(1)}%`
                        : '全池待刷新'}
                    </span>
                  </div>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Tabs>
      </section>
    </>
  );
}
