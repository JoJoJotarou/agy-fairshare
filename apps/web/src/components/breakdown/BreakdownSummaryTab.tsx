import { AlertCircle, FilterX, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { clientAppLabel, clientAppOptions } from '@/components/breakdown/clientAppLabels';
import { MultiSelectDropdown } from '@/components/breakdown/MultiSelectDropdown';
import {
  BREAKDOWN_RANGE_KPI_KEYS,
  BREAKDOWN_RANGE_TITLE_KEYS,
  formatDailyLabel,
} from '@/components/breakdown/rangeUtils';
import { EmptyStateCard, InfoTip, MultiplierBadge } from '@/components/shared/AppPrimitives';
import { ClientSourceIcon, ModelBrandIcon, PoolBrandIcon } from '@/components/shared/BrandIcons';
import {
  cacheHitPct,
  SEG_COLORS,
  sumTokens,
  TokenBar,
  TokenBuckets,
} from '@/components/shared/TokenStats';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { BreakdownRange, BreakdownResponse, ClientApp, PoolId, TokenStats } from '@/types';
import { formatTokens, formatUsd } from '@/utils';

export function BreakdownSkeleton() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-5" aria-busy="true" aria-label={t('breakdown.loadingAria')}>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="h-24 rounded-2xl bg-card" />
        <div className="h-24 rounded-2xl bg-card" />
        <div className="h-24 rounded-2xl bg-card" />
        <div className="h-24 rounded-2xl bg-card" />
      </div>
      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <div className="h-44 rounded-2xl bg-card" />
        <div className="h-44 rounded-2xl bg-card" />
      </div>
      <div className="h-64 rounded-2xl bg-card" />
    </div>
  );
}

