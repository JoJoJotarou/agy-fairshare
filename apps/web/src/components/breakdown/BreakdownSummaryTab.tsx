import { AlertCircle, AlertTriangle, FilterX, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { clientAppLabel, clientAppOptions } from '@/components/breakdown/clientAppLabels';
import { MultiSelectDropdown } from '@/components/breakdown/MultiSelectDropdown';
import {
  buildCycleDaySlots,
  computeCycleDeltaWithPace,
  computePctDelta,
  computePpDelta,
  formatCycleDurationCompact,
  formatCycleLabel,
  formatSlotWindow,
  type PctDelta,
  type PpDelta,
  resolveActivePoolCycleMeta,
} from '@/components/breakdown/rangeUtils';
import { formatSharePct, resolveShareProgressTone } from '@/components/overview/overviewHelpers';
import {
  EmptyStateCard,
  InfoTip,
  MultiplierBadge,
  UserAvatar,
} from '@/components/shared/AppPrimitives';
import { ClientSourceIcon, ModelBrandIcon } from '@/components/shared/BrandIcons';
import { cacheHitPct, SEG_COLORS, sumTokens } from '@/components/shared/TokenStats';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import { extractUnpricedModels, type UnpricedModelSummary } from '@/lib/modelRatesHelpers';
import { cn } from '@/lib/utils';
import type {
  BreakdownItem,
  BreakdownMode,
  BreakdownResponse,
  ClientApp,
  PoolId,
  PoolSnapshot,
  TokenStats,
} from '@/types';
import { formatTokens, formatUsd } from '@/utils';

interface AggregatedMetrics {
  quotaUsd: number;
  apiUsd: number;
  callCount: number;
  tokens: TokenStats;
  totalTokens: number;
  cacheHit: number | null;
}

function aggregateItems(list: readonly BreakdownItem[]): AggregatedMetrics {
  let quotaUsd = 0;
  let apiUsd = 0;
  let callCount = 0;
  const tokens: TokenStats = {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  };
  for (const i of list) {
    quotaUsd += i.quota_usd;
    apiUsd += i.api_usd;
    callCount += i.step_count;
    tokens.input_tokens += i.input_tokens;
    tokens.cache_read_tokens += i.cache_read_tokens;
    tokens.cache_creation_tokens += i.cache_creation_tokens;
    tokens.output_tokens += i.output_tokens;
  }
  return {
    quotaUsd,
    apiUsd,
    callCount,
    tokens,
    totalTokens: sumTokens(tokens),
    cacheHit: cacheHitPct(tokens),
  };
}

function PctDeltaBadge({
  delta,
  semantic,
  tooltip,
}: {
  delta: PctDelta;
  semantic: 'spend' | 'neutral';
  tooltip: string;
}) {
  const { t } = useI18n();
  if (delta.kind === 'none') return null;

  let label: string;
  let variant: 'delta-success' | 'delta-warning' | 'delta-muted' | 'delta-info' = 'delta-muted';

  if (delta.kind === 'new') {
    label = t('breakdown.delta.new');
    variant = 'delta-info';
  } else if (delta.kind === 'flat' || delta.pct === null) {
    label = t('breakdown.delta.flat');
    variant = 'delta-muted';
  } else {
    const arrow = delta.direction === 'up' ? '↑' : '↓';
    const absText = Math.abs(delta.pct).toFixed(1);
    label = `${arrow}${absText}%`;
    if (semantic === 'spend') {
      variant = delta.direction === 'down' ? 'delta-success' : 'delta-warning';
    } else {
      variant = 'delta-muted';
    }
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button type="button" variant={variant} size="badge-xs">
            {label}
          </Button>
        }
      />
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

function PpDeltaBadge({ delta, tooltip }: { delta: PpDelta; tooltip: string }) {
  const { t } = useI18n();
  if (delta.kind === 'none') return null;

  let label: string;
  let variant: 'delta-success' | 'delta-warning' | 'delta-muted' = 'delta-muted';

  if (delta.kind === 'flat' || delta.pp === null) {
    label = t('breakdown.delta.flat');
    variant = 'delta-muted';
  } else {
    const sign = delta.pp > 0 ? '+' : '';
    label = `${sign}${delta.pp.toFixed(1)}pp`;
    variant = delta.direction === 'up' ? 'delta-success' : 'delta-warning';
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button type="button" variant={variant} size="badge-xs">
            {label}
          </Button>
        }
      />
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

export function BreakdownSkeleton() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-5" aria-busy="true" aria-label={t('breakdown.loadingAria')}>
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        <div className="h-28 rounded-2xl bg-card" />
        <div className="h-28 rounded-2xl bg-card" />
        <div className="h-28 rounded-2xl bg-card" />
        <div className="h-28 rounded-2xl bg-card" />
      </div>
      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <div className="h-52 rounded-2xl bg-card" />
        <div className="h-52 rounded-2xl bg-card" />
      </div>
      <div className="h-64 rounded-2xl bg-card" />
    </div>
  );
}

export function BreakdownErrorState({
  error,
  loading,
  cycle,
  mode = 'cycle',
  onRetry,
}: {
  error: unknown;
  loading: boolean;
  cycle: number;
  mode?: BreakdownMode;
  onRetry?: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const errDesc =
    error instanceof Error && error.message
      ? error.message
      : t('breakdown.error.description', { cycle: formatCycleLabel(t, cycle, mode) });
  return (
    <div className="mx-auto max-w-130 py-4">
      <EmptyStateCard
        icon={<AlertCircle className="size-5 text-destructive" aria-hidden="true" />}
        title={t('breakdown.error.title')}
        description={errDesc}
        action={
          onRetry && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading}
              onClick={() => void onRetry()}
            >
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden="true" />
              {loading ? t('ui.loading') : t('action.retry')}
            </Button>
          )
        }
      />
    </div>
  );
}

