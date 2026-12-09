import { useEffect, useMemo, useState } from 'react';
import {
  BreakdownErrorState,
  BreakdownSkeleton,
  BreakdownSummaryTab,
} from '@/components/breakdown/BreakdownSummaryTab';
import { BREAKDOWN_RANGE_OPTIONS, formatWindowSpan } from '@/components/breakdown/rangeUtils';
import { RecentEventsTab } from '@/components/breakdown/RecentEventsTab';
import { ModelRatesView } from '@/components/ModelRatesView';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { BreakdownSubTab } from '@/hooks/useHubData';
import { useI18n } from '@/i18n';
import type { BreakdownRange, BreakdownResponse } from '@/types';

export interface BreakdownViewProps {
  groupId: string;
  groupTimezone?: string | null;
  breakdown: BreakdownResponse | null;
  breakdownRange: BreakdownRange;
  onRangeChange: (range: BreakdownRange) => void;
  breakdownError?: unknown;
  breakdownLoading?: boolean;
  onRetryBreakdown?: () => void | Promise<void>;
  memberNames: Record<string, string>;
  members?: Array<{ user_id: string; display_name: string }>;
  canManageGroup?: boolean;
  activeSubTab?: BreakdownSubTab;
  onSubTabChange?: (sub: BreakdownSubTab) => void;
  onNavigateEditRates?: () => void;
}

export function BreakdownView({
  groupId,
  groupTimezone,
  breakdown,
  breakdownRange,
  onRangeChange,
  breakdownError,
  breakdownLoading = false,
  onRetryBreakdown,
  memberNames,
  members,
  canManageGroup = false,
  activeSubTab,
  onSubTabChange,
  onNavigateEditRates,
}: BreakdownViewProps) {
  const [localSubTab, setLocalSubTab] = useState<BreakdownSubTab>('usage');
  const [eventsWindowSpan, setEventsWindowSpan] = useState<{
    windowStart: string;
    windowEnd: string;
  } | null>(null);

  const { locale, t } = useI18n();
  const currentSubTab = activeSubTab ?? localSubTab;
  const handleSubTabChange = onSubTabChange ?? setLocalSubTab;

  // Clear stale events span when switching group, range, or leaving events tab
  useEffect(() => {
    setEventsWindowSpan(null);
  }, [groupId, breakdownRange]);

  useEffect(() => {
    if (currentSubTab !== 'events') {
      setEventsWindowSpan(null);
    }
  }, [currentSubTab]);

  const resolvedMembers = useMemo(() => {
    if (members && members.length > 0) return members;
    return Object.entries(memberNames).map(([user_id, display_name]) => ({
      user_id,
      display_name,
    }));
  }, [members, memberNames]);

  const activeWindowSpan = useMemo(() => {
    if (currentSubTab === 'events') {
      if (!eventsWindowSpan) return '';
      return formatWindowSpan(
        eventsWindowSpan.windowStart,
        eventsWindowSpan.windowEnd,
        breakdownRange,
        groupTimezone,
        locale,
      );
    }
    if (breakdown && breakdown.range === breakdownRange) {
      return formatWindowSpan(
        breakdown.window_start,
        breakdown.window_end,
        breakdownRange,
        groupTimezone,
        locale,
      );
    }
    return '';
  }, [currentSubTab, eventsWindowSpan, breakdown, breakdownRange, groupTimezone, locale]);

  return (
    <div className="flex flex-col gap-5">
      <h1 className="sr-only">{t('breakdown.title')}</h1>

      {/* Sub-tabs + Time-Range Selector */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={currentSubTab} onValueChange={(v) => handleSubTabChange(v as BreakdownSubTab)}>
          <TabsList aria-label={t('breakdown.subtabsAria')}>
            <TabsTrigger value="usage">{t('breakdown.tab.usage')}</TabsTrigger>
            <TabsTrigger value="events">{t('breakdown.tab.events')}</TabsTrigger>
            <TabsTrigger value="rates">{t('breakdown.tab.rates')}</TabsTrigger>
          </TabsList>
        </Tabs>

        {currentSubTab !== 'rates' && (
          <div className="flex flex-wrap items-center gap-2.5">
            <Tabs value={breakdownRange} onValueChange={(v) => onRangeChange(v as BreakdownRange)}>
              <TabsList size="sm" aria-label={t('breakdown.rangeAria')}>
                {BREAKDOWN_RANGE_OPTIONS.map((opt) => (
                  <TabsTrigger key={opt.value} value={opt.value} size="sm">
                    {t(opt.labelKey)}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            {activeWindowSpan && (
              <span className="tnum text-xs text-muted-foreground">{activeWindowSpan}</span>
            )}
          </div>
        )}
      </div>

      <div
        className={currentSubTab === 'usage' ? 'flex flex-col gap-5' : 'hidden'}
        hidden={currentSubTab !== 'usage'}
      >
        <BreakdownSummaryTab
          breakdown={breakdown}
          range={breakdownRange}
          breakdownError={breakdownError}
          breakdownLoading={breakdownLoading}
          onRetryBreakdown={onRetryBreakdown}
          memberNames={memberNames}
        />
      </div>

      {currentSubTab === 'rates' &&
        (breakdown ? (
          <ModelRatesView
            rates={breakdown.model_rates}
            readOnly
            onEditClick={canManageGroup ? onNavigateEditRates : undefined}
            onRefresh={async () => {}}
            notify={() => {}}
          />
        ) : breakdownError ? (
          <BreakdownErrorState
            error={breakdownError}
            loading={breakdownLoading}
            range={breakdownRange}
            onRetry={onRetryBreakdown}
          />
        ) : (
          <BreakdownSkeleton />
        ))}

      {currentSubTab === 'events' && (
        <RecentEventsTab
          groupId={groupId}
          range={breakdownRange}
          groupTimezone={groupTimezone}
          members={resolvedMembers}
          onWindowSpanResolved={setEventsWindowSpan}
        />
      )}
    </div>
  );
}