export function BreakdownErrorState({
  error,
  loading,
  range,
  onRetry,
}: {
  error: unknown;
  loading: boolean;
  range: BreakdownRange;
  onRetry?: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const errDesc =
    error instanceof Error && error.message
      ? error.message
      : t('breakdown.error.description', { range: t(BREAKDOWN_RANGE_TITLE_KEYS[range]) });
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
  range,
  breakdownError,
  breakdownLoading = false,
  onRetryBreakdown,
  memberNames,
}: {
  breakdown: BreakdownResponse | null;
  range: BreakdownRange;
  breakdownError?: unknown;
  breakdownLoading?: boolean;
  onRetryBreakdown?: () => void | Promise<void>;
  memberNames: Record<string, string>;
}) {
  const [breakdownPool, setBreakdownPool] = useState<'all' | PoolId>('all');
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [selectedClients, setSelectedClients] = useState<ClientApp[]>([]);
  const [shareDim, setShareDim] = useState<'model' | 'client' | 'member'>('model');
  const { t } = useI18n();

  const items = breakdown?.items ?? [];
  const daily = breakdown?.daily ?? [];
  const modelRatesMap = breakdown?.model_rates?.models;

  const getModelMultiplier = (model: string): number | null => {
    const m = modelRatesMap?.[model]?.quota_multiplier;
    return typeof m === 'number' && Number.isFinite(m) && m !== 1 ? m : null;
  };

  const breakdownMembers = useMemo(
    () =>
      Array.from(new Set(items.map((i) => i.user_id))).map((uid) => ({
        value: uid,
        label: memberNames[uid] || uid,
      })),
    [items, memberNames],
  );

  const breakdownModels = useMemo(
    () =>
      Array.from(new Set(items.map((i) => i.model)))
        .sort()
        .map((m) => ({ value: m, label: m })),
    [items],
  );

  const filteredBreakdown = useMemo(() => {
    return items.filter((item) => {
      if (breakdownPool !== 'all' && item.pool_id !== breakdownPool) return false;
      if (selectedMembers.length > 0 && !selectedMembers.includes(item.user_id)) return false;
      if (selectedModels.length > 0 && !selectedModels.includes(item.model)) return false;
      if (selectedClients.length > 0 && !selectedClients.includes(item.client_app)) return false;
      return true;
    });
  }, [items, breakdownPool, selectedMembers, selectedModels, selectedClients]);

  const {
    totalQuota,
    totalApi,
    multiplierDelta,
    breakdownTokens,
    breakdownTotalTokens,
    breakdownCacheHit,
  } = useMemo(() => {
    let q = 0;
    let a = 0;
    const tok: TokenStats = {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    };
    for (const i of filteredBreakdown) {
      q += i.quota_usd;
      a += i.api_usd;
      tok.input_tokens += i.input_tokens;
      tok.cache_read_tokens += i.cache_read_tokens;
      tok.cache_creation_tokens += i.cache_creation_tokens;
      tok.output_tokens += i.output_tokens;
    }
    return {
      totalQuota: q,
      totalApi: a,
      multiplierDelta: q - a,
      breakdownTokens: tok,
      breakdownTotalTokens: sumTokens(tok),
      breakdownCacheHit: cacheHitPct(tok),
    };
  }, [filteredBreakdown]);

  const shareBreakdown = useMemo(() => {
    const map = new Map<string, { label: string; quotaUsd: number; multiplier: number | null }>();
    for (const item of filteredBreakdown) {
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
    const top = sorted
      .slice(0, 3)
      .map((s) => ({ ...s, pct: (s.quotaUsd / sum) * 100, isOther: false }));
    if (sorted.length > 3) {
      const restUsd = sorted.slice(3).reduce((acc, s) => acc + s.quotaUsd, 0);
      top.push({
        key: '__other__',
        label: t('breakdown.share.other', { count: sorted.length - 3 }),
        quotaUsd: restUsd,
        pct: (restUsd / sum) * 100,
        multiplier: null,
        isOther: true,
      });
    }
    return top;
  }, [filteredBreakdown, shareDim, memberNames, modelRatesMap, t]);

  const dailySeries = useMemo(() => {
    const byDay = new Map<
      string,
      { day: string; geminiUsd: number; threePUsd: number; totalUsd: number; totalTokens: number }
    >();
    for (const d of daily) {
      if (breakdownPool !== 'all' && d.pool_id !== breakdownPool) continue;
      const cur = byDay.get(d.day) ?? {
        day: d.day,
        geminiUsd: 0,
        threePUsd: 0,
        totalUsd: 0,
        totalTokens: 0,
      };
      if (d.pool_id === 'gemini') {
        cur.geminiUsd += d.quota_usd;
      } else {
        cur.threePUsd += d.quota_usd;
      }
      cur.totalUsd += d.quota_usd;
      cur.totalTokens += d.total_tokens;
      byDay.set(d.day, cur);
    }
    const rows = Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day));
    const maxUsd = rows.reduce((m, r) => Math.max(m, r.totalUsd), 0);
    return { rows, maxUsd };
  }, [daily, breakdownPool]);

  const rangeTitle = t(BREAKDOWN_RANGE_TITLE_KEYS[range]);
  const kpiRange = t(BREAKDOWN_RANGE_KPI_KEYS[range]);

  if (!breakdown) {
    if (breakdownError) {
      return (
        <BreakdownErrorState
          error={breakdownError}
          loading={breakdownLoading}
          range={range}
          onRetry={onRetryBreakdown}
        />
      );
    }
    return <BreakdownSkeleton />;
  }

  const hasActiveFilters =
    breakdownPool !== 'all' ||
    selectedMembers.length > 0 ||
    selectedModels.length > 0 ||
    selectedClients.length > 0;

  function clearAllFilters() {
    setBreakdownPool('all');
    setSelectedMembers([]);
    setSelectedModels([]);
    setSelectedClients([]);
  }

  return (
    <>
      {/* 4 KPI Strip */}
      <section className="tnum grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="flex flex-col gap-1 rounded-2xl bg-card p-4">
          <span className="text-xs text-muted-foreground">
            {t('breakdown.kpi.quotaSpent', { range: kpiRange })}
          </span>
          <span className="text-2xl font-semibold tracking-tight text-foreground">
            {formatUsd(totalQuota)}
          </span>
          <span className="text-xs text-muted-foreground">
            {t('breakdown.kpi.multiplierDelta', {
              delta:
                multiplierDelta >= 0
                  ? `+${formatUsd(multiplierDelta)}`
                  : `-${formatUsd(Math.abs(multiplierDelta))}`,
            })}
          </span>
        </div>
        <div className="flex flex-col gap-1 rounded-2xl bg-card p-4">
          <span className="text-xs text-muted-foreground">{t('breakdown.kpi.tokens')}</span>
          <span className="text-2xl font-semibold tracking-tight text-foreground">
            {formatTokens(breakdownTotalTokens)}
          </span>
          <span className="text-xs text-muted-foreground">
            {t('breakdown.kpi.inputOutput', {
              input: formatTokens(breakdownTokens.input_tokens),
              output: formatTokens(breakdownTokens.output_tokens),
            })}
          </span>
        </div>
        <div className="flex flex-col gap-1 rounded-2xl bg-card p-4">
          <span className="text-xs text-muted-foreground">{t('breakdown.kpi.cacheHit')}</span>
          <span className="text-2xl font-semibold tracking-tight text-foreground">
            {breakdownCacheHit === null ? '—' : `${breakdownCacheHit.toFixed(1)}%`}
          </span>
          <span className="text-xs text-muted-foreground">
            {t('breakdown.kpi.cacheRead', {
              tokens: formatTokens(breakdownTokens.cache_read_tokens),
            })}
          </span>
        </div>
        <div className="flex flex-col gap-1 rounded-2xl bg-card p-4">
          <span className="text-xs text-muted-foreground">{t('breakdown.kpi.apiEstimate')}</span>
          <span className="text-2xl font-semibold tracking-tight text-foreground">
            {formatUsd(totalApi)}
          </span>
          <span className="text-xs text-muted-foreground">
            {t('breakdown.kpi.apiEstimateNote')}
          </span>
        </div>
      </section>

      {/* Dual Analytics Cards */}
      <section className="tnum grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <div className="flex flex-col justify-between gap-4 rounded-2xl bg-card p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-foreground">
              {t('breakdown.tokenMix.title')}
            </span>
            <span className="text-xs text-muted-foreground">{t('breakdown.tokenMix.hint')}</span>
          </div>
          <TokenBar stats={breakdownTokens} />
          <TokenBuckets
            stats={breakdownTokens}
            className="sm:grid-cols-2"
            itemClassName="bg-background"
          />
        </div>

        <div className="flex flex-col gap-3.5 rounded-2xl bg-card p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-foreground">
              {t('breakdown.share.title')}
            </span>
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
            className="flex h-2 w-full overflow-hidden rounded-full bg-secondary"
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
                        className="h-full transition-[width] duration-300 focus-visible:outline-none"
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

          <div className="flex flex-col gap-1">
            {shareBreakdown.map((item, idx) => (
              <Button
                type="button"
                key={item.key}
                variant="filter-row"
                size="filter-row"
                disabled={item.isOther}
                aria-label={
                  item.isOther ? item.label : t('breakdown.share.filterAria', { label: item.label })
                }
                onClick={() => {
                  if (item.isOther) return;
                  if (shareDim === 'model') {
                    setSelectedModels((cur) =>
                      cur.length === 1 && cur[0] === item.key ? [] : [item.key],
                    );
                  } else if (shareDim === 'client') {
                    setSelectedClients((cur) =>
                      cur.length === 1 && cur[0] === item.key ? [] : [item.key as ClientApp],
                    );
                  } else {
                    setSelectedMembers((cur) =>
                      cur.length === 1 && cur[0] === item.key ? [] : [item.key],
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
                  {!item.isOther && shareDim === 'model' && (
                    <ModelBrandIcon modelId={item.key} className="size-3.5" />
                  )}
                  {!item.isOther && shareDim === 'client' && (
                    <ClientSourceIcon
                      source={item.key}
                      className="size-3.5 text-muted-foreground"
                    />
                  )}
                  <span
                    className={cn(
                      'truncate',
                      shareDim === 'model' && !item.isOther && 'mono',
                      item.isOther ? 'text-muted-foreground' : 'text-foreground',
                    )}
                  >
                    {item.label}
                  </span>
                  {item.multiplier !== null && (
                    <MultiplierBadge multiplier={item.multiplier} size="xs" />
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-2.5">
                  <span className="font-medium text-foreground">{formatUsd(item.quotaUsd)}</span>
                  <span className="w-9 text-right text-muted-foreground">
                    {item.pct.toFixed(0)}%
                  </span>
                </span>
              </Button>
            ))}
            {shareBreakdown.length === 0 && (
              <span className="py-2 text-xs text-muted-foreground">
                {t('breakdown.share.empty')}
              </span>
            )}
          </div>
        </div>
      </section>

      {/* Daily Trend Chart (when daily rows exist) */}
      {dailySeries.rows.length > 0 && dailySeries.maxUsd > 0 && (
        <section className="tnum flex flex-col gap-3 rounded-2xl bg-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold text-foreground">
              {t('breakdown.daily.title')}
            </span>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              {(breakdownPool === 'all' || breakdownPool === 'gemini') && (
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="size-2 shrink-0 rounded-full bg-pool-gemini"
                    aria-hidden="true"
                  />
                  <span>{t('dashboard.pool.gemini')}</span>
                </span>
              )}
              {(breakdownPool === 'all' || breakdownPool === '3p') && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 shrink-0 rounded-full bg-pool-3p" aria-hidden="true" />
                  <span>{t('dashboard.pool.thirdParty')}</span>
                </span>
              )}
            </div>
          </div>

          <div
            className="flex h-24 items-end gap-1 sm:gap-1.5"
            role="img"
            aria-label={t('breakdown.daily.aria', { range: rangeTitle })}
          >
            {dailySeries.rows.map((row) => {
              const totalPct = Math.max(4, (row.totalUsd / dailySeries.maxUsd) * 100);
              const geminiShare = row.totalUsd > 0 ? (row.geminiUsd / row.totalUsd) * 100 : 0;
              const threePShare = row.totalUsd > 0 ? (row.threePUsd / row.totalUsd) * 100 : 0;
              const dayLabel = formatDailyLabel(row.day);
              const tipText = t('breakdown.daily.tip', {
                day: dayLabel,
                total: formatUsd(row.totalUsd),
                gemini: formatUsd(row.geminiUsd),
                third: formatUsd(row.threePUsd),
                tokens: formatTokens(row.totalTokens),
              });

              return (
                <Tooltip key={row.day}>
                  <TooltipTrigger
                    render={
                      <div
                        tabIndex={0}
                        aria-label={tipText}
                        className="group flex h-full min-w-1.5 flex-1 items-end focus-visible:outline-none"
                      >
                        <div
                          className="flex w-full flex-col justify-end overflow-hidden rounded-t-sm bg-secondary transition-opacity group-hover:opacity-85"
                          style={{ height: `${totalPct}%` }}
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
                      </div>
                    }
                  />
                  <TooltipContent>{tipText}</TooltipContent>
                </Tooltip>
              );
            })}
          </div>

          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{formatDailyLabel(dailySeries.rows[0]!.day)}</span>
            {dailySeries.rows.length > 1 && (
              <span>{formatDailyLabel(dailySeries.rows[dailySeries.rows.length - 1]!.day)}</span>
            )}
          </div>
        </section>
      )}

      {/* Filter Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={breakdownPool} onValueChange={(v) => setBreakdownPool(v as 'all' | PoolId)}>
          <TabsList
            tone={breakdownPool === 'all' ? 'default' : breakdownPool}
            aria-label={t('breakdown.filter.poolAria')}
          >
            <TabsTrigger value="all">{t('breakdown.filter.allPools')}</TabsTrigger>
            <TabsTrigger value="gemini" tone="gemini">
              <PoolBrandIcon poolId="gemini" className="size-3.5" />
              <span>{t('dashboard.pool.gemini')}</span>
            </TabsTrigger>
            <TabsTrigger value="3p" tone="3p">
              <PoolBrandIcon poolId="3p" className="size-3.5" />
              <span>{t('dashboard.pool.thirdParty')}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex flex-wrap items-center gap-2">
          <MultiSelectDropdown
            label={t('breakdown.filter.member')}
            allLabel={t('breakdown.filter.allMembers')}
            options={breakdownMembers}
            selected={selectedMembers}
            onChange={setSelectedMembers}
          />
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
        </div>
      </div>

      {/* Responsive Breakdown Table or Empty Filter State */}
      {filteredBreakdown.length === 0 ? (
        <EmptyStateCard
          icon={<FilterX className="size-5" aria-hidden="true" />}
          title={
            items.length === 0
              ? t('breakdown.empty.title', { range: rangeTitle })
              : t('breakdown.empty.filteredTitle')
          }
          description={
            items.length === 0
              ? t('breakdown.empty.description', { range: rangeTitle })
              : t('breakdown.empty.filteredDescription')
          }
          action={
            hasActiveFilters && (
              <Button type="button" variant="secondary" size="sm" onClick={clearAllFilters}>
                {t('breakdown.empty.clearFilters')}
              </Button>
            )
          }
        />
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-border bg-background">
          <table className="tnum w-full min-w-180 border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/60 text-xs font-medium text-muted-foreground">
                <th className="px-4 py-2.5 font-medium">{t('breakdown.table.member')}</th>
                <th className="px-4 py-2.5 font-medium">{t('breakdown.table.model')}</th>
                <th className="px-4 py-2.5 font-medium">{t('breakdown.table.client')}</th>
                <th className="px-4 py-2.5 text-right font-medium">{t('breakdown.table.calls')}</th>
                <th className="px-4 py-2.5 text-right font-medium">
                  {t('breakdown.table.tokens')}
                </th>
                <th className="px-4 py-2.5 text-right font-medium">
                  {t('breakdown.table.cacheHit')}
                </th>
                <th className="px-4 py-2.5 text-right font-medium">
                  <span className="inline-flex items-center justify-end gap-1">
                    <span>{t('breakdown.table.apiEstimate')}</span>
                    <InfoTip
                      content={t('breakdown.table.apiEstimateTip')}
                      label={t('breakdown.table.apiEstimateTipLabel')}
                      align="right"
                    />
                  </span>
                </th>
                <th className="px-4 py-2.5 text-right font-medium">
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
            <tbody className="divide-y divide-border">
              {filteredBreakdown.map((item) => {
                const rowTok = sumTokens(item);
                const rowHit = cacheHitPct(item);
                const rowMult = getModelMultiplier(item.model);
                const rowKey = `${item.user_id}:${item.pool_id}:${item.client_app}:${item.model}`;
                return (
                  <tr key={rowKey} className="transition-colors hover:bg-muted/40">
                    <td className="px-4 py-3 font-semibold text-foreground">
                      {memberNames[item.user_id] || item.user_id}
                    </td>
                    <td className="px-4 py-3 text-foreground">
                      <div className="flex items-center gap-2">
                        <ModelBrandIcon modelId={item.model} className="size-4" />
                        <span className="mono">{item.model}</span>
                        {rowMult !== null && <MultiplierBadge multiplier={rowMult} size="xs" />}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      <div className="flex items-center gap-2">
                        <ClientSourceIcon
                          source={item.client_app}
                          className="size-3.5 text-muted-foreground"
                        />
                        <span>{clientAppLabel(t, item.client_app)}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right text-muted-foreground">
                      {item.step_count}
                    </td>
                    <td className="px-4 py-3 text-right text-foreground">{formatTokens(rowTok)}</td>
                    <td className="px-4 py-3 text-right text-muted-foreground">
                      {rowHit === null ? '—' : `${rowHit.toFixed(0)}%`}
                    </td>
                    <td className="px-4 py-3 text-right text-muted-foreground">
                      {formatUsd(item.api_usd)}
                    </td>
                    <td className="px-4 py-3 text-right font-semibold text-foreground">
                      {formatUsd(item.quota_usd)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="border-t border-input bg-muted/60 font-semibold text-foreground">
                <td colSpan={4} className="px-4 py-3">
                  {t('breakdown.table.footerTotal')}
                </td>
                <td className="px-4 py-3 text-right">{formatTokens(breakdownTotalTokens)}</td>
                <td className="px-4 py-3 text-right">
                  {breakdownCacheHit === null ? '—' : `${breakdownCacheHit.toFixed(0)}%`}
                </td>
                <td className="px-4 py-3 text-right">{formatUsd(totalApi)}</td>
                <td className="px-4 py-3 text-right">{formatUsd(totalQuota)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </>
  );
}
