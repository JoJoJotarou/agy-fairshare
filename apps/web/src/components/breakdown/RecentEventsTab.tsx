import { AlertCircle, History, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { formatEventTimestamp } from '@/components/breakdown/rangeUtils';
import {
  ActionIconButton,
  EmptyStateCard,
  InfoTip,
  MultiplierBadge,
  SimpleSelect,
  UserAvatar,
} from '@/components/shared/AppPrimitives';
import {
  ClientSourceIcon,
  ModelBrandIcon,
  OsPlatformIcon,
  PoolBrandIcon,
} from '@/components/shared/BrandIcons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useNowTick } from '@/hooks/useHubData';
import { cn } from '@/lib/utils';
import type { BreakdownRange, ClientApp, PoolId, RecentEventItem } from '@/types';
import { CLIENT_APP_LABELS, formatRelativeTime, formatTokens, formatUsd } from '@/utils';

const PAGE_LIMIT = 30;
const ALL_MEMBERS_FILTER = '__all__';

function RecentEventsSkeleton() {
  return (
    <div
      className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-background"
      aria-busy="true"
      aria-label="正在加载最近调用记录"
    >
      {Array.from({ length: 6 }).map((_, idx) => (
        <div key={idx} className="flex items-center justify-between gap-4 px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-3">
            <div className="size-6 rounded-full bg-muted" />
            <div className="flex flex-col gap-1.5">
              <div className="h-3.5 w-36 rounded bg-muted" />
              <div className="h-3 w-24 rounded bg-muted" />
            </div>
          </div>
          <div className="h-4 w-20 rounded bg-muted" />
        </div>
      ))}
    </div>
  );
}

function mergeUniqueEvents(
  prev: RecentEventItem[],
  incoming: RecentEventItem[],
): RecentEventItem[] {
  if (prev.length === 0) return incoming;
  const seen = new Set(prev.map((ev) => ev.event_id));
  const merged = [...prev];
  for (const item of incoming) {
    if (!seen.has(item.event_id)) {
      seen.add(item.event_id);
      merged.push(item);
    }
  }
  return merged;
}

export function RecentEventsTab({
  groupId,
  range,
  groupTimezone,
  members,
  onWindowSpanResolved,
}: {
  groupId: string;
  range: BreakdownRange;
  groupTimezone?: string | null;
  members: Array<{ user_id: string; display_name: string }>;
  onWindowSpanResolved?: (span: { windowStart: string; windowEnd: string } | null) => void;
}) {
  const [poolFilter, setPoolFilter] = useState<'all' | PoolId>('all');
  const [memberFilter, setMemberFilter] = useState<string>(ALL_MEMBERS_FILTER);
  const [extraMembers, setExtraMembers] = useState<Record<string, string>>({});
  const [events, setEvents] = useState<RecentEventItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const nowMs = useNowTick();

  const spanCallbackRef = useRef(onWindowSpanResolved);
  spanCallbackRef.current = onWindowSpanResolved;
  const requestSeqRef = useRef(0);
  const prevGroupIdRef = useRef(groupId);

  // Clear discovered historical members and reset member filter when switching groups
  useEffect(() => {
    if (prevGroupIdRef.current !== groupId) {
      prevGroupIdRef.current = groupId;
      setExtraMembers({});
      setMemberFilter(ALL_MEMBERS_FILTER);
    }
  }, [groupId]);

  const memberOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of members) {
      map.set(m.user_id, m.display_name);
    }
    for (const [uid, label] of Object.entries(extraMembers)) {
      if (!map.has(uid)) {
        map.set(uid, label);
      }
    }
    for (const ev of events) {
      if (!map.has(ev.user_id)) {
        map.set(ev.user_id, ev.display_name || ev.user_id);
      }
    }
    return [
      { value: ALL_MEMBERS_FILTER, label: '全部成员' },
      ...Array.from(map.entries()).map(([value, label]) => ({ value, label })),
    ];
  }, [members, extraMembers, events]);

  // Keep reset guard consistent with selectable memberOptions
  useEffect(() => {
    if (
      memberFilter !== ALL_MEMBERS_FILTER &&
      members.length > 0 &&
      !memberOptions.some((opt) => opt.value === memberFilter)
    ) {
      setMemberFilter(ALL_MEMBERS_FILTER);
    }
  }, [members.length, memberOptions, memberFilter]);

  useEffect(() => {
    const seq = ++requestSeqRef.current;
    let cancelled = false;

    setLoading(true);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);
    spanCallbackRef.current?.(null);

    (async () => {
      try {
        const res = await hubApi.getRecentEvents({
          groupId,
          range,
          limit: PAGE_LIMIT,
          poolId: poolFilter === 'all' ? undefined : poolFilter,
          userId: memberFilter === ALL_MEMBERS_FILTER ? undefined : memberFilter,
        });
        if (cancelled || requestSeqRef.current !== seq) return;
        setEvents(res.events);
        setExtraMembers((prev) => {
          let next: Record<string, string> | null = null;
          for (const ev of res.events) {
            const label = ev.display_name || ev.user_id;
            if (prev[ev.user_id] !== label) {
              next ??= { ...prev };
              next[ev.user_id] = label;
            }
          }
          return next ?? prev;
        });
        setNextCursor(res.next_cursor);
        setHasMore(res.has_more);
        spanCallbackRef.current?.({ windowStart: res.window_start, windowEnd: res.window_end });
      } catch (err) {
        if (cancelled || requestSeqRef.current !== seq) return;
        setEvents([]);
        setNextCursor(null);
        setHasMore(false);
        spanCallbackRef.current?.(null);
        setError(err instanceof ApiError ? err.message : '加载最近调用记录失败');
      } finally {
        if (!cancelled && requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [groupId, range, poolFilter, memberFilter, reloadSeq]);

  async function handleLoadMore() {
    if (!hasMore || !nextCursor || loadingMore || loading) return;
    const seq = requestSeqRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await hubApi.getRecentEvents({
        groupId,
        range,
        limit: PAGE_LIMIT,
        cursor: nextCursor,
        poolId: poolFilter === 'all' ? undefined : poolFilter,
        userId: memberFilter === ALL_MEMBERS_FILTER ? undefined : memberFilter,
      });
      if (requestSeqRef.current !== seq) return;
      setEvents((prev) => mergeUniqueEvents(prev, res.events));
      setExtraMembers((prev) => {
        let next: Record<string, string> | null = null;
        for (const ev of res.events) {
          const label = ev.display_name || ev.user_id;
          if (prev[ev.user_id] !== label) {
            next ??= { ...prev };
            next[ev.user_id] = label;
          }
        }
        return next ?? prev;
      });
      setNextCursor(res.next_cursor);
      setHasMore(res.has_more);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setLoadMoreError(err instanceof ApiError ? err.message : '加载更多调用记录失败');
    } finally {
      if (requestSeqRef.current === seq) {
        setLoadingMore(false);
      }
    }
  }

  const hasFilters = poolFilter !== 'all' || memberFilter !== ALL_MEMBERS_FILTER;

  return (
    <div className="flex flex-col gap-4">
      {/* Compact Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={poolFilter} onValueChange={(v) => setPoolFilter(v as 'all' | PoolId)}>
          <TabsList
            tone={poolFilter === 'all' ? 'default' : poolFilter}
            aria-label="按池筛选最近调用"
          >
            <TabsTrigger value="all">全部池</TabsTrigger>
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

        <div className="flex items-center gap-2">
          <SimpleSelect
            variant="compact"
            ariaLabel="按成员筛选最近调用"
            value={memberFilter}
            options={memberOptions}
            onValueChange={setMemberFilter}
          />
          <ActionIconButton
            label="刷新最近调用"
            disabled={loading}
            onClick={() => setReloadSeq((s) => s + 1)}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden="true" />
          </ActionIconButton>
        </div>
      </div>

      {/* Content States */}
      {loading ? (
        <RecentEventsSkeleton />
      ) : error ? (
        <EmptyStateCard
          icon={<AlertCircle className="size-5 text-destructive" aria-hidden="true" />}
          title="最近调用加载失败"
          description={error}
          action={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setReloadSeq((s) => s + 1)}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              重新加载
            </Button>
          }
        />
      ) : events.length === 0 ? (
        <EmptyStateCard
          icon={<History className="size-5" aria-hidden="true" />}
          title="当前时间范围内暂无调用记录"
          description={
            hasFilters
              ? '当前池或成员筛选条件下没有调用记录，可尝试放宽筛选条件或切换时间范围。'
              : '设备同步日志后，每次模型调用的时间、Token 构成与计额金额都会实时显示在这里。'
          }
          action={
            hasFilters && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setPoolFilter('all');
                  setMemberFilter(ALL_MEMBERS_FILTER);
                }}
              >
                清除筛选
              </Button>
            )
          }
        />
      ) : (
        <>
          {/* Desktop Table */}
          <div className="hidden overflow-x-auto rounded-2xl border border-border bg-background md:block">
            <table className="tnum w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/60 text-xs font-medium text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">时间</th>
                  <th className="px-4 py-2.5 font-medium">成员</th>
                  <th className="px-4 py-2.5 font-medium">模型</th>
                  <th className="px-4 py-2.5 text-right font-medium">
                    <span className="inline-flex items-center justify-end gap-1">
                      <span>Token（入 / 缓读 / 出）</span>
                      <InfoTip
                        content="依次显示：未缓存输入 / 缓存读取 / 输出 Token 数量；若存在缓存写入会在下方补充提示。"
                        label="Token 列说明"
                        align="right"
                      />
                    </span>
                  </th>
                  <th className="px-4 py-2.5 text-right font-medium">计额消耗</th>
                  <th className="px-4 py-2.5 font-medium">来源端</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {events.map((ev) => {
                  const hasMult = ev.quota_multiplier !== 1;
                  const clientLabel =
                    CLIENT_APP_LABELS[ev.client_app as ClientApp] || ev.client_app;
                  return (
                    <tr key={ev.event_id} className="transition-colors hover:bg-muted/40">
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="font-medium text-foreground">
                          {formatEventTimestamp(ev.event_ts, groupTimezone)}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {formatRelativeTime(ev.event_ts, nowMs)}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <UserAvatar name={ev.display_name} size="sm" />
                          <span className="max-w-30 truncate font-medium text-foreground">
                            {ev.display_name}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <ModelBrandIcon modelId={ev.model} className="size-4" />
                          <span className="mono text-foreground">{ev.model}</span>
                          {hasMult && (
                            <MultiplierBadge multiplier={ev.quota_multiplier} size="xs" />
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="text-foreground">
                          {formatTokens(ev.input_tokens)} / {formatTokens(ev.cache_read_tokens)} /{' '}
                          {formatTokens(ev.output_tokens)}
                        </div>
                        {ev.cache_creation_tokens > 0 && (
                          <div className="text-xs text-muted-foreground">
                            +写 {formatTokens(ev.cache_creation_tokens)}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="font-semibold text-foreground">
                          {formatUsd(ev.quota_usd)}
                        </div>
                        {hasMult && (
                          <div className="text-xs text-muted-foreground">
                            API {formatUsd(ev.api_usd)}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 text-muted-foreground">
                          <ClientSourceIcon
                            source={ev.client_app}
                            className="size-3.5 text-muted-foreground"
                          />
                          <span>{clientLabel}</span>
                        </div>
                        <div className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                          <OsPlatformIcon os={ev.os} className="size-3" />
                          <span>{ev.os}</span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Card List (390px friendly) */}
          <div className="tnum divide-y divide-border overflow-hidden rounded-2xl border border-border bg-background md:hidden">
            {events.map((ev) => {
              const hasMult = ev.quota_multiplier !== 1;
              const clientLabel = CLIENT_APP_LABELS[ev.client_app as ClientApp] || ev.client_app;
              return (
                <div key={ev.event_id} className="flex flex-col gap-2 px-4 py-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <UserAvatar name={ev.display_name} size="sm" />
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-foreground">
                          {ev.display_name}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {formatEventTimestamp(ev.event_ts, groupTimezone)} ·{' '}
                          {formatRelativeTime(ev.event_ts, nowMs)}
                        </div>
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="text-sm font-semibold text-foreground">
                        {formatUsd(ev.quota_usd)}
                      </div>
                      {hasMult && (
                        <div className="text-xs text-muted-foreground">
                          API {formatUsd(ev.api_usd)}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <ModelBrandIcon modelId={ev.model} className="size-3.5" />
                    <span className="mono text-xs font-medium text-foreground">{ev.model}</span>
                    {hasMult && <MultiplierBadge multiplier={ev.quota_multiplier} size="xs" />}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      入 {formatTokens(ev.input_tokens)} · 缓读 {formatTokens(ev.cache_read_tokens)}{' '}
                      · 出 {formatTokens(ev.output_tokens)}
                      {ev.cache_creation_tokens > 0
                        ? ` · 写 ${formatTokens(ev.cache_creation_tokens)}`
                        : ''}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Badge variant="muted" size="xs">
                        <ClientSourceIcon source={ev.client_app} className="size-3" />
                        <span>{clientLabel}</span>
                      </Badge>
                      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                        <OsPlatformIcon os={ev.os} className="size-3" />
                        <span>{ev.os}</span>
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Cursor Pagination */}
          {loadMoreError && (
            <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-destructive">
              <span>{loadMoreError}</span>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => void handleLoadMore()}
              >
                重试
              </Button>
            </div>
          )}

          {hasMore && nextCursor && (
            <div className="flex justify-center pt-1">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                <RefreshCw
                  className={cn('size-3.5', loadingMore && 'animate-spin')}
                  aria-hidden="true"
                />
                {loadingMore ? '加载中…' : '加载更多'}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
