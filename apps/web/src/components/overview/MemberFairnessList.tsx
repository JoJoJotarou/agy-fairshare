import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import {
  formatSharePct,
  memberStatusLabel,
  rowStatusLabel,
  toneTextClass,
} from '@/components/overview/overviewHelpers';
import { InfoTip, UserAvatar } from '@/components/shared/AppPrimitives';
import {
  cacheHitPct,
  sumTokens,
  TokenBar,
  TokenBuckets,
  ZERO_TOKENS,
} from '@/components/shared/TokenStats';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { FamilyMemberPoolRow, WindowType } from '@/types';
import { formatRelativeTime, formatTokens, formatUsd } from '@/utils';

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
  const { locale, t } = useI18n();

  return (
    <section className="mt-2">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h2 className="text-sm font-semibold text-foreground">{t('overview.fairness.title')}</h2>
          <InfoTip content={t('overview.fairness.tip')} label={t('overview.fairness.tipLabel')} />
        </div>
        <span className="text-xs text-muted-foreground">{t('overview.fairness.expandHint')}</span>
      </div>

      <div className="flex flex-col gap-1 rounded-2xl bg-card p-2">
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
          const isPoolExhausted =
            snap.remaining_reason === 'pool_squeezed' && snap.user_remaining_quota_usd <= 1e-6;
          const fillColor =
            snap.status === 'OVER_100' ||
            snap.status === 'OVER_REPEAT' ||
            snap.remaining_reason === 'personal_7d_exhausted' ||
            isPoolExhausted
              ? 'var(--destructive)'
              : snap.remaining_reason === 'tail_borrow'
                ? 'var(--tail)'
                : snap.status === 'WARN_80' || snap.status === 'WARN_95'
                  ? 'var(--warning)'
                  : 'var(--foreground)';

          const st = rowStatusLabel(t, snap.status, snap.remaining_reason, isPoolExhausted);
          const isRowPaused =
            snap.remaining_reason === 'paused_or_zero_weight' || snap.status === 'N_A';
          const tok = snap.tokens ?? ZERO_TOKENS;
          const tokTotal = sumTokens(tok);
          const hit = cacheHitPct(tok);

          return (
            <div
              key={row.user_id}
              className={cn(
                'rounded-xl transition-colors',
                isOpen && 'bg-background/85 dark:bg-background/45',
              )}
            >
              <Button
                type="button"
                variant={isOpen ? 'list-row-active' : 'list-row'}
                size="row"
                aria-expanded={isOpen}
                onClick={() =>
                  setExpandedUserId((cur) => (cur === row.user_id ? null : row.user_id))
                }
                className="grid grid-cols-1 items-center gap-3 md:grid-cols-[148px_minmax(140px,1fr)_176px_104px_16px] md:gap-4 lg:grid-cols-[168px_minmax(180px,1fr)_192px_120px_16px] lg:gap-5"
              >
                {/* Person */}
                <div className="flex min-w-0 items-center gap-3">
                  <UserAvatar name={row.display_name} statusTone={avatarTone} />
                  <div className="min-w-0">
                    <div className="flex min-w-0 items-center text-sm font-semibold text-foreground">
                      <span className="truncate">{row.display_name}</span>
                      {isMe && (
                        <span className="shrink-0 whitespace-pre text-xs font-normal text-muted-foreground">
                          {t('overview.fairness.me')}
                        </span>
                      )}
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {row.member_status !== 'active'
                        ? memberStatusLabel(t, row.member_status)
                        : formatRelativeTime(flushed, nowMs, locale)}
                    </span>
                  </div>
                </div>

                {/* Bullet Track */}
                <div className="min-w-0">
                  <div className="relative h-2 w-full rounded-full bg-secondary">
                    <div
                      className="h-full rounded-full transition-[width] duration-300 motion-reduce:transition-none"
                      style={{ width: `${fillW}%`, background: fillColor }}
                    />
                    {snap.user_fair_share_pct > 0 && (
                      <div
                        className="absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground/55"
                        style={{ left: `${fairX}%` }}
                        aria-label={t('overview.fairness.fairLineAria', {
                          pct: formatSharePct(snap.user_fair_share_pct),
                        })}
                      />
                    )}
                  </div>
                  <div className="tnum mt-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {isRowPaused
                        ? t('overview.hero.pausedPoolPct', {
                            pct: snap.user_pool_pct.toFixed(1),
                          })
                        : snap.user_share_progress_pct !== null
                          ? t('overview.hero.usedPoolPct', {
                              used: snap.user_share_progress_pct.toFixed(1),
                              pool: snap.user_pool_pct.toFixed(1),
                            })
                          : t('overview.fairness.noDataPoolPct', {
                              pct: snap.user_pool_pct.toFixed(1),
                            })}
                    </span>
                    <span>
                      {isRowPaused
                        ? t('overview.fairness.notParticipating')
                        : t('overview.fairness.sharePct', {
                            pct: formatSharePct(snap.user_fair_share_pct),
                          })}
                    </span>
                  </div>
                </div>

                {/* Spent & Remaining */}
                <div className="tnum flex items-center justify-between gap-4 md:contents">
                  <div className="flex flex-col md:items-end md:text-right">
                    <span className="text-sm font-medium whitespace-nowrap text-foreground">
                      {t('overview.fairness.usedUsd', { usd: formatUsd(snap.user_quota_usd) })}
                    </span>
                    <span className="text-xs whitespace-nowrap text-muted-foreground">
                      {tokTotal > 0
                        ? hit !== null
                          ? t('overview.fairness.tokCache', {
                              tokens: formatTokens(tokTotal),
                              hit: hit.toFixed(1),
                            })
                          : t('overview.fairness.tokOnly', { tokens: formatTokens(tokTotal) })
                        : t('overview.fairness.noUsage')}
                    </span>
                  </div>

                  <div className="flex items-center gap-3 md:contents">
                    <div className="flex flex-col items-end text-right">
                      <span className="text-sm font-semibold whitespace-nowrap text-foreground">
                        {t('overview.fairness.leftUsd', {
                          usd: formatUsd(snap.user_remaining_quota_usd),
                        })}
                      </span>
                      <span
                        className={cn(
                          'text-xs font-medium whitespace-nowrap',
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
                  <div className="tnum mx-2 mb-2 flex flex-col gap-3 rounded-xl bg-secondary/55 px-4 py-3.5 sm:px-5 dark:bg-secondary/75">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>
                        {t('overview.fairness.drawerTitle')}{' '}
                        <strong className="font-semibold text-foreground">
                          {formatTokens(tokTotal)}
                        </strong>
                        {hit !== null && (
                          <>
                            {' · '}
                            {t('overview.fairness.cacheHitLabel')}{' '}
                            <strong className="font-semibold text-foreground">
                              {hit.toFixed(1)}%
                            </strong>
                          </>
                        )}
                      </span>
                      <span>
                        {t('overview.fairness.apiEstimate')}{' '}
                        <strong className="font-semibold text-foreground">
                          ~{formatUsd(snap.user_api_usd)}
                        </strong>{' '}
                        {' · '}
                        {t('overview.fairness.quotaSpent')}{' '}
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
