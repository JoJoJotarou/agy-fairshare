import { Layers, Users } from 'lucide-react';
import { useState } from 'react';
import { InsetHeaderActions, InsetHeaderLeading } from '@/components/InsetHeader';
import { HeroQuotaCard } from '@/components/overview/HeroQuotaCard';
import { MemberFairnessList } from '@/components/overview/MemberFairnessList';
import {
  formatOverviewWindowSpan,
  isOverviewWindowSyncing,
  resolveOverviewWindowForPool,
  summarizeOutdatedCliDevices,
} from '@/components/overview/overviewHelpers';
import {
  AdminOnboardingCard,
  CliUpgradeBanner,
  MemberOnboardingBanner,
  OverviewSkeleton,
  readDismissed,
  readDismissedCliUpgradeVersion,
  writeDismissed,
  writeDismissedCliUpgradeVersion,
} from '@/components/overview/OverviewOnboarding';
import { PoolWindowSwitcher } from '@/components/overview/PoolWindowSwitcher';
import { EmptyStateCard } from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useNowTick } from '@/hooks/useHubData';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { DashboardResponse, DeviceRecord, PoolId, WindowType } from '@/types';
import { formatCountdown } from '@/utils';

export interface OverviewViewProps {
  dashboard: DashboardResponse | null;
  isOperator: boolean;
  canManageGroup?: boolean;
  currentUserId?: string | null;
  activeDeviceCount?: number;
  myActiveDeviceCount?: number | null;
  myActiveDevices?: DeviceRecord[];
  myGoogleEmail?: string | null;
  onNavigateManageMembers?: () => void;
  onNavigateManageDevices?: () => void;
  onNavigateMyDevices?: () => void;
  onOpenHelp?: () => void;
}

