import { AlertTriangle, ChevronLeft, ChevronRight, Layers } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BreakdownErrorState,
  BreakdownSkeleton,
  BreakdownSummaryTab,
} from '@/components/breakdown/BreakdownSummaryTab';
import {
  formatCycleDateRange,
  formatCycleDurationCompact,
  formatCycleLabel,
  getDualPoolCycleDivergence,
  getDualPoolOfficialDivergence,
  resolveActivePoolCycleMeta,
  resolveEffectiveMinCycle,
} from '@/components/breakdown/rangeUtils';
import { RecentEventsTab } from '@/components/breakdown/RecentEventsTab';
import { InsetHeaderActions, InsetHeaderLeading } from '@/components/InsetHeader';
import { ModelRatesView } from '@/components/ModelRatesView';
import { PoolBrandIcon } from '@/components/shared/BrandIcons';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { BreakdownPoolFilter, BreakdownSubTab } from '@/hooks/useHubData';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import { extractUnpricedModels } from '@/lib/modelRatesHelpers';
import type {
  AdminRatesSyncResponse,
  BreakdownMode,
  BreakdownResponse,
  ModelRates,
  PoolId,
  PoolSnapshot,
  UpstreamResolvedPrice,
  UpstreamSyncStatus,
} from '@/types';

export interface BreakdownViewProps {
  groupId: string;
  breakdown: BreakdownResponse | null;
  breakdownCycle: number;
  onCycleChange: (cycle: number, opts?: { replace?: boolean }) => void;
  poolFilter?: BreakdownPoolFilter;
  onPoolFilterChange?: (pool: BreakdownPoolFilter) => void;
  breakdownError?: unknown;
  breakdownLoading?: boolean;
  onRetryBreakdown?: () => void | Promise<void>;
  memberNames: Record<string, string>;
  members?: Array<{ user_id: string; display_name: string }>;
  currentUserId?: string | null;
  dashboardPools?: Record<PoolId, PoolSnapshot> | null;
  canManageGroup?: boolean;
  activeSubTab?: BreakdownSubTab;
  onSubTabChange?: (sub: BreakdownSubTab) => void;
  onNavigateEditRates?: () => void;
  adminRates?: ModelRates | null;
  adminUpstreamSync?: UpstreamSyncStatus | null;
  adminUpstreamPrices?: Record<string, UpstreamResolvedPrice> | null;
  observedModels?: readonly string[] | null;
  onSaveRates?: (next: ModelRates) => Promise<void>;
  onSyncUpstream?: () => Promise<AdminRatesSyncResponse | void>;
  onRefreshAdmin?: () => Promise<void>;
  notify?: (msg: string) => void;
}