export function BreakdownSummaryTab({
  breakdown,
  cycle,
  mode,
  breakdownError,
  breakdownLoading = false,
  onRetryBreakdown,
  memberNames,
  memberOptions,
  currentUserId,
  dashboardPools = null,
  poolFilter,
  onPoolFilterChange,
  selectedMembers,
  onSelectedMembersChange,
  unpricedModels,
  onNavigateEditRates,
}: {
  breakdown: BreakdownResponse | null;
  cycle: number;
  mode?: BreakdownMode;
  breakdownError?: unknown;
  breakdownLoading?: boolean;
  onRetryBreakdown?: () => void | Promise<void>;
  memberNames: Record<string, string>;
  memberOptions: Array<{ value: string; label: string }>;
  currentUserId?: string | null;
  dashboardPools?: Record<PoolId, PoolSnapshot> | null;
  poolFilter: 'all' | PoolId;
  onPoolFilterChange: (pool: 'all' | PoolId) => void;
  selectedMembers: string[];
  onSelectedMembersChange: (next: string[]) => void;
  unpricedModels?: UnpricedModelSummary[];
  onNavigateEditRates?: () => void;
}) {
  const effectiveMode: BreakdownMode = breakdown?.mode ?? mode ?? 'cycle';
  const isCalendarMode = effectiveMode === 'calendar';
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [selectedClients, setSelectedClients] = useState<ClientApp[]>([]);
  const [shareDim, setShareDim] = useState<'model' | 'client' | 'member'>('model');
  const { t } = useI18n();
  const effectiveTimezone = useOptionalUserPreferences()?.effectiveTimezone;

  const items = breakdown?.items ?? [];
  const daily = breakdown?.daily ?? [];
  const comparison = breakdown?.comparison ?? null;
  const modelRatesMap = breakdown?.model_rates?.models;
  const resolvedUnpricedModels = useMemo(
    () => unpricedModels ?? extractUnpricedModels(items),
    [unpricedModels, items],
  );
  const totalUnpricedSteps = useMemo(
    () => resolvedUnpricedModels.reduce((sum, item) => sum + item.count, 0),
    [resolvedUnpricedModels],
  );

  const getModelMultiplier = (model: string): number | null => {
    const m = modelRatesMap?.[model]?.quota_multiplier;
    return typeof m === 'number' && Number.isFinite(m) && m !== 1 ? m : null;
  };

  // Scope filter (pool + member) drives KPIs, 7D Daily Trend, and Share Distribution consistently.
  const filterScopeItems = useMemo(() => {
    return (list: readonly BreakdownItem[]) =>
      list.filter((item) => {
        if (poolFilter !== 'all' && item.pool_id !== poolFilter) return false;
        if (selectedMembers.length > 0 && !selectedMembers.includes(item.user_id)) return false;
        return true;
      });
  }, [poolFilter, selectedMembers]);

  const scopeFilteredItems = useMemo(() => filterScopeItems(items), [filterScopeItems, items]);
  const scopeFilteredPrevItems = useMemo(
    () => (comparison ? filterScopeItems(comparison.items) : null),
    [filterScopeItems, comparison],
  );

  // Table-only filters (model + client) strictly refine the Detail Table below without mutating upper charts/KPIs.
  const breakdownModels = useMemo(
    () =>
      Array.from(new Set(scopeFilteredItems.map((i) => i.model)))
        .sort()
        .map((m) => ({ value: m, label: m })),
    [scopeFilteredItems],
  );

  const tableFilteredItems = useMemo(
    () =>
      scopeFilteredItems.filter((item) => {
        if (selectedModels.length > 0 && !selectedModels.includes(item.model)) return false;
        if (selectedClients.length > 0 && !selectedClients.includes(item.client_app)) return false;
        return true;
      }),
    [scopeFilteredItems, selectedModels, selectedClients],
  );

  const currAgg = useMemo(() => aggregateItems(scopeFilteredItems), [scopeFilteredItems]);
  const prevAgg = useMemo(
    () => (scopeFilteredPrevItems ? aggregateItems(scopeFilteredPrevItems) : null),
    [scopeFilteredPrevItems],
  );
  const tableAgg = useMemo(() => aggregateItems(tableFilteredItems), [tableFilteredItems]);

  const activePoolMeta = useMemo(
    () => resolveActivePoolCycleMeta(breakdown, poolFilter),
    [breakdown, poolFilter],
  );
  const elapsedSeconds =
    poolFilter !== 'all' && activePoolMeta
      ? activePoolMeta.elapsed_seconds
      : (breakdown?.elapsed_seconds ?? 0);
  const durationSeconds =
    poolFilter !== 'all' && activePoolMeta
      ? activePoolMeta.duration_seconds
      : (breakdown?.duration_seconds ?? 7 * 86_400);
  const isCurrentTruncated = Boolean(
    activePoolMeta?.is_truncated &&
    (activePoolMeta.end_reason === 'early_reset' || activePoolMeta.end_reason === 'manual_reset'),
  );

  const shareBreakdown = useMemo(() => {
    const map = new Map<string, { label: string; quotaUsd: number; multiplier: number | null }>();
    for (const item of scopeFilteredItems) {
      const key =
        shareDim === 'model' ? item.model : shareDim === 'client' ? item.client_app : item.user_id;
      const label =
        shareDim === 'model'
          ? item.model
          : shareDim === 'client'
            ? clientAppLabel(t, item.client_app)
            : memberNames[item.user_id] || item.user_id;
      const mult = shareDim === 'model' ? getModelMultiplier(item.model) : null;
      const prev = map.get(key) ?? { label, quotaUsd: 0, multiplier: mult };
      prev.quotaUsd += item.quota_usd;
      map.set(key, prev);
    }
    const sorted = Array.from(map.entries())
      .map(([key, v]) => ({ key, ...v }))
      .sort((a, b) => b.quotaUsd - a.quotaUsd);

    const sum = sorted.reduce((acc, s) => acc + s.quotaUsd, 0);
    if (sum <= 0) return [];
    return sorted.map((s) => ({
      ...s,
      pct: (s.quotaUsd / sum) * 100,
    }));
  }, [scopeFilteredItems, shareDim, memberNames, modelRatesMap, t]);

  const cycleStartIso = isCalendarMode
    ? (breakdown?.window_start ?? null)
    : poolFilter !== 'all' && activePoolMeta
      ? activePoolMeta.cycle_start
      : (breakdown?.pools?.gemini?.cycle_start ?? breakdown?.window_start ?? null);

  // Day 1-7 slots are anchored at official cycle_start (not mid-cycle accounting_started_at),
  // so highlight the true official cycle day while KPI projection keeps accounting elapsedSeconds.
  const dailyElapsedSeconds = useMemo(() => {
    if (!breakdown) return 0;
    if (cycle < 0) return durationSeconds;
    if (isCalendarMode) return breakdown.elapsed_seconds;
    const endMs = Date.parse(breakdown.window_end);
    const calcOfficialElapsed = (cycleStart: string, durationSec: number, fallbackSec: number) => {
      const startMs = Date.parse(cycleStart);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return fallbackSec;
      return Math.max(0, Math.min(durationSec, Math.floor((endMs - startMs) / 1000)));
    };
    if (poolFilter !== 'all' && activePoolMeta) {
      return calcOfficialElapsed(
        activePoolMeta.cycle_start,
        activePoolMeta.duration_seconds,
        activePoolMeta.elapsed_seconds,
      );
    }
    return Math.max(
      calcOfficialElapsed(
        breakdown.pools.gemini.cycle_start,
        breakdown.pools.gemini.duration_seconds,
        breakdown.pools.gemini.elapsed_seconds,
      ),
      calcOfficialElapsed(
        breakdown.pools['3p'].cycle_start,
        breakdown.pools['3p'].duration_seconds,
        breakdown.pools['3p'].elapsed_seconds,
      ),
    );
  }, [breakdown, cycle, isCalendarMode, poolFilter, activePoolMeta, durationSeconds]);

  const dailySlots = useMemo(
    () =>
      buildCycleDaySlots({
        daily,
        prevDaily: comparison?.daily ?? [],
        poolFilter,
        selectedMembers,
        cycleStartIso,
        cycle,
        elapsedSeconds: dailyElapsedSeconds,
        isTruncated: isCurrentTruncated,
        cycleDurationSeconds: durationSeconds,
      }),
    [
      daily,
      comparison,
      poolFilter,
      selectedMembers,
      cycleStartIso,
      cycle,
      dailyElapsedSeconds,
      isCurrentTruncated,
      durationSeconds,
    ],
  );

  const cycleTitle = formatCycleLabel(t, cycle, effectiveMode);

  if (!breakdown) {
    if (breakdownError) {
      return (
        <BreakdownErrorState
          error={breakdownError}
          loading={breakdownLoading}
          cycle={cycle}
          mode={effectiveMode}
          onRetry={onRetryBreakdown}
        />
      );
    }
    return <BreakdownSkeleton />;
  }

  const hasModelOrClientFilter = selectedModels.length > 0 || selectedClients.length > 0;
  const poolsHaveDifferentStart =
    poolFilter === 'all' &&
    breakdown.pools.gemini.cycle_start !== breakdown.pools['3p'].cycle_start;

  const hasTableFilters =
    selectedMembers.length > 0 || selectedModels.length > 0 || selectedClients.length > 0;
  const hasActiveFilters = poolFilter !== 'all' || hasTableFilters;

  function clearModelAndClientFilters() {
    setSelectedModels([]);
    setSelectedClients([]);
  }

  function clearAllFilters() {
    onPoolFilterChange('all');
    onSelectedMembersChange([]);
    clearModelAndClientFilters();
  }

  const isSamePace = comparison?.mode === 'same_pace';
  const compareTip = (prevFormatted: string) =>
    isSamePace
      ? t('breakdown.delta.vsPrevPace', { prev: prevFormatted })
      : t('breakdown.delta.vsPrevCycle', { prev: prevFormatted });

  const prevDurationCompact = comparison
    ? formatCycleDurationCompact(t, comparison.prev_duration_seconds)
    : '';

  function compareMetric(metric: 'quotaUsd' | 'apiUsd' | 'totalTokens') {
    const { delta, usedDailyRate, prevDailyRate } = computeCycleDeltaWithPace({
      currentVal: currAgg[metric],
      prevVal: prevAgg?.[metric],
      comparison,
      cycle,
      currentElapsedSeconds: elapsedSeconds,
      currentDurationSeconds: durationSeconds,
      isCurrentTruncated,
    });
    if (!comparison || !prevAgg) return { delta, tooltip: '' };

    const format = metric === 'totalTokens' ? formatTokens : formatUsd;
    const truncatedTip =
      metric === 'totalTokens'
        ? 'breakdown.delta.vsPrevTruncatedTokens'
        : 'breakdown.delta.vsPrevTruncated';
    const tooltip =
      usedDailyRate && comparison.prev_truncated
        ? t(truncatedTip, { duration: prevDurationCompact, prevRate: format(prevDailyRate ?? 0) })
        : compareTip(format(prevAgg[metric]));
    return { delta, tooltip };
  }

  const quotaComp = compareMetric('quotaUsd');
  const apiComp = compareMetric('apiUsd');
  const tokenComp = compareMetric('totalTokens');
  const cacheHitDelta = computePpDelta(currAgg.cacheHit, prevAgg?.cacheHit);

  const cacheHitTooltip =
    comparison && prevAgg && prevAgg.cacheHit !== null
      ? comparison.prev_truncated
        ? t('breakdown.delta.vsPrevTruncatedGeneric', {
            duration: prevDurationCompact,
            prev: `${prevAgg.cacheHit.toFixed(1)}%`,
          })
        : compareTip(`${prevAgg.cacheHit.toFixed(1)}%`)
      : '';

  const activeElapsedSec = cycle === 0 ? elapsedSeconds : Math.max(3600, durationSeconds);
  const dailyAvgUsd =
    cycle === 0 && elapsedSeconds < 3600
      ? null
      : currAgg.quotaUsd / Math.max(1 / 24, activeElapsedSec / 86_400);
  const projectedUsd =
    cycle === 0 && elapsedSeconds >= 86_400 && durationSeconds > 0
      ? currAgg.quotaUsd * (durationSeconds / elapsedSeconds)
      : null;

  const multDiff = currAgg.quotaUsd - currAgg.apiUsd;
  const multSubline =
    Math.abs(multDiff) < 0.005
      ? t('breakdown.kpi.multiplierParity')
      : multDiff > 0
        ? t('breakdown.kpi.multiplierDeltaPlus', { usd: formatUsd(multDiff) })
        : t('breakdown.kpi.multiplierDeltaMinus', { usd: formatUsd(Math.abs(multDiff)) });

  const selfW7dSnap =
    cycle === 0 &&
    Boolean(currentUserId) &&
    selectedMembers.length === 1 &&
    selectedMembers[0] === currentUserId &&
    (poolFilter === 'gemini' || poolFilter === '3p') &&
    dashboardPools
      ? dashboardPools[poolFilter].w7d
      : null;
  const selfW7dSharePct = selfW7dSnap?.user_share_progress_pct ?? null;
  const showSelf7dShareSubline = Boolean(
    selfW7dSnap && selfW7dSnap.user_fair_share_pct > 0 && selfW7dSharePct !== null,
  );
  const selfW7dTone = selfW7dSnap ? resolveShareProgressTone(selfW7dSnap) : 'ok';

  const trendNotes: string[] = [];
  if (isCalendarMode) {
    trendNotes.push(t('breakdown.daily.calendarAlignNote'));
  } else if (poolsHaveDifferentStart) {
    trendNotes.push(t('breakdown.daily.poolAlignNote'));
  }

  const memberNameById = new Map(memberOptions.map((m) => [m.value, m.label]));

  return (
    <>
      {resolvedUnpricedModels.length > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-warning/35 bg-warning/10 px-4 py-2.5 text-xs"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="flex min-w-0 flex-col gap-1">
              <span className="font-medium text-foreground">
                {t('breakdown.unpriced.title', { count: totalUnpricedSteps })}
              </span>
              <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                <span>{t('breakdown.unpriced.desc')}</span>
                {resolvedUnpricedModels.map((item) => (
                  <Badge key={item.model} variant="warning" size="xs" tnum>
                    <span className="mono">{item.model}</span> × {item.count}
                  </Badge>
                ))}
              </div>
            </div>
          </div>
          {onNavigateEditRates && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={onNavigateEditRates}
              className="shrink-0"
            >
              {t('breakdown.unpriced.action')}
            </Button>
          )}
        </div>
      )}

      {/* Member Scope Bar (controls KPIs, 7D Daily Trend, Share Distribution & Detail Table below) */}
      <div className="flex flex-wrap items-center gap-2">
        <MultiSelectDropdown
          surface="canvas"
          label={t('breakdown.filter.member')}
          allLabel={t('breakdown.filter.allMembers')}
          options={memberOptions}
          selected={selectedMembers}
          onChange={onSelectedMembersChange}
          renderIcon={(uid) => (
            <UserAvatar name={memberNameById.get(uid) || memberNames[uid] || uid} size="xs" />
          )}
        />
        {selectedMembers.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onSelectedMembersChange([])}
          >
            {t('breakdown.filter.allMembers')}
          </Button>
        )}
      </div>

      {/* 4 Borderless KPI Cards */}
      <section className="tnum grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        {/* 1. Quota Spend */}
        <div className="flex flex-col justify-between gap-2.5 rounded-2xl bg-card p-4 sm:p-5">
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">
              {t('breakdown.kpi.quotaSpent')}
            </span>
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-2xl font-semibold tracking-tight text-foreground">
                {formatUsd(currAgg.quotaUsd)}
              </span>
              {comparison && prevAgg && <PctDeltaBadge {...quotaComp} semantic="spend" />}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span>
              {dailyAvgUsd === null
                ? t('breakdown.kpi.cycleJustStarted')
                : projectedUsd !== null
                  ? t('breakdown.kpi.dailyRateWithProjected', {
                      daily: formatUsd(dailyAvgUsd),
                      projected: formatUsd(projectedUsd),
                    })
                  : t('breakdown.kpi.dailyRate', { daily: formatUsd(dailyAvgUsd) })}
            </span>
            {showSelf7dShareSubline && selfW7dSnap && selfW7dSharePct !== null && (
              <>
                <span aria-hidden="true">·</span>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span
                        tabIndex={0}
                        className={cn(
                          'cursor-help rounded-xs underline decoration-dotted underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                          selfW7dTone === 'danger'
                            ? 'font-medium text-destructive'
                            : selfW7dTone === 'warn'
                              ? 'font-medium text-warning'
                              : 'text-foreground/80',
                        )}
                      />
                    }
                  >
                    {t('breakdown.kpi.share7dUsed', {
                      pct: selfW7dSharePct.toFixed(1),
                    })}
                  </TooltipTrigger>
                  <TooltipContent>
                    {t('breakdown.kpi.share7dAgreedTip', {
                      pct: formatSharePct(selfW7dSnap.user_fair_share_pct),
                    })}
                  </TooltipContent>
                </Tooltip>
              </>
            )}
          </div>
        </div>

        {/* 2. API Est. */}
        <div className="flex flex-col justify-between gap-2.5 rounded-2xl bg-card p-4 sm:p-5">
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">
              {t('breakdown.kpi.apiEst')}
            </span>
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-2xl font-semibold tracking-tight text-foreground">
                {formatUsd(currAgg.apiUsd)}
              </span>
              {comparison && prevAgg && <PctDeltaBadge {...apiComp} semantic="spend" />}
            </div>
          </div>
          <span className="text-xs text-muted-foreground">{multSubline}</span>
        </div>

        {/* 3. Total Tokens + 2x2 Inline Grid */}
        <div className="flex flex-col justify-between gap-2.5 rounded-2xl bg-card p-4 sm:p-5">
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">
              {t('breakdown.kpi.tokens')}
            </span>
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-2xl font-semibold tracking-tight text-foreground">
                {formatTokens(currAgg.totalTokens)}
              </span>
              {comparison && prevAgg && <PctDeltaBadge {...tokenComp} semantic="neutral" />}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <div className="flex items-center justify-between gap-1">
              <span>{t('breakdown.kpi.tokIn')}</span>
              <span className="font-medium text-foreground">
                {formatTokens(currAgg.tokens.input_tokens)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-1">
              <span>{t('breakdown.kpi.tokOut')}</span>
              <span className="font-medium text-foreground">
                {formatTokens(currAgg.tokens.output_tokens)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-1">
              <span>{t('breakdown.kpi.tokCacheRead')}</span>
              <span className="font-medium text-foreground">
                {formatTokens(currAgg.tokens.cache_read_tokens)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-1">
              <span>{t('breakdown.kpi.tokCacheWrite')}</span>
              <span className="font-medium text-foreground">
                {formatTokens(currAgg.tokens.cache_creation_tokens)}
              </span>
            </div>
          </div>
        </div>

        {/* 4. Cache Hit */}
        <div className="flex flex-col justify-between gap-2.5 rounded-2xl bg-card p-4 sm:p-5">
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">
              {t('breakdown.kpi.cacheHit')}
            </span>
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-2xl font-semibold tracking-tight text-foreground">
                {currAgg.cacheHit === null ? '—' : `${currAgg.cacheHit.toFixed(1)}%`}
              </span>
              {comparison && prevAgg && prevAgg.cacheHit !== null && (
                <PpDeltaBadge delta={cacheHitDelta} tooltip={cacheHitTooltip} />
              )}
            </div>
          </div>
          <span className="text-xs text-muted-foreground">
            {t('breakdown.kpi.callCount', { count: currAgg.callCount })}
          </span>
        </div>
      </section>

      {/* Dual Analytics Cards: Left = 7D Day 1–7 Daily Trend, Right = Quota Share Distribution */}
      <section className="tnum grid grid-cols-1 gap-3.5 md:grid-cols-2">
        {/* Left Card: 7D Cycle Daily Trend */}
        <div className="flex flex-col justify-between gap-4 rounded-2xl bg-card p-5 md:h-64">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <h2 className="text-sm font-semibold text-foreground">
                {isCalendarMode ? t('breakdown.daily.calendarTitle') : t('breakdown.daily.title')}
              </h2>
              {trendNotes.length > 0 && (
                <InfoTip
                  content={trendNotes.join(' ')}
                  label={t('breakdown.daily.poolAlignTipLabel')}
                />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              {(poolFilter === 'all' || poolFilter === 'gemini') && (
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="size-2 shrink-0 rounded-full bg-pool-gemini"
                    aria-hidden="true"
                  />
                  <span>{t('dashboard.pool.gemini')}</span>
                </span>
              )}
              {(poolFilter === 'all' || poolFilter === '3p') && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 shrink-0 rounded-full bg-pool-3p" aria-hidden="true" />
                  <span>{t('dashboard.pool.thirdParty')}</span>
                </span>
              )}
              {comparison && (
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="h-2.5 w-1.5 shrink-0 rounded-xs bg-foreground/20"
                    aria-hidden="true"
                  />
                  <span>{t('breakdown.daily.prevLegend')}</span>
                </span>
              )}
            </div>
          </div>

          {dailySlots.maxUsd <= 0 ? (
            <div className="flex h-32 items-center justify-center rounded-xl bg-background/60 text-xs text-muted-foreground">
              {t('breakdown.daily.empty')}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div
                className="flex h-28 items-end gap-2 border-b border-border/45 pb-0.5 sm:gap-3"
                role="img"
                aria-label={t('breakdown.daily.aria', { cycle: cycleTitle })}
              >
                {dailySlots.days.map((slot) => {
                  const isInactiveDay = slot.isFuture || slot.isEndedEarly;
                  const currHeightPct =
                    !isInactiveDay && slot.totalUsd > 0
                      ? Math.max(6, (slot.totalUsd / dailySlots.maxUsd) * 100)
                      : 0;
                  const prevHeightPct =
                    comparison && slot.prevTotalUsd > 0
                      ? Math.max(6, (slot.prevTotalUsd / dailySlots.maxUsd) * 100)
                      : 0;
                  const geminiShare =
                    slot.totalUsd > 0 ? (slot.geminiUsd / slot.totalUsd) * 100 : 0;
                  const threePShare =
                    slot.totalUsd > 0 ? (slot.threePUsd / slot.totalUsd) * 100 : 0;

                  const dayHeading = t('breakdown.daily.dayLabel', { day: slot.dayIndex });
                  const slotWindow =
                    slot.slotStart && slot.slotEnd
                      ? formatSlotWindow(slot.slotStart, slot.slotEnd, effectiveTimezone)
                      : '';
                  const currLine = slot.isEndedEarly
                    ? t('breakdown.daily.endedEarly')
                    : slot.isFuture
                      ? t('breakdown.daily.upcoming')
                      : poolFilter === 'all'
                        ? t('breakdown.daily.currLineSplit', {
                            total: formatUsd(slot.totalUsd),
                            gemini: formatUsd(slot.geminiUsd),
                            third: formatUsd(slot.threePUsd),
                            tokens: formatTokens(slot.totalTokens),
                          })
                        : t('breakdown.daily.currLine', {
                            total: formatUsd(slot.totalUsd),
                            tokens: formatTokens(slot.totalTokens),
                          });
                  const dayDelta =
                    comparison && !isInactiveDay
                      ? computePctDelta(slot.totalUsd, slot.prevTotalUsd)
                      : null;
                  const dayDeltaText =
                    dayDelta && dayDelta.kind === 'pct' && dayDelta.pct !== null
                      ? ` (${dayDelta.direction === 'up' ? '↑' : '↓'}${Math.abs(dayDelta.pct).toFixed(1)}%)`
                      : dayDelta && dayDelta.kind === 'new'
                        ? ` (${t('breakdown.delta.new')})`
                        : '';
                  const prevLine = comparison
                    ? `${t('breakdown.daily.prevLine', {
                        day: slot.dayIndex,
                        prev: formatUsd(slot.prevTotalUsd),
                      })}${dayDeltaText}`
                    : '';

                  const ariaSummary = [
                    slotWindow ? `${dayHeading} · ${slotWindow}` : dayHeading,
                    currLine,
                    prevLine,
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  return (
                    <Tooltip key={slot.dayIndex}>
                      <TooltipTrigger
                        render={
                          <div
                            tabIndex={0}
                            aria-label={ariaSummary}
                            className="group flex h-full flex-1 items-end justify-center gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1"
                          >
                            {comparison && (
                              <div className="flex h-full w-2 items-end sm:w-2.5">
                                {prevHeightPct > 0 && (
                                  <div
                                    className="w-full rounded-t-xs bg-foreground/15 transition-colors group-hover:bg-foreground/25 dark:bg-foreground/18 dark:group-hover:bg-foreground/30"
                                    style={{ height: `${prevHeightPct}%` }}
                                  />
                                )}
                              </div>
                            )}
                            <div className="flex h-full max-w-6 flex-1 items-end">
                              {slot.isEndedEarly ? (
                                <div className="h-1.5 w-full rounded-full border border-dashed border-warning/65 bg-warning/10" />
                              ) : slot.isFuture ? (
                                <div className="h-1.5 w-full rounded-full border border-dashed border-muted-foreground/60 bg-transparent" />
                              ) : currHeightPct > 0 ? (
                                <div
                                  className="flex w-full flex-col justify-end overflow-hidden rounded-t-sm bg-secondary transition-opacity group-hover:opacity-85 motion-reduce:transition-none"
                                  style={{ height: `${currHeightPct}%` }}
                                >
                                  {threePShare > 0 && (
                                    <div
                                      className="w-full bg-pool-3p"
                                      style={{ height: `${threePShare}%` }}
                                    />
                                  )}
                                  {geminiShare > 0 && (
                                    <div
                                      className="w-full bg-pool-gemini"
                                      style={{ height: `${geminiShare}%` }}
                                    />
                                  )}
                                </div>
                              ) : (
                                <div className="h-1 w-full rounded-full bg-secondary" />
                              )}
                            </div>
                          </div>
                        }
                      />
                      <TooltipContent className="flex-col items-start gap-0.5">
                        <div className="font-medium">
                          {dayHeading}
                          {slotWindow && <span className="opacity-75"> · {slotWindow}</span>}
                        </div>
                        <div>{currLine}</div>
                        {prevLine && <div className="opacity-80">{prevLine}</div>}
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>

              <div className="flex items-center gap-2 sm:gap-3">
                {dailySlots.days.map((slot) => (
                  <span
                    key={slot.dayIndex}
                    className={cn(
                      'flex-1 text-center text-xs whitespace-nowrap',
                      slot.isCurrentDay ? 'font-semibold text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {t('breakdown.daily.dayShort', { day: slot.dayIndex })}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Right Card: Quota Share Distribution */}
        <div className="flex flex-col gap-3.5 rounded-2xl bg-card p-5 md:h-64">
          <div className="flex shrink-0 items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">{t('breakdown.share.title')}</h2>
            <Tabs
              value={shareDim}
              onValueChange={(v) => setShareDim(v as 'model' | 'client' | 'member')}
            >
              <TabsList aria-label={t('breakdown.share.aria')} surface="card" size="sm">
                <TabsTrigger value="model" size="sm">
                  {t('breakdown.share.byModel')}
                </TabsTrigger>
                <TabsTrigger value="client" size="sm">
                  {t('breakdown.share.byClient')}
                </TabsTrigger>
                <TabsTrigger value="member" size="sm">
                  {t('breakdown.share.byMember')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <div
            className="flex h-2 w-full shrink-0 gap-0.5 overflow-hidden rounded-full bg-secondary"
            aria-label={t('breakdown.share.distAria')}
          >
            {shareBreakdown.map((item, idx) =>
              item.pct > 0.3 ? (
                <Tooltip key={item.key}>
                  <TooltipTrigger
                    render={
                      <div
                        tabIndex={0}
                        aria-label={`${item.label} ${item.pct.toFixed(1)}%`}
                        className="h-full transition-[width] duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 motion-reduce:transition-none"
                        style={{
                          width: `${item.pct}%`,
                          background: SEG_COLORS[idx % SEG_COLORS.length],
                        }}
                      />
                    }
                  />
                  <TooltipContent>
                    {item.label} {item.pct.toFixed(1)}%
                  </TooltipContent>
                </Tooltip>
              ) : null,
            )}
          </div>

          <div
            key={shareDim}
            className="animate-tab-in flex max-h-48 min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain pr-0.5 md:max-h-none"
          >
            {shareBreakdown.map((item, idx) => {
              const isRowSelected =
                shareDim === 'model'
                  ? selectedModels.includes(item.key)
                  : shareDim === 'client'
                    ? selectedClients.includes(item.key as ClientApp)
                    : selectedMembers.includes(item.key);
              return (
                <Button
                  type="button"
                  key={item.key}
                  variant={isRowSelected ? 'filter-row-active' : 'filter-row'}
                  size="filter-row"
                  aria-pressed={isRowSelected}
                  aria-label={t('breakdown.share.filterAria', { label: item.label })}
                  onClick={() => {
                    if (shareDim === 'model') {
                      setSelectedModels((cur) =>
                        cur.length === 1 && cur[0] === item.key ? [] : [item.key],
                      );
                    } else if (shareDim === 'client') {
                      setSelectedClients((cur) =>
                        cur.length === 1 && cur[0] === item.key ? [] : [item.key as ClientApp],
                      );
                    } else {
                      onSelectedMembersChange(
                        selectedMembers.length === 1 && selectedMembers[0] === item.key
                          ? []
                          : [item.key],
                      );
                    }
                  }}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ background: SEG_COLORS[idx % SEG_COLORS.length] }}
                      aria-hidden="true"
                    />
                    {shareDim === 'model' && (
                      <ModelBrandIcon modelId={item.key} className="size-3.5" />
                    )}
                    {shareDim === 'client' && (
                      <ClientSourceIcon
                        source={item.key}
                        className="size-3.5 text-muted-foreground"
                      />
                    )}
                    <span
                      className={cn('truncate text-foreground', shareDim === 'model' && 'mono')}
                    >
                      {item.label}
                    </span>
                    {item.multiplier !== null && (
                      <MultiplierBadge multiplier={item.multiplier} size="xs" />
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-2.5">
                    <span className="font-medium text-foreground">{formatUsd(item.quotaUsd)}</span>
                    <span className="w-11 text-right text-muted-foreground">
                      {item.pct.toFixed(1)}%
                    </span>
                  </span>
                </Button>
              );
            })}
            {shareBreakdown.length === 0 && (
              <span className="py-2 text-xs text-muted-foreground">
                {t('breakdown.share.empty')}
              </span>
            )}
          </div>
        </div>
      </section>

      {/* Borderless Mobbin Breakdown Table Card with Attached Table Filters */}
      <section className="flex flex-col gap-3 rounded-2xl bg-card p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <h2 className="text-sm font-semibold text-foreground">{t('breakdown.table.title')}</h2>

          <div className="flex flex-wrap items-center gap-2">
            <MultiSelectDropdown
              label={t('breakdown.filter.model')}
              allLabel={t('breakdown.filter.allModels')}
              options={breakdownModels}
              selected={selectedModels}
              onChange={setSelectedModels}
              renderIcon={(val) => <ModelBrandIcon modelId={val} className="size-3.5" />}
            />
            <MultiSelectDropdown
              label={t('breakdown.filter.client')}
              allLabel={t('breakdown.filter.allClients')}
              options={clientAppOptions(t)}
              selected={selectedClients}
              onChange={(vals) => setSelectedClients(vals as ClientApp[])}
              renderIcon={(val) => (
                <ClientSourceIcon source={val} className="size-3.5 text-muted-foreground" />
              )}
            />
            {hasModelOrClientFilter && (
              <Button type="button" variant="ghost" size="sm" onClick={clearModelAndClientFilters}>
                {t('breakdown.empty.clearFilters')}
              </Button>
            )}
          </div>
        </div>

        {tableFilteredItems.length === 0 ? (
          <EmptyStateCard
            icon={<FilterX className="size-5" aria-hidden="true" />}
            title={
              items.length === 0
                ? t('breakdown.empty.title', { cycle: cycleTitle })
                : t('breakdown.empty.filteredTitle')
            }
            description={
              items.length === 0
                ? t('breakdown.empty.description', { cycle: cycleTitle })
                : t('breakdown.empty.filteredDescription')
            }
            action={
              hasActiveFilters && (
                <Button type="button" variant="secondary" size="sm" onClick={clearAllFilters}>
                  {t('breakdown.empty.clearFilters')}
                </Button>
              )
            }
            className="rounded-xl bg-background/70 dark:bg-background/40"
          />
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-label={t('breakdown.table.regionAria')}
            className="overflow-x-auto rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <table className="tnum w-full min-w-180 border-collapse text-left text-sm">
              <thead>
                <tr className="text-xs font-medium text-muted-foreground">
                  <th className="px-3 py-2 font-medium">{t('breakdown.table.member')}</th>
                  <th className="px-3 py-2 font-medium">{t('breakdown.table.model')}</th>
                  <th className="px-3 py-2 font-medium">{t('breakdown.table.client')}</th>
                  <th className="px-3 py-2 text-right font-medium">{t('breakdown.table.calls')}</th>
                  <th className="px-3 py-2 text-right font-medium">
                    {t('breakdown.table.tokens')}
                  </th>
                  <th className="px-3 py-2 text-right font-medium">
                    {t('breakdown.table.cacheHit')}
                  </th>
                  <th className="px-3 py-2 text-right font-medium">
                    {t('breakdown.table.apiEst')}
                  </th>
                  <th className="px-3 py-2 text-right font-medium">
                    <span className="inline-flex items-center justify-end gap-1">
                      <span>{t('breakdown.table.quota')}</span>
                      <InfoTip
                        content={t('breakdown.table.quotaTip')}
                        label={t('breakdown.table.quotaTipLabel')}
                        align="right"
                      />
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {tableFilteredItems.map((item) => {
                  const rowTok = sumTokens(item);
                  const rowHit = cacheHitPct(item);
                  const rowMult = getModelMultiplier(item.model);
                  const rowPct =
                    tableAgg.quotaUsd > 0 ? (item.quota_usd / tableAgg.quotaUsd) * 100 : 0;
                  const rowKey = `${item.user_id}:${item.pool_id}:${item.client_app}:${item.model}`;
                  return (
                    <tr key={rowKey} className="transition-colors hover:bg-secondary/65">
                      <td className="px-3 py-2.5 font-semibold text-foreground first:rounded-l-xl">
                        {memberNames[item.user_id] || item.user_id}
                      </td>
                      <td className="px-3 py-2.5 text-foreground">
                        <div className="flex items-center gap-2">
                          <ModelBrandIcon modelId={item.model} className="size-4" />
                          <span className="mono">{item.model}</span>
                          {rowMult !== null && <MultiplierBadge multiplier={rowMult} size="xs" />}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-muted-foreground">
                        <div className="flex items-center gap-2">
                          <ClientSourceIcon
                            source={item.client_app}
                            className="size-3.5 text-muted-foreground"
                          />
                          <span>{clientAppLabel(t, item.client_app)}</span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right text-muted-foreground">
                        {item.step_count}
                      </td>
                      <td className="px-3 py-2.5 text-right text-foreground">
                        {formatTokens(rowTok)}
                      </td>
                      <td className="px-3 py-2.5 text-right text-muted-foreground">
                        {rowHit === null ? '—' : `${rowHit.toFixed(1)}%`}
                      </td>
                      <td className="px-3 py-2.5 text-right text-muted-foreground">
                        {formatUsd(item.api_usd)}
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap last:rounded-r-xl">
                        <span className="inline-flex items-baseline justify-end gap-1.5">
                          <span className="font-semibold text-foreground">
                            {formatUsd(item.quota_usd)}
                          </span>
                          {tableAgg.quotaUsd > 0 && (
                            <span className="text-xs text-muted-foreground">
                              {rowPct.toFixed(1)}%
                            </span>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="bg-secondary/60 font-semibold text-foreground">
                  <td colSpan={3} className="px-3 py-2.5 first:rounded-l-xl">
                    {hasActiveFilters
                      ? t('breakdown.table.footerTotal')
                      : t('breakdown.table.totalAll')}
                  </td>
                  <td className="px-3 py-2.5 text-right">{tableAgg.callCount}</td>
                  <td className="px-3 py-2.5 text-right">{formatTokens(tableAgg.totalTokens)}</td>
                  <td className="px-3 py-2.5 text-right">
                    {tableAgg.cacheHit === null ? '—' : `${tableAgg.cacheHit.toFixed(1)}%`}
                  </td>
                  <td className="px-3 py-2.5 text-right text-muted-foreground">
                    {formatUsd(tableAgg.apiUsd)}
                  </td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap last:rounded-r-xl">
                    {formatUsd(tableAgg.quotaUsd)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