export function OverviewView({
  dashboard,
  isOperator,
  canManageGroup = isOperator,
  currentUserId,
  activeDeviceCount,
  myActiveDeviceCount,
  myActiveDevices = [],
  myGoogleEmail,
  onNavigateManageMembers,
  onNavigateManageDevices,
  onNavigateMyDevices,
  onOpenHelp,
}: OverviewViewProps) {
  const [pool, setPool] = useState<PoolId>('gemini');
  const [winByPool, setWinByPool] = useState<Record<PoolId, WindowType | null>>({
    gemini: null,
    '3p': null,
  });
  const [dismissedAdminKey, setDismissedAdminKey] = useState<string | null>(null);
  const [dismissedMemberKey, setDismissedMemberKey] = useState<string | null>(null);
  const [dismissedCliVersion, setDismissedCliVersion] = useState<string | null>(() =>
    readDismissedCliUpgradeVersion(),
  );
  const nowMs = useNowTick();
  const { locale, t } = useI18n();
  const effectiveTimezone = useOptionalUserPreferences()?.effectiveTimezone;

  if (!dashboard) {
    return <OverviewSkeleton />;
  }

  if (dashboard.empty_members || !dashboard.state) {
    return (
      <div className="mx-auto max-w-130 py-4">
        <h1 className="sr-only">{t('overview.title')}</h1>
        <EmptyStateCard
          icon={<Users className="size-5" aria-hidden="true" />}
          title={t('overview.emptyMembers.title')}
          description={t('overview.emptyMembers.description')}
          action={
            canManageGroup &&
            onNavigateManageMembers && (
              <Button type="button" size="sm" onClick={onNavigateManageMembers}>
                {t('overview.emptyMembers.cta')}
              </Button>
            )
          }
        />
      </div>
    );
  }

  const state = dashboard.state;
  const activePoolState = state.pools[pool];
  const win = resolveOverviewWindowForPool(activePoolState, winByPool[pool]);
  const handleWinChange = (nextWin: WindowType) => {
    setWinByPool((prev) => ({ ...prev, [pool]: nextWin }));
  };
  const activeSnap = win === '5h' ? activePoolState.w5h : activePoolState.w7d;
  const activeRows = dashboard.member_rows[pool] ?? [];
  const onlineMap = new Map(
    state.members_online.map((m) => [m.user_id, m.logs_flushed_until ?? m.last_seen_at]),
  );

  const adminDismissKey = `fs_onboard_admin_${state.group_id}`;
  const memberDismissKey = `fs_onboard_member_${state.group_id}`;
  const isAdminDismissed = dismissedAdminKey === adminDismissKey || readDismissed(adminDismissKey);
  const isMemberDismissed =
    dismissedMemberKey === memberDismissKey || readDismissed(memberDismissKey);
  const total7dUsd =
    (dashboard.member_rows.gemini ?? []).reduce(
      (s, r) => s + (r.w7d.user_quota_usd || 0) + (r.w7d.user_api_usd || 0),
      0,
    ) +
    (dashboard.member_rows['3p'] ?? []).reduce(
      (s, r) => s + (r.w7d.user_quota_usd || 0) + (r.w7d.user_api_usd || 0),
      0,
    );
  const total7dLoggedPct =
    (state.pools.gemini.w7d.logged_group_used_pct || 0) +
    (state.pools['3p'].w7d.logged_group_used_pct || 0);
  const showAdminZeroState =
    Boolean(canManageGroup) &&
    activeDeviceCount === 0 &&
    total7dUsd === 0 &&
    total7dLoggedPct === 0 &&
    !isAdminDismissed;
  const showMemberZeroState =
    !showAdminZeroState && myActiveDeviceCount === 0 && !isMemberDismissed;
  const outdatedCliSummary = summarizeOutdatedCliDevices(myActiveDevices);
  const showCliUpgradeBanner =
    !showAdminZeroState &&
    !showMemberZeroState &&
    outdatedCliSummary !== null &&
    dismissedCliVersion !== outdatedCliSummary.targetVersion;

  const activeWindowSpan = formatOverviewWindowSpan(activeSnap, win, effectiveTimezone);
  const windowGroups = [
    {
      winKey: '7d' as const,
      titleKey: 'overview.cycle.dualPool7dTitle' as const,
      rows: [
        {
          poolId: 'gemini' as const,
          label: 'Gemini',
          dotClass: 'bg-pool-gemini',
          snap: state.pools.gemini.w7d,
        },
        {
          poolId: '3p' as const,
          label: '3P',
          dotClass: 'bg-pool-3p',
          snap: state.pools['3p'].w7d,
        },
      ],
    },
    {
      winKey: '5h' as const,
      titleKey: 'overview.cycle.dualPool5hTitle' as const,
      rows: [
        {
          poolId: 'gemini' as const,
          label: 'Gemini',
          dotClass: 'bg-pool-gemini',
          snap: state.pools.gemini.w5h,
        },
        {
          poolId: '3p' as const,
          label: '3P',
          dotClass: 'bg-pool-3p',
          snap: state.pools['3p'].w5h,
        },
      ],
    },
  ];

  const renderCycleControls = () => (
    <div className="flex flex-wrap items-center gap-1.5">
      <div className="tnum inline-flex h-7 items-center gap-1.5 rounded-full bg-secondary px-3 text-xs">
        <span className="font-medium whitespace-nowrap text-foreground">
          {win === '7d' ? t('breakdown.cycle.current') : t('overview.cycle.currentWindow')}
        </span>
        <span className="whitespace-nowrap text-muted-foreground">
          {activeWindowSpan ??
            (isOverviewWindowSyncing(activeSnap)
              ? t('overview.cycle.syncing')
              : t('overview.cycle.idle'))}
        </span>
      </div>

      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="secondary"
              size="pill-sm"
              aria-label={t('overview.cycle.dualPoolAria')}
            />
          }
        >
          <Layers className="size-3" aria-hidden="true" />
          <span>{t('breakdown.cycle.dualPoolChip')}</span>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-auto min-w-72">
          <div className="flex flex-col gap-3 p-1.5">
            {windowGroups.map((group) => (
              <div key={group.winKey}>
                <div className="mb-1.5 text-xs font-medium text-muted-foreground">
                  {t(group.titleKey)}
                </div>
                <div className="tnum flex flex-col gap-2 text-xs">
                  {group.rows.map((row) => {
                    const span = formatOverviewWindowSpan(
                      row.snap,
                      group.winKey,
                      effectiveTimezone,
                    );
                    return (
                      <div key={row.poolId} className="flex items-start justify-between gap-4">
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          <span
                            className={cn('size-2 rounded-full', row.dotClass)}
                            aria-hidden="true"
                          />
                          <span>{row.label}</span>
                        </span>
                        {span ? (
                          <div className="tnum flex flex-col items-end text-right">
                            <span className="whitespace-nowrap text-foreground">{span}</span>
                            <span className="whitespace-nowrap text-muted-foreground">
                              {formatCountdown(row.snap.reset_at, nowMs, locale)}
                            </span>
                          </div>
                        ) : (
                          <span className="tnum text-right whitespace-nowrap text-muted-foreground">
                            {isOverviewWindowSyncing(row.snap)
                              ? t('overview.cycle.syncing')
                              : t('overview.cycle.idle')}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );

  return (
    <div className="flex flex-col gap-5">
      <h1 className="sr-only">{t('overview.title')}</h1>

      {showAdminZeroState && (
        <AdminOnboardingCard
          onOpenHelp={onOpenHelp}
          onNavigateManageMembers={onNavigateManageMembers}
          onNavigateManageDevices={
            myActiveDeviceCount !== null && onNavigateMyDevices
              ? onNavigateMyDevices
              : (onNavigateManageMembers ?? onNavigateManageDevices)
          }
          onDismiss={() => {
            writeDismissed(adminDismissKey);
            setDismissedAdminKey(adminDismissKey);
          }}
        />
      )}

      {showMemberZeroState && (
        <MemberOnboardingBanner
          myGoogleEmail={myGoogleEmail}
          onNavigateMyDevices={onNavigateMyDevices}
          onOpenHelp={onOpenHelp}
          onDismiss={() => {
            writeDismissed(memberDismissKey);
            setDismissedMemberKey(memberDismissKey);
          }}
        />
      )}

      {showCliUpgradeBanner && outdatedCliSummary && (
        <CliUpgradeBanner
          summary={outdatedCliSummary}
          onDismiss={() => {
            writeDismissedCliUpgradeVersion(outdatedCliSummary.targetVersion);
            setDismissedCliVersion(outdatedCliSummary.targetVersion);
          }}
        />
      )}

      <InsetHeaderLeading>
        <div className="hidden items-center sm:flex">{renderCycleControls()}</div>
      </InsetHeaderLeading>

      <InsetHeaderActions>
        <div className="hidden items-center sm:flex">
          <PoolWindowSwitcher
            pool={pool}
            onPoolChange={setPool}
            win={win}
            onWinChange={handleWinChange}
            compact
          />
        </div>
      </InsetHeaderActions>

      <div className="flex flex-col gap-2.5 sm:hidden">
        {renderCycleControls()}
        <PoolWindowSwitcher
          pool={pool}
          onPoolChange={setPool}
          win={win}
          onWinChange={handleWinChange}
        />
      </div>

      <div className="flex flex-col gap-5">
        <HeroQuotaCard
          activeSnap={activeSnap}
          w7dSnap={activePoolState.w7d}
          activeRows={activeRows}
          win={win}
          nowMs={nowMs}
        />

        <MemberFairnessList
          rows={activeRows}
          win={win}
          currentUserId={currentUserId}
          isOperator={isOperator}
          stateUserId={state.user_id}
          onlineMap={onlineMap}
          nowMs={nowMs}
        />
      </div>
    </div>
  );
}
