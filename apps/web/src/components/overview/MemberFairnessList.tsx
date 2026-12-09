import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { rowStatusLabel, toneTextClass } from '@/components/overview/overviewHelpers';
import { InfoTip, UserAvatar } from '@/components/shared/AppPrimitives';
import {
  cacheHitPct,
  sumTokens,
  TokenBar,
  TokenBuckets,
  ZERO_TOKENS,
} from '@/components/shared/TokenStats';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { FamilyMemberPoolRow, WindowType } from '@/types';
import { formatRelativeTime, formatTokens, formatUsd, MEMBER_STATUS_LABELS } from '@/utils';

export function MemberFairnessList({
  rows,
  win,
  currentUserId,
  isOperator,
  stateUserId,
  onlineMap,
  nowMs,
}: {
  rows: FamilyMemberPoolRow[];
  win: WindowType;
  currentUserId?: string | null;
  isOperator: boolean;
  stateUserId: string;
  onlineMap: Map<string, string | null>;
  nowMs: number;
}) {
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);

  return (
    <section className="mt-2">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h2 className="text-base font-semibold tracking-tight text-foreground">成员公平配额</h2>
          <InfoTip
            content="「已用」按计额金额（参考单价估算 × 模型倍率，如 Gemini 4 Carbon 按 3× 计入）计入共享池；「剩余」按估算满池基准 × 份额 − 已用推算，美元仅为分摊估算，非官方账单。点击任意成员行可查看 API 估算与 4 类 Token 构成。"
            label="计额说明"
          />
        </div>
        <span className="text-xs text-muted-foreground">点击成员行展开本窗 4 类 Token 构成</span>
      </div>

      <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-background">
        {rows.map((row) => {
          const snap = win === '5h' ? row.w5h : row.w7d;
          const isOpen = expandedUserId === row.user_id;
          const isMe = currentUserId
            ? row.user_id === currentUserId
            : !isOperator && row.user_id === stateUserId;
          const flushed = onlineMap.get(row.user_id) ?? null;
          const isStale =
            row.member_status === 'active' &&
            (!flushed || nowMs - new Date(flushed).getTime() > 30 * 60_000);
          const avatarTone: 'ok' | 'warn' | 'muted' =
            row.member_status !== 'active' ? 'muted' : isStale ? 'warn' : 'ok';

          const scale = Math.max(55, snap.user_fair_share_pct * 1.65, snap.user_pool_pct * 1.12);
          const fillW = Math.min(100, (snap.user_pool_pct / scale) * 100);
          const fairX = Math.min(96, (snap.user_fair_share_pct / scale) * 100);
          const fillColor =
            snap.status === 'OVER_100' || snap.status === 'OVER_REPEAT'
              ? 'var(--destructive)'
              : snap.remaining_reason === 'tail_borrow'
                ? 'var(--tail)'
                : snap.status === 'WARN_80' || snap.status === 'WARN_95'
                  ? 'var(--warning)'
                  : 'var(--foreground)';

          const st = rowStatusLabel(snap.status, snap.remaining_reason);
          const isRowPaused =
            snap.remaining_reason === 'paused_or_zero_weight' || snap.status === 'N_A';
          const tok = snap.tokens ?? ZERO_TOKENS;
          const tokTotal = sumTokens(tok);
          const hit = cacheHitPct(tok);

          return (
            <div
              key={row.user_id}
              className={cn('overflow-hidden transition-colors', isOpen && 'bg-card/55')}
            >
              <Button
                type="button"
                variant={isOpen ? 'list-row-active' : 'list-row'}
                size="row"
                aria-expanded={isOpen}
                onClick={() =>
                  setExpandedUserId((cur) => (cur === row.user_id ? null : row.user_id))
                }
                className="grid grid-cols-1 items-center gap-3 md:grid-cols-[156px_minmax(180px,1fr)_136px_104px_16px] md:gap-5 lg:grid-cols-[168px_minmax(180px,1fr)_152px_124px_16px]"
              >
                {/* Person */}
                <div className="flex min-w-0 items-center gap-3">
                  <UserAvatar name={row.display_name} statusTone={avatarTone} />
                  <div className="min-w-0">
                    <div className="flex min-w-0 items-center text-sm font-semibold text-foreground">
                      <span className="truncate">{row.display_name}</span>
                      {isMe && (
                        <span className="shrink-0 text-xs font-normal text-muted-foreground">
                          （我）
                        </span>
                      )}
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {row.member_status !== 'active'
                        ? MEMBER_STATUS_LABELS[row.member_status]
                        : formatRelativeTime(flushed, nowMs)}
                    </span>
                  </div>
                </div>

                {/* Bullet Track */}
                <div className="min-w-0">
                  <div className="relative h-2 w-full rounded-full bg-secondary">
                    <div
                      className="h-full rounded-full transition-[width] duration-300"
                      style={{ width: `${fillW}%`, background: fillColor }}
                    />
                    {snap.user_fair_share_pct > 0 && (
                      <div
                        className="absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground/55"
                        style={{ left: `${fairX}%` }}
                        aria-label={`约定份额 ${snap.user_fair_share_pct.toFixed(1)}%`}
                      />
                    )}
                  </div>
                  <div className="tnum mt-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {isRowPaused
                        ? `已暂停 · 占全池 ${snap.user_pool_pct.toFixed(1)}%`
                        : snap.user_share_progress_pct !== null
                          ? `个人已用 ${Math.round(snap.user_share_progress_pct)}% · 占全池 ${snap.user_pool_pct.toFixed(1)}%`
                          : `暂无数据 · 占全池 ${snap.user_pool_pct.toFixed(1)}%`}
                    </span>
                    <span>
                      {isRowPaused ? '不参与分配' : `份额 ${snap.user_fair_share_pct.toFixed(0)}%`}
                    </span>
                  </div>
                </div>

                {/* Spent & Remaining */}
                <div className="tnum flex items-center justify-between gap-4 md:contents">
                  <div className="flex flex-col md:items-end">
                    <span className="text-sm font-medium text-foreground">
                      已用 ~{formatUsd(snap.user_quota_usd)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {tokTotal > 0
                        ? `${formatTokens(tokTotal)} tok${hit !== null ? ` · 缓存 ${Math.round(hit)}%` : ''}`
                        : '本窗暂无消耗'}
                    </span>
                  </div>

                  <div className="flex items-center gap-3 md:contents">
                    <div className="flex flex-col items-end">
                      <span className="text-sm font-semibold text-foreground">
                        剩 ~{formatUsd(snap.user_remaining_quota_usd)}
                      </span>
                      <span
                        className={cn(
                          'text-xs font-medium',
                          st.tone === 'muted' ? 'text-muted-foreground' : toneTextClass(st.tone),
                        )}
                      >
                        {st.text}
                      </span>
                    </div>

                    <ChevronDown
                      className={cn(
                        'size-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none',
                        isOpen && 'rotate-180 text-foreground',
                      )}
                      aria-hidden="true"
                    />
                  </div>
                </div>
              </Button>

              {/* Expandable Token Drawer */}
              <div
                aria-hidden={!isOpen || undefined}
                className={cn(
                  'grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none',
                  isOpen ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
                )}
              >
                <div className="overflow-hidden">
                  <div className="tnum flex flex-col gap-3 border-t border-border/60 bg-background/70 px-4 py-4 sm:px-5 dark:bg-background/40">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>
                        本窗 4 类 Token 构成（共{' '}
                        <strong className="font-semibold text-foreground">
                          {formatTokens(tokTotal)}
                        </strong>
                        {hit !== null && (
                          <>
                            {' '}
                            · 缓存命中{' '}
                            <strong className="font-semibold text-foreground">
                              {hit.toFixed(1)}%
                            </strong>
                          </>
                        )}
                        ）
                      </span>
                      <span>
                        API 估算{' '}
                        <strong className="font-semibold text-foreground">
                          ~{formatUsd(snap.user_api_usd)}
                        </strong>{' '}
                        · 计额消耗{' '}
                        <strong className="font-semibold text-foreground">
                          ~{formatUsd(snap.user_quota_usd)}
                        </strong>
                      </span>
                    </div>
                    <TokenBar stats={tok} />
                    <TokenBuckets stats={tok} />
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