export function BreakdownView({
  groupId,
  breakdown,
  breakdownCycle,
  onCycleChange,
  poolFilter: controlledPoolFilter,
  onPoolFilterChange,
  breakdownError,
  breakdownLoading = false,
  onRetryBreakdown,
  memberNames,
  members,
  currentUserId,
  dashboardPools = null,
  canManageGroup = false,
  activeSubTab,
  onSubTabChange,
  onNavigateEditRates,
  adminRates,
  adminUpstreamSync = null,
  adminUpstreamPrices = null,
  observedModels,
  onSaveRates,
  onSyncUpstream,
  onRefreshAdmin,
  notify,
}: BreakdownViewProps) {
  const [uncontrolledPoolFilter, setUncontrolledPoolFilter] = useState<BreakdownPoolFilter>('all');
  const poolFilter = controlledPoolFilter ?? uncontrolledPoolFilter;
  const setPoolFilter = onPoolFilterChange ?? setUncontrolledPoolFilter;
  const breakdownMode: BreakdownMode = poolFilter === 'all' ? 'calendar' : 'cycle';
  const expectedPoolId: PoolId | null = poolFilter === 'all' ? null : poolFilter;
  const userTouchedMembersRef = useRef(false);
  const prevGroupIdRef = useRef(groupId);
  const [selectedMembers, setSelectedMembers] = useState<string[]>(() =>
    currentUserId ? [currentUserId] : [],
  );
  const [eventsWindowSpan, setEventsWindowSpan] = useState<{
    windowStart: string;
    windowEnd: string;
  } | null>(null);

  const { t } = useI18n();
  const effectiveTimezone = useOptionalUserPreferences()?.effectiveTimezone;
  const currentSubTab = activeSubTab ?? 'usage';

  // Clear stale events span and reset member selection when switching groups
  useEffect(() => {
    setEventsWindowSpan(null);
    if (prevGroupIdRef.current !== groupId) {
      prevGroupIdRef.current = groupId;
      userTouchedMembersRef.current = false;
      setSelectedMembers(currentUserId ? [currentUserId] : []);
    }
  }, [groupId, breakdownCycle, poolFilter, breakdownMode, currentUserId]);

  useEffect(() => {
    if (currentSubTab !== 'events') {
      setEventsWindowSpan(null);
    }
  }, [currentSubTab]);

  // Apply async currentUserId default without overriding an explicit user choice
  useEffect(() => {
    if (!userTouchedMembersRef.current) {
      setSelectedMembers(currentUserId ? [currentUserId] : []);
    }
  }, [currentUserId]);

  const handleSelectedMembersChange = useCallback((next: string[]) => {
    userTouchedMembersRef.current = true;
    setSelectedMembers(next);
  }, []);

  const resolvedMembers = useMemo(() => {
    if (members && members.length > 0) return members;
    return Object.entries(memberNames).map(([user_id, display_name]) => ({
      user_id,
      display_name,
    }));
  }, [members, memberNames]);

  const memberFilterOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of resolvedMembers) {
      map.set(m.user_id, m.display_name);
    }
    if (breakdown) {
      for (const item of breakdown.items) {
        if (!map.has(item.user_id)) {
          map.set(item.user_id, memberNames[item.user_id] || item.user_id);
        }
      }
      if (breakdown.comparison) {
        for (const item of breakdown.comparison.items) {
          if (!map.has(item.user_id)) {
            map.set(item.user_id, memberNames[item.user_id] || item.user_id);
          }
        }
      }
    }
    for (const uid of selectedMembers) {
      if (!map.has(uid)) {
        map.set(uid, memberNames[uid] || uid);
      }
    }
    return Array.from(map.entries()).map(([value, label]) => ({ value, label }));
  }, [resolvedMembers, breakdown, memberNames, selectedMembers]);

  const isModeMatchedBreakdown = Boolean(
    breakdown &&
    (breakdown.mode ?? 'cycle') === breakdownMode &&
    (breakdown.pool_id ?? null) === expectedPoolId,
  );
  const minCycle = resolveEffectiveMinCycle(isModeMatchedBreakdown ? breakdown : null, poolFilter);
  const effectiveCycle = Math.max(breakdownCycle, minCycle);
  const matchingBreakdown =
    isModeMatchedBreakdown && breakdown?.cycle === effectiveCycle ? breakdown : null;

  const summaryUnpricedModels = useMemo(
    () => extractUnpricedModels(matchingBreakdown?.items ?? []),
    [matchingBreakdown?.items],
  );
  const ratesUnpricedModels = useMemo(
    () => extractUnpricedModels(breakdown?.items ?? []),
    [breakdown?.items],
  );
  const resolvedObservedModels = useMemo(() => {
    if (observedModels !== undefined) return observedModels;
    return (breakdown?.items ?? []).map((item) => item.model);
  }, [observedModels, breakdown?.items]);
  const navigateToRates =
    onNavigateEditRates ?? (onSubTabChange ? () => onSubTabChange('rates') : undefined);

  // Clamp breakdownCycle safely only after the active (mode, pool) response has loaded
  useEffect(() => {
    if (!isModeMatchedBreakdown) return;
    if (breakdownCycle < minCycle) {
      onCycleChange(minCycle, { replace: true });
    }
  }, [isModeMatchedBreakdown, breakdownCycle, minCycle, onCycleChange]);

  const activePoolMeta =
    breakdownMode === 'calendar' ? null : resolveActivePoolCycleMeta(matchingBreakdown, poolFilter);
  const dualPoolDivergence = useMemo(() => {
    if (breakdownMode === 'calendar') {
      return effectiveCycle === 0
        ? getDualPoolOfficialDivergence(dashboardPools, effectiveTimezone)
        : null;
    }
    return getDualPoolCycleDivergence(matchingBreakdown, poolFilter, effectiveTimezone);
  }, [
    breakdownMode,
    effectiveCycle,
    dashboardPools,
    matchingBreakdown,
    poolFilter,
    effectiveTimezone,
  ]);

  const isTruncatedCycle = Boolean(
    breakdownMode === 'cycle' &&
    activePoolMeta?.is_truncated &&
    (activePoolMeta.end_reason === 'early_reset' || activePoolMeta.end_reason === 'manual_reset'),
  );

  const canGoPrev = effectiveCycle > minCycle;
  const canGoNext = effectiveCycle < 0;

  const activeCycleSpan = useMemo(() => {
    if (breakdownMode === 'cycle' && activePoolMeta && activePoolMeta.duration_seconds > 0) {
      return formatCycleDateRange(
        activePoolMeta.cycle_start,
        activePoolMeta.cycle_end,
        effectiveTimezone,
      );
    }
    if (currentSubTab === 'events' && eventsWindowSpan) {
      return formatCycleDateRange(
        eventsWindowSpan.windowStart,
        eventsWindowSpan.windowEnd,
        effectiveTimezone,
      );
    }
    if (matchingBreakdown) {
      return formatCycleDateRange(
        matchingBreakdown.window_start,
        matchingBreakdown.cycle_end || matchingBreakdown.window_end,
        effectiveTimezone,
      );
    }
    return '';
  }, [
    breakdownMode,
    activePoolMeta,
    currentSubTab,
    eventsWindowSpan,
    matchingBreakdown,
    effectiveTimezone,
  ]);

  const renderCycleControls = () => (
    <div className="flex flex-wrap items-center gap-1.5">
      {minCycle === 0 ? (
        <div className="tnum inline-flex h-7 items-center gap-1.5 rounded-full bg-secondary px-3 text-xs">
          <span className="font-medium whitespace-nowrap text-foreground">
            {formatCycleLabel(t, 0, breakdownMode)}
          </span>
          {activeCycleSpan && (
            <span className="whitespace-nowrap text-muted-foreground">{activeCycleSpan}</span>
          )}
        </div>
      ) : (
        <nav
          aria-label={
            breakdownMode === 'calendar'
              ? t('breakdown.cycle.calendarNavAria')
              : t('breakdown.cycle.navAria')
          }
          className="flex flex-wrap items-center gap-1.5"
        >
          <div className="inline-flex h-7 items-center gap-0.5 rounded-full bg-secondary p-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-6"
              disabled={!canGoPrev}
              aria-label={t('breakdown.cycle.prevAria')}
              onClick={() => onCycleChange(Math.max(minCycle, effectiveCycle - 1))}
            >
              <ChevronLeft className="size-3.5" aria-hidden="true" />
            </Button>
            <div className="tnum flex items-center gap-1.5 px-1.5 text-xs">
              <span className="font-medium whitespace-nowrap text-foreground">
                {formatCycleLabel(t, effectiveCycle, breakdownMode)}
              </span>
              {activeCycleSpan && (
                <span className="whitespace-nowrap text-muted-foreground">{activeCycleSpan}</span>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-6"
              disabled={!canGoNext}
              aria-label={t('breakdown.cycle.nextAria')}
              onClick={() => onCycleChange(Math.min(0, effectiveCycle + 1))}
            >
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </Button>
          </div>

          {effectiveCycle < 0 && (
            <Button
              type="button"
              variant="secondary"
              size="pill-sm"
              onClick={() => onCycleChange(0)}
            >
              {breakdownMode === 'calendar'
                ? t('breakdown.cycle.calendarBackToCurrent')
                : t('breakdown.cycle.backToCurrent')}
            </Button>
          )}
        </nav>
      )}

      {dualPoolDivergence && (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="secondary"
                size="pill-sm"
                aria-label={t('breakdown.cycle.dualPoolAria')}
              />
            }
          >
            <Layers className="size-3" aria-hidden="true" />
            <span>{t('breakdown.cycle.dualPoolChip')}</span>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-auto min-w-58">
            <div className="p-1.5">
              <div className="mb-2 text-xs font-medium text-muted-foreground">
                {t('breakdown.cycle.dualPoolTitle')}
              </div>
              <div className="tnum flex flex-col gap-1.5 text-xs">
                <div className="flex items-center justify-between gap-4">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <span className="size-2 rounded-full bg-pool-gemini" aria-hidden="true" />
                    <span>Gemini</span>
                  </span>
                  <span className="text-muted-foreground">{dualPoolDivergence.geminiSpan}</span>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <span className="size-2 rounded-full bg-pool-3p" aria-hidden="true" />
                    <span>3P</span>
                  </span>
                  <span className="text-muted-foreground">{dualPoolDivergence.threePSpan}</span>
                </div>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      )}

      {isTruncatedCycle && activePoolMeta && (
        <Tooltip>
          <TooltipTrigger render={<Button type="button" variant="warning-pill" size="pill-sm" />}>
            <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
            <span>{t('breakdown.cycle.earlyReset')}</span>
          </TooltipTrigger>
          <TooltipContent>
            {t('breakdown.cycle.earlyResetTip', {
              duration: formatCycleDurationCompact(t, activePoolMeta.duration_seconds),
            })}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  );

  const renderPoolControls = () => (
    <Tabs value={poolFilter} onValueChange={(v) => setPoolFilter(v as 'all' | PoolId)}>
      <TabsList
        size="sm"
        tone={poolFilter === 'all' ? 'default' : poolFilter}
        aria-label={t('breakdown.filter.poolAria')}
      >
        <TabsTrigger value="all" size="sm">
          {t('breakdown.filter.allPools')}
        </TabsTrigger>
        <TabsTrigger value="gemini" size="sm" tone="gemini">
          <PoolBrandIcon poolId="gemini" className="size-3.5" />
          <span>Gemini</span>
        </TabsTrigger>
        <TabsTrigger value="3p" size="sm" tone="3p">
          <PoolBrandIcon poolId="3p" className="size-3.5" />
          <span>3P</span>
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );

  return (
    <div className="flex flex-col gap-5">
      <h1 className="sr-only">{t('breakdown.title')}</h1>

      {currentSubTab !== 'rates' && (
        <>
          <InsetHeaderLeading>
            <div className="hidden items-center sm:flex">{renderCycleControls()}</div>
          </InsetHeaderLeading>
          <InsetHeaderActions>
            <div className="hidden items-center sm:flex">{renderPoolControls()}</div>
          </InsetHeaderActions>

          {/* Compact Mobile Control Strip (< sm) */}
          <div className="flex flex-col gap-2.5 sm:hidden">
            {renderCycleControls()}
            {renderPoolControls()}
          </div>
        </>
      )}

      <div
        className={currentSubTab === 'usage' ? 'animate-tab-in flex flex-col gap-5' : 'hidden'}
        hidden={currentSubTab !== 'usage'}
      >
        <BreakdownSummaryTab
          breakdown={matchingBreakdown}
          cycle={effectiveCycle}
          mode={breakdownMode}
          breakdownError={breakdownError}
          breakdownLoading={breakdownLoading}
          onRetryBreakdown={onRetryBreakdown}
          memberNames={memberNames}
          memberOptions={memberFilterOptions}
          currentUserId={currentUserId}
          dashboardPools={dashboardPools}
          poolFilter={poolFilter}
          onPoolFilterChange={setPoolFilter}
          selectedMembers={selectedMembers}
          onSelectedMembersChange={handleSelectedMembersChange}
          unpricedModels={summaryUnpricedModels}
          onNavigateEditRates={navigateToRates}
        />
      </div>

      {currentSubTab === 'rates' && (
        <div className="animate-tab-in">
          {canManageGroup && onSaveRates && onRefreshAdmin ? (
            <ModelRatesView
              groupId={groupId}
              rates={adminRates ?? breakdown?.model_rates ?? null}
              upstreamSync={adminUpstreamSync}
              upstreamPrices={adminUpstreamPrices}
              observedModels={resolvedObservedModels}
              unpricedModels={ratesUnpricedModels}
              onSave={onSaveRates}
              onSyncUpstream={onSyncUpstream}
              onRefresh={onRefreshAdmin}
              notify={notify ?? (() => {})}
            />
          ) : breakdown ? (
            <ModelRatesView
              rates={breakdown.model_rates}
              upstreamSync={adminUpstreamSync}
              upstreamPrices={adminUpstreamPrices}
              observedModels={resolvedObservedModels}
              unpricedModels={ratesUnpricedModels}
              readOnly
              onEditClick={canManageGroup ? navigateToRates : undefined}
              onRefresh={async () => {}}
              notify={() => {}}
            />
          ) : breakdownError ? (
            <BreakdownErrorState
              error={breakdownError}
              loading={breakdownLoading}
              cycle={effectiveCycle}
              mode={breakdownMode}
              onRetry={onRetryBreakdown}
            />
          ) : (
            <BreakdownSkeleton />
          )}
        </div>
      )}

      {currentSubTab === 'events' && (
        <div className="animate-tab-in">
          <RecentEventsTab
            groupId={groupId}
            cycle={effectiveCycle}
            mode={breakdownMode}
            poolFilter={poolFilter}
            onPoolFilterChange={setPoolFilter}
            memberOptions={memberFilterOptions}
            selectedMembers={selectedMembers}
            onSelectedMembersChange={handleSelectedMembersChange}
            onWindowSpanResolved={setEventsWindowSpan}
          />
        </div>
      )}
    </div>
  );
}
