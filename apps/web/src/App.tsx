import { Archive, RotateCcw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { BreakdownView } from '@/components/breakdown/BreakdownView';
import { CreateGroupModal } from '@/components/CreateGroupModal';
import { DevicesView } from '@/components/DevicesView';
import { GroupSettingsView } from '@/components/GroupSettingsView';
import { HelpGuideModal } from '@/components/GuideAndEnrollModals';
import { BrandMark, Header } from '@/components/Header';
import { LoginScreen } from '@/components/LoginScreen';
import { MembersSharesView } from '@/components/MembersSharesView';
import { ModelRatesView } from '@/components/ModelRatesView';
import { OverviewView } from '@/components/overview/OverviewView';
import {
  ActionIconButton,
  ConfirmDialog,
  EmptyStateCard,
  PlanTierBadge,
} from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  consumeLoginTokenFromHash,
  hasHashToken,
  HubSWRProvider,
  type SettingsSubTab,
  useHubWorkspace,
} from '@/hooks/useHubData';
import { useI18n } from '@/i18n';
import type { GroupSummary } from '@/types';

function BootingShell() {
  const { t } = useI18n();
  return (
    <>
      <div
        className="sticky top-0 z-40 border-b border-border bg-background/85 backdrop-blur-md"
        aria-hidden="true"
      >
        <div className="mx-auto flex h-14 max-w-260 items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <BrandMark />
            <div className="hidden h-5 w-28 rounded-full bg-muted sm:block" />
            <div className="hidden h-7 w-44 rounded-full bg-muted md:block" />
          </div>
          <div className="flex items-center gap-1.5">
            <div className="h-8 w-24 rounded-full bg-muted" />
            <div className="size-8 rounded-full bg-muted" />
            <div className="size-8 rounded-full bg-muted" />
            <div className="size-8 rounded-full bg-muted" />
          </div>
        </div>
        <div className="flex h-10 items-center gap-2 border-t border-border/70 px-4 py-1.5 md:hidden">
          <div className="h-6 w-14 rounded-full bg-muted" />
          <div className="h-6 w-18 rounded-full bg-muted" />
          <div className="h-6 w-14 rounded-full bg-muted" />
        </div>
      </div>
      <main
        id="main-content"
        aria-busy="true"
        aria-label={t('app.loadingDashboardAria')}
        className="mx-auto max-w-260 px-4 pt-5 pb-10 sm:px-6 sm:pt-7 sm:pb-12"
      >
        <div className="flex flex-col gap-5">
          <div className="h-9 w-48 rounded-full bg-muted" />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="h-40 rounded-2xl bg-card" />
            <div className="h-40 rounded-2xl bg-card" />
          </div>
          <div className="h-52 rounded-2xl bg-card" />
        </div>
      </main>
    </>
  );
}

