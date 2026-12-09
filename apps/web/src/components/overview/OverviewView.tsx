import { Users } from 'lucide-react';
import { useState } from 'react';
import { HeroQuotaCard } from '@/components/overview/HeroQuotaCard';
import { MemberFairnessList } from '@/components/overview/MemberFairnessList';
import {
  AdminOnboardingCard,
  MemberOnboardingBanner,
  OverviewSkeleton,
  readDismissed,
  writeDismissed,
} from '@/components/overview/OverviewOnboarding';
import { PoolWindowSwitcher } from '@/components/overview/PoolWindowSwitcher';
import { EmptyStateCard } from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import { useNowTick } from '@/hooks/useHubData';
import { useI18n } from '@/i18n';
import type { DashboardResponse, PoolId, WindowType } from '@/types';

export interface OverviewViewProps {
  dashboard: DashboardResponse | null;
  isOperator: boolean;
  canManageGroup?: boolean;
  currentUserId?: string | null;
  activeDeviceCount?: number;
  myActiveDeviceCount?: number | null;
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
  myGoogleEmail,
  onNavigateManageMembers,
  onNavigateManageDevices,
  onNavigateMyDevices,
  onOpenHelp,
}: OverviewViewProps) {
  const [pool, setPool] = useState<PoolId>('gemini');
  const [win, setWin] = useState<WindowType>('5h');
  const [dismissedAdminKey, setDismissedAdminKey] = useState<string | null>(null);
  const [dismissedMemberKey, setDismissedMemberKey] = useState<string | null>(null);
  const nowMs = useNowTick();
  const { t } = useI18n();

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
  const showMemberZeroState = !canManageGroup && myActiveDeviceCount === 0 && !isMemberDismissed;

  return (
    <div className="flex flex-col gap-5">
      <h1 className="sr-only">{t('overview.title')}</h1>

      {showAdminZeroState && (
        <AdminOnboardingCard
          onOpenHelp={onOpenHelp}
          onNavigateManageMembers={onNavigateManageMembers}
          onNavigateManageDevices={onNavigateManageDevices}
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

      <PoolWindowSwitcher
        pool={pool}
        onPoolChange={setPool}
        win={win}
        onWinChange={setWin}
        activePoolState={activePoolState}
        activeSnap={activeSnap}
        nowMs={nowMs}
      />

      <HeroQuotaCard activeSnap={activeSnap} activeRows={activeRows} win={win} nowMs={nowMs} />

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
  );
}
