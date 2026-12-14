import { AlertCircle, History, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { clientAppLabel } from '@/components/breakdown/clientAppLabels';
import { MultiSelectDropdown } from '@/components/breakdown/MultiSelectDropdown';
import { formatEventTimestamp } from '@/components/breakdown/rangeUtils';
import {
  ActionIconButton,
  EmptyStateCard,
  InfoTip,
  MultiplierBadge,
  UserAvatar,
} from '@/components/shared/AppPrimitives';
import { ClientSourceIcon, ModelBrandIcon, OsPlatformIcon } from '@/components/shared/BrandIcons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useNowTick } from '@/hooks/useHubData';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import {
  getFreshRecentEventsCacheEntry,
  getRecentEventsCacheEntry,
  type RecentEventsCacheEntry,
  setRecentEventsCacheEntry,
} from '@/lib/recentEventsCache';
import { cn } from '@/lib/utils';
import type { BreakdownMode, PoolId, RecentEventItem } from '@/types';
import { formatRelativeTime, formatTokens, formatUsd } from '@/utils';

const PAGE_LIMIT = 30;
const FOCUS_RELOAD_THROTTLE_MS = 30_000;
const MAX_MULTI_MEMBER_PAGES = 5;

function RecentEventsSkeleton() {
  const { t } = useI18n();
  return (
    <div
      className="flex flex-col gap-1.5 rounded-2xl bg-card p-4"
      aria-busy="true"
      aria-label={t('events.loadingAria')}
    >
      {Array.from({ length: 6 }).map((_, idx) => (
        <div
          key={idx}
          className="flex items-center justify-between gap-4 rounded-xl bg-background/60 px-4 py-3 dark:bg-background/35"
        >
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
  cycle,
  mode = 'cycle',
  poolFilter,
  onPoolFilterChange,
  memberOptions,
  selectedMembers,
  onSelectedMembersChange,
  onWindowSpanResolved,
}: {
  groupId: string;
  cycle: number;
  mode?: BreakdownMode;
  poolFilter: 'all' | PoolId;
  onPoolFilterChange: (pool: 'all' | PoolId) => void;
  memberOptions: Array<{ value: string; label: string }>;
  selectedMembers: string[];
  onSelectedMembersChange: (next: string[]) => void;
  onWindowSpanResolved?: (span: { windowStart: string; windowEnd: string } | null) => void;
}) {
  const singleUserId = selectedMembers.length === 1 ? selectedMembers[0] : undefined;
  const selectedMembersKey = selectedMembers.join(',');
  const cacheKey = `${groupId}|${mode}|${cycle}|${poolFilter}|${selectedMembersKey}`;
  const multiMemberSet = useMemo(
    () => (selectedMembers.length > 1 ? new Set(selectedMembers) : null),
    [selectedMembersKey],
  );

  const [initialCache] = useState<RecentEventsCacheEntry | null>(() =>
    getFreshRecentEventsCacheEntry(cacheKey, cycle),
  );
  const [events, setEvents] = useState<RecentEventItem[]>(() => initialCache?.events ?? []);
  const [nextCursor, setNextCursor] = useState<string | null>(
    () => initialCache?.nextCursor ?? null,
  );
  const [hasMore, setHasMore] = useState(() => initialCache?.hasMore ?? false);
  const [loading, setLoading] = useState(() => !initialCache);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<{ raw?: string } | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<{ raw?: string } | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const nowMs = useNowTick();
  const { locale, t } = useI18n();
  const effectiveTimezone = useOptionalUserPreferences()?.effectiveTimezone;

  const spanCallbackRef = useRef(onWindowSpanResolved);
  spanCallbackRef.current = onWindowSpanResolved;
  const requestSeqRef = useRef(0);
  const isPaginatedRef = useRef(false);
  const lastFocusReloadRef = useRef(initialCache ? initialCache.fetchedAt : Date.now());
  const handledReloadSeqRef = useRef(0);
  const windowSpanRef = useRef<{ windowStart: string; windowEnd: string } | null>(
    initialCache?.windowSpan ?? null,
  );
  const eventsRef = useRef(events);
  eventsRef.current = events;

  // Auto-refresh page 1 when returning to tab/window (throttled 30s, current cycle only)
  useEffect(() => {
    if (typeof window === 'undefined' || cycle !== 0) return;

    const triggerIfEligible = () => {
      if (document.visibilityState !== 'visible') return;
      if (isPaginatedRef.current) return;
      const now = Date.now();
      if (now - lastFocusReloadRef.current < FOCUS_RELOAD_THROTTLE_MS) return;
      lastFocusReloadRef.current = now;
      setReloadSeq((s) => s + 1);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerIfEligible();
      }
    };

    window.addEventListener('focus', triggerIfEligible);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', triggerIfEligible);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [cycle]);

  useEffect(() => {
    const seq = ++requestSeqRef.current;
    let cancelled = false;
    isPaginatedRef.current = false;

    const isExplicitReload = reloadSeq > handledReloadSeqRef.current;
    if (!isExplicitReload) {
      const cached = getFreshRecentEventsCacheEntry(cacheKey, cycle);
      if (cached) {
        lastFocusReloadRef.current = cached.fetchedAt;
        windowSpanRef.current = cached.windowSpan;
        setEvents(cached.events);
        setNextCursor(cached.nextCursor);
        setHasMore(cached.hasMore);
        setLoading(false);
        setLoadingMore(false);
        setError(null);
        setLoadMoreError(null);
        spanCallbackRef.current?.(cached.windowSpan);
        return;
      }
    }

    lastFocusReloadRef.current = Date.now();
    windowSpanRef.current = null;
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);
    spanCallbackRef.current?.(null);

    (async () => {
      try {
        let collected: RecentEventItem[] = [];
        let cursor: string | null = null;
        let more = false;
        let resolvedSpan: { windowStart: string; windowEnd: string } | null = null;
        let pages = 0;

        while (true) {
          const res = await hubApi.getRecentEvents({
            groupId,
            cycle,
            mode,
            limit: PAGE_LIMIT,
            cursor: cursor ?? undefined,
            poolId: poolFilter === 'all' ? undefined : poolFilter,
            userId: singleUserId,
          });
          if (cancelled || requestSeqRef.current !== seq) return;
          pages += 1;
          resolvedSpan ??= { windowStart: res.window_start, windowEnd: res.window_end };
          const filteredBatch = multiMemberSet
            ? res.events.filter((ev) => multiMemberSet.has(ev.user_id))
            : res.events;
          collected = mergeUniqueEvents(collected, filteredBatch);
          cursor = res.next_cursor;
          more = res.has_more;
          const shouldContinue =
            more &&
            Boolean(cursor) &&
            pages < MAX_MULTI_MEMBER_PAGES &&
            (multiMemberSet ? collected.length < PAGE_LIMIT : collected.length === 0);
          if (!shouldContinue) {
            break;
          }
        }

        if (cancelled || requestSeqRef.current !== seq) return;
        const fetchedAt = Date.now();
        lastFocusReloadRef.current = fetchedAt;
        windowSpanRef.current = resolvedSpan;
        setRecentEventsCacheEntry(cacheKey, {
          events: collected,
          nextCursor: cursor,
          hasMore: more,
          windowSpan: resolvedSpan,
          fetchedAt,
        });
        setEvents(collected);
        setNextCursor(cursor);
        setHasMore(more);
        if (resolvedSpan) {
          spanCallbackRef.current?.(resolvedSpan);
        }
      } catch (err) {
        if (cancelled || requestSeqRef.current !== seq) return;
        setEvents([]);
        setNextCursor(null);
        setHasMore(false);
        windowSpanRef.current = null;
        spanCallbackRef.current?.(null);
        setError(err instanceof ApiError && err.message ? { raw: err.message } : {});
      } finally {
        if (!cancelled && requestSeqRef.current === seq) {
          handledReloadSeqRef.current = reloadSeq;
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [cacheKey, groupId, cycle, mode, poolFilter, singleUserId, multiMemberSet, reloadSeq]);

  async function handleLoadMore() {
    if (!hasMore || !nextCursor || loadingMore || loading) return;
    const seq = requestSeqRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      let incoming: RecentEventItem[] = [];
      let cursor: string | null = nextCursor;
      let more: boolean = hasMore;
      let pages = 0;

      while (true) {
        const res = await hubApi.getRecentEvents({
          groupId,
          cycle,
          mode,
          limit: PAGE_LIMIT,
          cursor: cursor ?? undefined,
          poolId: poolFilter === 'all' ? undefined : poolFilter,
          userId: singleUserId,
        });
        if (requestSeqRef.current !== seq) return;
        pages += 1;
        const filteredBatch = multiMemberSet
          ? res.events.filter((ev) => multiMemberSet.has(ev.user_id))
          : res.events;
        incoming = mergeUniqueEvents(incoming, filteredBatch);
        cursor = res.next_cursor;
        more = res.has_more;
        if (incoming.length > 0 || !more || !cursor || pages >= MAX_MULTI_MEMBER_PAGES) {
          break;
        }
      }

      if (requestSeqRef.current !== seq) return;
      isPaginatedRef.current = true;
      const merged = mergeUniqueEvents(eventsRef.current, incoming);
      const existingEntry = getRecentEventsCacheEntry(cacheKey);
      setRecentEventsCacheEntry(cacheKey, {
        events: merged,
        nextCursor: cursor,
        hasMore: more,
        windowSpan: windowSpanRef.current,
        fetchedAt: existingEntry?.fetchedAt ?? lastFocusReloadRef.current,
      });
      setEvents(merged);
      setNextCursor(cursor);
      setHasMore(more);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setLoadMoreError(err instanceof ApiError && err.message ? { raw: err.message } : {});
    } finally {
      if (requestSeqRef.current === seq) {
        setLoadingMore(false);
      }
    }
  }

  const hasFilters = poolFilter !== 'all' || selectedMembers.length > 0;
  const memberNameById = useMemo(
    () => new Map(memberOptions.map((m) => [m.value, m.label])),
    [memberOptions],
  );

  return (
    <section className="flex flex-col gap-3 rounded-2xl bg-card p-4 sm:p-5">
      {/* Table Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <h2 className="text-sm font-semibold text-foreground">{t('events.table.title')}</h2>

        <div className="flex flex-wrap items-center gap-2">
          <MultiSelectDropdown
            surface="card"
            label={t('breakdown.filter.member')}
            allLabel={t('breakdown.filter.allMembers')}
            options={memberOptions}
            selected={selectedMembers}
            onChange={onSelectedMembersChange}
            renderIcon={(uid) => <UserAvatar name={memberNameById.get(uid) || uid} size="xs" />}
          />
          {hasFilters && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                onPoolFilterChange('all');
                onSelectedMembersChange([]);
              }}
            >
              {t('breakdown.empty.clearFilters')}
            </Button>
          )}
          <ActionIconButton
            label={t('events.refresh')}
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
          title={t('events.error.title')}
          description={error.raw || t('events.error.load')}
          action={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setReloadSeq((s) => s + 1)}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              {t('action.retry')}
            </Button>
          }
          className="rounded-xl bg-background/70 dark:bg-background/40"
        />
      ) : events.length === 0 ? (
        <EmptyStateCard
          icon={<History className="size-5" aria-hidden="true" />}
          title={t('events.empty.title')}
          description={
            hasFilters ? t('events.empty.filteredDescription') : t('events.empty.description')
          }
          action={
            (hasFilters || (hasMore && nextCursor) || loadMoreError) && (
              <div className="flex flex-col items-center gap-2">
                {loadMoreError && (
                  <p className="text-xs text-destructive" role="alert">
                    {loadMoreError.raw || t('events.error.loadMore')}
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {hasMore && nextCursor && (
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
                      {loadingMore
                        ? t('ui.loading')
                        : loadMoreError
                          ? t('events.retryMore')
                          : t('events.loadMore')}
                    </Button>
                  )}
                  {hasFilters && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        onPoolFilterChange('all');
                        onSelectedMembersChange([]);
                      }}
                    >
                      {t('breakdown.empty.clearFilters')}
                    </Button>
                  )}
                </div>
              </div>
            )
          }
          className="rounded-xl bg-background/70 dark:bg-background/40"
        />
      ) : (
        <>
          {/* Desktop Borderless Mobbin Table */}
          <div
            tabIndex={0}
            role="region"
            aria-label={t('events.table.regionAria')}
            className="hidden overflow-x-auto rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:block"
          >
            <table className="tnum w-full border-collapse text-left text-sm">
              <thead>
                <tr className="text-xs font-medium text-muted-foreground">
                  <th className="px-3 py-2 font-medium">{t('events.table.time')}</th>
                  <th className="px-3 py-2 font-medium">{t('breakdown.table.member')}</th>
                  <th className="px-3 py-2 font-medium">{t('breakdown.table.model')}</th>
                  <th className="px-3 py-2 text-right font-medium">
                    <span className="inline-flex items-center justify-end gap-1">
                      <span>{t('events.table.tokens')}</span>
                      <InfoTip
                        content={t('events.table.tokensTip')}
                        label={t('events.table.tokensTipLabel')}
                        align="right"
                      />
                    </span>
                  </th>
                  <th className="px-3 py-2 text-right font-medium">{t('breakdown.table.quota')}</th>
                  <th className="px-3 py-2 font-medium">{t('events.table.source')}</th>
                </tr>
              </thead>
              <tbody>
                {events.map((ev) => {
                  const hasMult = ev.quota_multiplier !== 1;
                  const clientLabel = clientAppLabel(t, ev.client_app);
                  return (
                    <tr key={ev.event_id} className="transition-colors hover:bg-secondary/65">
                      <td className="px-3 py-2.5 whitespace-nowrap first:rounded-l-xl">
                        <div className="font-medium text-foreground">
                          {formatEventTimestamp(ev.event_ts, effectiveTimezone)}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {formatRelativeTime(ev.event_ts, nowMs, locale)}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2">
                          <UserAvatar name={ev.display_name} size="sm" />
                          <span className="max-w-30 truncate font-medium text-foreground">
                            {ev.display_name}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2">
                          <ModelBrandIcon modelId={ev.model} className="size-4" />
                          <span className="mono text-foreground">{ev.model}</span>
                          {hasMult && (
                            <MultiplierBadge multiplier={ev.quota_multiplier} size="xs" />
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <div className="text-foreground">
                          {formatTokens(ev.input_tokens)} / {formatTokens(ev.cache_read_tokens)} /{' '}
                          {formatTokens(ev.output_tokens)}
                        </div>
                        {ev.cache_creation_tokens > 0 && (
                          <div className="text-xs text-muted-foreground">
                            {t('events.table.cacheWrite', {
                              tokens: formatTokens(ev.cache_creation_tokens),
                            })}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <div className="font-semibold text-foreground">
                          {formatUsd(ev.quota_usd)}
                        </div>
                        {hasMult && (
                          <div className="text-xs text-muted-foreground">
                            API {formatUsd(ev.api_usd)}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap last:rounded-r-xl">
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

          {/* Mobile Borderless Card List (390px friendly) */}
          <div className="tnum flex flex-col gap-1.5 md:hidden">
            {events.map((ev) => {
              const hasMult = ev.quota_multiplier !== 1;
              const clientLabel = clientAppLabel(t, ev.client_app);
              return (
                <div
                  key={ev.event_id}
                  className="flex flex-col gap-2 rounded-xl bg-background/80 p-3.5 dark:bg-background/45"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <UserAvatar name={ev.display_name} size="sm" />
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-foreground">
                          {ev.display_name}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {formatEventTimestamp(ev.event_ts, effectiveTimezone)} ·{' '}
                          {formatRelativeTime(ev.event_ts, nowMs, locale)}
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
                      {ev.cache_creation_tokens > 0
                        ? t('events.mobileTokensWithWrite', {
                            input: formatTokens(ev.input_tokens),
                            cache: formatTokens(ev.cache_read_tokens),
                            output: formatTokens(ev.output_tokens),
                            write: formatTokens(ev.cache_creation_tokens),
                          })
                        : t('events.mobileTokens', {
                            input: formatTokens(ev.input_tokens),
                            cache: formatTokens(ev.cache_read_tokens),
                            output: formatTokens(ev.output_tokens),
                          })}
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
              <span>{loadMoreError.raw || t('events.error.loadMore')}</span>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => void handleLoadMore()}
              >
                {t('events.retryMore')}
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
                {loadingMore ? t('ui.loading') : t('events.loadMore')}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