function EmptyOperatorGroupsState({
  archivedGroups,
  onOpenCreate,
  onGroupsChanged,
  onSelectGroup,
  notify,
}: {
  archivedGroups: GroupSummary[];
  onOpenCreate: () => void;
  onGroupsChanged: () => Promise<void>;
  onSelectGroup: (groupId: string) => void;
  notify: (msg: string) => void;
}) {
  const { t } = useI18n();
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletingGroup, setDeletingGroup] = useState<GroupSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  async function handleRestore(g: GroupSummary) {
    setRestoringId(g.group_id);
    try {
      await hubApi.updateGroup(g.group_id, { status: 'active' });
      notify(t('header.group.restoredToast', { name: g.group_name }));
      await onGroupsChanged();
      onSelectGroup(g.group_id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('header.group.restoreFailed'));
    } finally {
      setRestoringId(null);
    }
  }

  async function handleDelete() {
    if (!deletingGroup) return;
    setDeleteBusy(true);
    try {
      await hubApi.deleteGroup(deletingGroup.group_id);
      notify(t('header.group.deletedToast', { name: deletingGroup.group_name }));
      setDeletingGroup(null);
      await onGroupsChanged();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('header.group.deleteFailed'));
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="mx-auto flex max-w-130 flex-col gap-5 py-6">
      <section className="rounded-2xl bg-card px-6 py-10 text-center">
        <h1 className="text-base font-semibold text-foreground">{t('app.emptyGroups.title')}</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          {t('app.emptyGroups.description')}
        </p>
        <Button type="button" className="mt-5" onClick={onOpenCreate}>
          {t('app.emptyGroups.create')}
        </Button>
      </section>

      {archivedGroups.length > 0 && (
        <section className="rounded-2xl bg-card p-4">
          <h2 className="text-xs font-medium text-muted-foreground">
            {t('header.group.archived', { count: archivedGroups.length })}
          </h2>
          <div className="mt-2 flex flex-col divide-y divide-border">
            {archivedGroups.map((g) => (
              <div key={g.group_id} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">{g.group_name}</div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <PlanTierBadge tier={g.plan_tier} size="xs" />
                    <span>{t('header.group.memberCount', { count: g.member_count })}</span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={restoringId === g.group_id}
                    onClick={() => void handleRestore(g)}
                  >
                    <RotateCcw className="size-3" />
                    {restoringId === g.group_id
                      ? t('app.emptyGroups.restoring')
                      : t('app.emptyGroups.restore')}
                  </Button>
                  <ActionIconButton
                    label={t('header.group.deleteAria', { name: g.group_name })}
                    size="icon-xs"
                    destructive
                    onClick={() => setDeletingGroup(g)}
                  >
                    <Trash2 className="size-3.5" />
                  </ActionIconButton>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <ConfirmDialog
        open={Boolean(deletingGroup)}
        title={t('header.group.deleteConfirmTitle')}
        description={t('header.group.deleteConfirmDesc', {
          name: deletingGroup?.group_name ?? '',
        })}
        confirmLabel={t('header.group.deleteConfirmBtn')}
        danger
        busy={deleteBusy}
        onConfirm={handleDelete}
        onCancel={() => setDeletingGroup(null)}
      />
    </div>
  );
}

function AppShell({
  sessionReady,
  explicitGuest,
  loginErr,
  onSetSessionReady,
  onSetExplicitGuest,
  onSetLoginErr,
  notify,
}: {
  sessionReady: boolean;
  explicitGuest: boolean;
  loginErr: string | null;
  onSetSessionReady: (ready: boolean) => void;
  onSetExplicitGuest: (guest: boolean) => void;
  onSetLoginErr: (err: string | null) => void;
  notify: (msg: string) => void;
}) {
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [showHelpGuide, setShowHelpGuide] = useState(false);
  const { t } = useI18n();

  const ws = useHubWorkspace({
    sessionReady,
    explicitGuest,
    onSetSessionReady,
    onSetExplicitGuest,
    onSetLoginErr,
    notify,
  });

  if (ws.authState === 'booting') {
    return <BootingShell />;
  }

  if (ws.authState !== 'authed') {
    return (
      <>
        <LoginScreen
          initialError={loginErr}
          onLoginSuccess={ws.handleLoginSuccess}
          onOpenHelp={() => setShowHelpGuide(true)}
        />
        <HelpGuideModal
          open={showHelpGuide}
          onClose={() => setShowHelpGuide(false)}
          notify={notify}
        />
      </>
    );
  }

  const dashboard = ws.dashboardQ.data ?? null;
  const breakdown = ws.breakdownQ.data ?? null;
  const adminOverview = ws.adminQ.data ?? null;
  const myDevices = ws.myDevicesQ.data?.devices ?? [];
  const myDevicesEmail = ws.myDevicesQ.data?.google_email ?? null;
  const activeMyDeviceCount = myDevices.filter((d) => d.status === 'active').length;
  const gid = ws.currentGroup?.group_id ?? null;
  const adminMember = ws.isOperator
    ? (adminOverview?.members.find((m) => m.status !== 'removed' && m.role === 'admin') ?? null)
    : null;
  const headerMe =
    ws.isOperator && adminMember
      ? {
          user_id: adminMember.user_id,
          display_name: adminMember.display_name,
          role: 'admin' as const,
          is_operator: true,
          group_id: gid ?? '',
          google_email: adminMember.google_email ?? null,
        }
      : ws.me?.is_operator && !ws.me.user_id
        ? {
            ...ws.me,
            display_name: t('header.account.admin'),
          }
        : ws.me;
  const currentUserId = adminMember?.user_id ?? (!ws.isOperator ? (ws.me?.user_id ?? null) : null);

  return (
    <>
      <Header
        tab={ws.tab}
        onTabChange={(next) => {
          ws.navigate({
            tab: next,
            ...(next === 'settings' && ws.tab !== 'settings' ? { settingsSub: 'general' } : {}),
          });
        }}
        isOperator={ws.isOperator}
        canManageGroup={ws.canManageGroup}
        me={headerMe}
        myDevicesEmail={myDevicesEmail}
        activeGroups={ws.activeGroups}
        archivedGroups={ws.archivedGroups}
        currentGroup={ws.currentGroup}
        onSelectGroup={ws.setSelectedGroupId}
        onOpenCreateGroup={() => setShowCreateGroup(true)}
        onNavigateManageMembers={() => {
          ws.navigate({ tab: 'settings', settingsSub: 'members' });
        }}
        onGroupsChanged={async () => {
          await ws.groupsQ.mutate();
        }}
        onOpenHelpGuide={() => setShowHelpGuide(true)}
        onRefresh={ws.refreshActive}
        onPrefetchBreakdown={ws.prefetchBreakdown}
        onLogout={async () => {
          setShowHelpGuide(false);
          await ws.handleLogout();
        }}
        notify={notify}
        syncing={ws.syncing}
        onlineList={dashboard?.state?.members_online ?? []}
      />

      <main
        id="main-content"
        className="mx-auto max-w-260 px-4 pt-5 pb-10 sm:px-6 sm:pt-7 sm:pb-12"
      >
        {ws.isOperator && ws.activeGroups.length === 0 ? (
          <EmptyOperatorGroupsState
            archivedGroups={ws.archivedGroups}
            onOpenCreate={() => setShowCreateGroup(true)}
            onGroupsChanged={async () => {
              await ws.groupsQ.mutate();
            }}
            onSelectGroup={ws.setSelectedGroupId}
            notify={notify}
          />
        ) : !ws.isOperator && !gid ? (
          <EmptyStateCard
            icon={<Archive className="size-5 text-muted-foreground" />}
            title={t('app.groupArchived.title')}
            description={t('app.groupArchived.description')}
          />
        ) : (
          <>
            {ws.tab === 'overview' && gid && (
              <OverviewView
                key={gid}
                dashboard={dashboard}
                isOperator={ws.isOperator}
                canManageGroup={ws.canManageGroup}
                currentUserId={currentUserId}
                activeDeviceCount={
                  adminOverview
                    ? adminOverview.devices.filter((d) => d.status === 'active').length
                    : ws.currentGroup?.device_count
                }
                myActiveDeviceCount={
                  !ws.isOperator && ws.myDevicesQ.data !== undefined ? activeMyDeviceCount : null
                }
                myGoogleEmail={ws.me?.google_email || myDevicesEmail}
                onNavigateManageMembers={() => {
                  ws.navigate({ tab: 'settings', settingsSub: 'members' });
                }}
                onNavigateManageDevices={() => {
                  ws.navigate({ tab: 'settings', settingsSub: 'devices' });
                }}
                onNavigateMyDevices={() => ws.navigate({ tab: 'my-devices' })}
                onOpenHelp={() => setShowHelpGuide(true)}
              />
            )}

            {ws.tab === 'breakdown' && gid && (
              <BreakdownView
                key={gid}
                groupId={gid}
                groupTimezone={
                  ws.currentGroup?.group_timezone ?? adminOverview?.group_config?.group_timezone
                }
                breakdown={breakdown}
                breakdownRange={ws.breakdownRange}
                onRangeChange={ws.setBreakdownRange}
                breakdownError={ws.breakdownError}
                breakdownLoading={ws.breakdownQ.isValidating}
                onRetryBreakdown={ws.retryBreakdown}
                memberNames={ws.memberNameMap}
                members={(adminOverview?.members ?? dashboard?.state?.members_online ?? [])
                  .filter((m) => m.status === 'active')
                  .map((m) => ({ user_id: m.user_id, display_name: m.display_name }))}
                canManageGroup={ws.canManageGroup}
                activeSubTab={ws.breakdownSub}
                onSubTabChange={ws.setBreakdownSub}
                onNavigateEditRates={() => {
                  ws.navigate({ tab: 'settings', settingsSub: 'rates' });
                }}
              />
            )}

            {ws.tab === 'my-devices' && !ws.isOperator && gid && (
              <DevicesView
                key={`me-${gid}`}
                mode="member"
                groupId={gid}
                devices={myDevices}
                myGoogleEmail={ws.me?.google_email || myDevicesEmail}
                onRefresh={async () => {
                  await ws.myDevicesQ.mutate();
                }}
                notify={notify}
              />
            )}

            {ws.tab === 'settings' && ws.canManageGroup && gid && (
              <div>
                <div className="mb-5">
                  <Tabs
                    value={ws.settingsSub}
                    onValueChange={(v) => ws.setSettingsSub(v as SettingsSubTab)}
                  >
                    <TabsList aria-label={t('app.settings.tabAria')}>
                      <TabsTrigger value="general">{t('app.settings.general')}</TabsTrigger>
                      <TabsTrigger value="members">{t('app.settings.members')}</TabsTrigger>
                      <TabsTrigger value="devices">{t('app.settings.devices')}</TabsTrigger>
                      <TabsTrigger value="rules">{t('app.settings.rules')}</TabsTrigger>
                      <TabsTrigger value="rates">{t('app.settings.rates')}</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
                {!adminOverview && (
                  <div className="flex flex-col gap-4" aria-hidden="true">
                    <div className="h-14 rounded-2xl bg-card" />
                    <div className="h-56 rounded-2xl bg-card" />
                  </div>
                )}
                {ws.settingsSub === 'members' && adminOverview && (
                  <MembersSharesView
                    key={`members-${gid}`}
                    groupId={gid}
                    members={adminOverview.members}
                    groupConfig={adminOverview.group_config}
                    currentUserId={currentUserId}
                    onRefresh={ws.refreshAdmin}
                    notify={notify}
                  />
                )}
                {ws.settingsSub === 'devices' && adminOverview && (
                  <DevicesView
                    key={`devices-${gid}`}
                    mode="admin"
                    groupId={gid}
                    devices={adminOverview.devices}
                    members={adminOverview.members}
                    onRefresh={ws.refreshAdmin}
                    notify={notify}
                  />
                )}
                {(ws.settingsSub === 'rules' || ws.settingsSub === 'general') && adminOverview && (
                  <GroupSettingsView
                    key={`settings-${gid}`}
                    section={ws.settingsSub}
                    groupId={gid}
                    groupConfig={adminOverview.group_config}
                    windows={adminOverview.windows}
                    isOperator={ws.isOperator}
                    onRefresh={ws.refreshAdmin}
                    onGroupDeleted={async () => {
                      ws.navigate({ groupId: null, tab: 'overview' }, { replace: true });
                      await ws.groupsQ.mutate();
                    }}
                    notify={notify}
                  />
                )}
                {ws.settingsSub === 'rates' && adminOverview && (
                  <ModelRatesView
                    key={`rates-${gid}`}
                    groupId={gid}
                    rates={adminOverview.model_rates}
                    onSave={async (next) => {
                      await hubApi.updateGroupRates(gid, next);
                    }}
                    onRefresh={ws.refreshAdmin}
                    notify={notify}
                  />
                )}
              </div>
            )}
          </>
        )}
      </main>

      <CreateGroupModal
        open={showCreateGroup}
        onClose={() => setShowCreateGroup(false)}
        onCreated={async (created) => {
          setShowCreateGroup(false);
          await ws.groupsQ.mutate();
          ws.navigate({ groupId: created.group_id, tab: 'overview' });
        }}
        notify={notify}
      />
      <HelpGuideModal
        open={showHelpGuide}
        onClose={() => setShowHelpGuide(false)}
        notify={notify}
      />
    </>
  );
}

const TOAST_DURATION_MS = 5000;

export function App() {
  const { t } = useI18n();
  const [sessionReady, setSessionReady] = useState<boolean>(() => !hasHashToken());
  const [explicitGuest, setExplicitGuest] = useState(false);
  const [loginErr, setLoginErr] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const toastStartedAtRef = useRef<number>(0);
  const toastRemainingRef = useRef<number>(TOAST_DURATION_MS);
  const toastPausedRef = useRef<boolean>(false);

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  const startToastTimer = useCallback(
    (delayMs: number) => {
      clearToastTimer();
      toastStartedAtRef.current = Date.now();
      toastTimerRef.current = window.setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, delayMs);
    },
    [clearToastTimer],
  );

  const notify = useCallback(
    (msg: string) => {
      setToast(msg);
      toastRemainingRef.current = TOAST_DURATION_MS;
      if (!toastPausedRef.current) {
        startToastTimer(TOAST_DURATION_MS);
      }
    },
    [startToastTimer],
  );

  const pauseToast = useCallback(() => {
    if (toastPausedRef.current) return;
    toastPausedRef.current = true;
    if (toastTimerRef.current !== null) {
      const elapsed = Date.now() - toastStartedAtRef.current;
      toastRemainingRef.current = Math.max(800, toastRemainingRef.current - elapsed);
      clearToastTimer();
    }
  }, [clearToastTimer]);

  const resumeToast = useCallback(() => {
    if (!toastPausedRef.current) return;
    toastPausedRef.current = false;
    if (toast !== null) {
      startToastTimer(toastRemainingRef.current);
    }
  }, [toast, startToastTimer]);

  useEffect(() => clearToastTimer, [clearToastTimer]);

  useEffect(() => {
    const urlToken = consumeLoginTokenFromHash();
    if (!urlToken) return;
    let cancelled = false;
    (async () => {
      try {
        await hubApi.loginWithToken(urlToken);
        if (!cancelled) {
          setExplicitGuest(false);
          setSessionReady(true);
        }
      } catch (err) {
        if (!cancelled) {
          setExplicitGuest(true);
          setLoginErr(err instanceof ApiError ? err.message : t('login.error.invalidLink'));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleUnauthorized = useCallback(() => {
    setSessionReady(false);
    setExplicitGuest(true);
  }, []);

  const handleSwrError = useCallback(
    (err: unknown) => {
      const msg = err instanceof ApiError ? err.message : t('app.syncFailed');
      if (!sessionReady || explicitGuest) {
        return;
      }
      if (!loginErr) {
        setLoginErr(msg);
      }
      notify(msg);
    },
    [sessionReady, explicitGuest, loginErr, notify, t],
  );

  return (
    <TooltipProvider delay={200}>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-4 focus:z-70 focus:rounded-lg focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-pop"
      >
        {t('app.skipToContent')}
      </a>
      <HubSWRProvider onUnauthorized={handleUnauthorized} onError={handleSwrError}>
        <AppShell
          sessionReady={sessionReady}
          explicitGuest={explicitGuest}
          loginErr={loginErr}
          onSetSessionReady={setSessionReady}
          onSetExplicitGuest={setExplicitGuest}
          onSetLoginErr={setLoginErr}
          notify={notify}
        />
        <div role="status" aria-live="polite">
          {toast && (
            <div
              onMouseEnter={pauseToast}
              onMouseLeave={resumeToast}
              onFocus={pauseToast}
              onBlur={resumeToast}
              className="animate-toast-in fixed bottom-6 left-1/2 z-70 max-w-md -translate-x-1/2 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-pop"
            >
              {toast}
            </div>
          )}
        </div>
      </HubSWRProvider>
    </TooltipProvider>
  );
}
