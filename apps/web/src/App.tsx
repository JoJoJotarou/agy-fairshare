import { AlertCircle, Archive, Laptop, Loader2, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import {
  Component,
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ApiError, hubApi } from '@/api';
import {
  AppSidebar,
  readStoredSidebarCollapsed,
  writeStoredSidebarCollapsed,
} from '@/components/AppSidebar';
import { BrandMark, HeaderSlotsProvider, InsetHeader } from '@/components/InsetHeader';
import { OverviewView } from '@/components/overview/OverviewView';
import {
  ActionIconButton,
  ConfirmDialog,
  EmptyStateCard,
  PlanTierBadge,
} from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  consumeLoginTokenFromHash,
  hasHashToken,
  HubSWRProvider,
  useHubWorkspace,
} from '@/hooks/useHubData';
import { UserPreferencesProvider, useUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import { extractUnpricedModels } from '@/lib/modelRatesHelpers';
import type { GroupSummary } from '@/types';

function lazyWithRetry<T extends ComponentType<any>>(factory: () => Promise<{ default: T }>) {
  return lazy(async () => {
    try {
      return await factory();
    } catch {
      await new Promise((resolve) => window.setTimeout(resolve, 250));
      return await factory();
    }
  });
}

interface RouteErrorBoundaryProps {
  resetKey?: string;
  title: string;
  description: string;
  reloadLabel: string;
  overlay?: boolean;
  onDismiss?: () => void;
  dismissLabel?: string;
  className?: string;
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  hasError: boolean;
  prevResetKey?: string;
}

class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  state: RouteErrorBoundaryState = {
    hasError: false,
    prevResetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(): Partial<RouteErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    nextProps: RouteErrorBoundaryProps,
    prevState: RouteErrorBoundaryState,
  ): Partial<RouteErrorBoundaryState> | null {
    if (nextProps.resetKey !== prevState.prevResetKey) {
      return { hasError: false, prevResetKey: nextProps.resetKey };
    }
    return null;
  }

  override render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const card = (
      <EmptyStateCard
        icon={<AlertCircle className="size-5 text-muted-foreground" aria-hidden="true" />}
        title={this.props.title}
        description={this.props.description}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            {this.props.onDismiss && this.props.dismissLabel && (
              <Button type="button" variant="ghost" size="sm" onClick={this.props.onDismiss}>
                {this.props.dismissLabel}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => window.location.reload()}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              {this.props.reloadLabel}
            </Button>
          </div>
        }
      />
    );

    if (this.props.overlay) {
      return (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) this.props.onDismiss?.();
          }}
        >
          <DialogContent
            showCloseButton={Boolean(this.props.onDismiss)}
            aria-label={this.props.title}
            className="sm:max-w-md"
          >
            {card}
          </DialogContent>
        </Dialog>
      );
    }

    if (this.props.className) {
      return <div className={this.props.className}>{card}</div>;
    }

    return card;
  }
}

function ModalLoadingOverlay({ label }: { label: string }) {
  return (
    <Dialog open>
      <DialogContent showCloseButton={false} aria-label={label} className="w-auto max-w-xs">
        <div
          role="status"
          aria-live="polite"
          className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-foreground"
        >
          <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
          <span>{label}</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const BreakdownView = lazyWithRetry(() =>
  import('@/components/breakdown/BreakdownView').then((m) => ({ default: m.BreakdownView })),
);
const DevicesView = lazyWithRetry(() =>
  import('@/components/DevicesView').then((m) => ({ default: m.DevicesView })),
);
const MembersSharesView = lazyWithRetry(() =>
  import('@/components/MembersSharesView').then((m) => ({ default: m.MembersSharesView })),
);
const GroupSettingsView = lazyWithRetry(() =>
  import('@/components/GroupSettingsView').then((m) => ({ default: m.GroupSettingsView })),
);
const ModelRatesView = lazyWithRetry(() =>
  import('@/components/ModelRatesView').then((m) => ({ default: m.ModelRatesView })),
);
const PeopleView = lazyWithRetry(() =>
  import('@/components/PeopleView').then((m) => ({ default: m.PeopleView })),
);
const ProfileView = lazyWithRetry(() =>
  import('@/components/ProfileView').then((m) => ({ default: m.ProfileView })),
);
const LoginScreen = lazyWithRetry(() =>
  import('@/components/LoginScreen').then((m) => ({ default: m.LoginScreen })),
);
const HelpGuideModal = lazyWithRetry(() =>
  import('@/components/GuideAndEnrollModals').then((m) => ({ default: m.HelpGuideModal })),
);
const CreateGroupModal = lazyWithRetry(() =>
  import('@/components/CreateGroupModal').then((m) => ({ default: m.CreateGroupModal })),
);

function RouteViewSkeleton() {
  return (
    <div className="flex flex-col gap-5" aria-hidden="true">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="h-44 rounded-2xl bg-card" />
        <div className="h-44 rounded-2xl bg-card" />
      </div>
      <div className="h-56 rounded-2xl bg-card" />
    </div>
  );
}

function LoginScreenSkeleton() {
  return (
    <div
      className="mx-auto flex min-h-dvh max-w-108 flex-col justify-center px-4 py-12 sm:px-6"
      aria-hidden="true"
    >
      <div className="h-88 rounded-4xl bg-card" />
    </div>
  );
}

function BootingShell() {
  const { t } = useI18n();
  return (
    <div className="flex min-h-dvh bg-shell-bg">
      <aside
        className="hidden h-dvh w-56 shrink-0 flex-col justify-between bg-shell-bg px-2 pb-3 md:flex md:pt-2.5"
        aria-hidden="true"
      >
        <div className="flex flex-col gap-2.5">
          <div className="flex h-14 items-center px-2">
            <BrandMark />
          </div>
          <div className="h-9 rounded-xl bg-black/5 dark:bg-white/6" />
          <div className="flex flex-col gap-1.5">
            <div className="h-9 rounded-xl bg-background/80 dark:bg-secondary/80" />
            <div className="h-9 rounded-xl bg-black/4 dark:bg-white/4" />
            <div className="h-9 rounded-xl bg-black/4 dark:bg-white/4" />
            <div className="h-9 rounded-xl bg-black/4 dark:bg-white/4" />
          </div>
        </div>
        <div className="h-12 rounded-xl bg-black/4 dark:bg-white/5" />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col p-0 md:p-2.5 md:pl-0">
        <div className="flex min-w-0 flex-1 flex-col bg-background md:rounded-inset">
          <div
            className="flex min-h-14 items-center justify-between gap-3 px-5 py-3 sm:px-7"
            aria-hidden="true"
          >
            <div className="h-5 w-28 rounded-full bg-muted" />
            <div className="flex items-center gap-2">
              <div className="h-7 w-20 rounded-full bg-muted" />
              <div className="size-8 rounded-full bg-muted" />
            </div>
          </div>

          <main
            id="main-content"
            aria-busy="true"
            aria-label={t('app.loadingDashboardAria')}
            className="flex-1 px-4 pt-2 pb-10 sm:px-7"
          >
            <RouteViewSkeleton />
          </main>
        </div>
      </div>
    </div>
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
        <h2 className="text-base font-semibold text-foreground">{t('app.emptyGroups.title')}</h2>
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
          <div className="mt-2 flex flex-col gap-1">
            {archivedGroups.map((g) => (
              <div
                key={g.group_id}
                className="flex items-center justify-between gap-3 rounded-xl px-2.5 py-2 transition-colors hover:bg-secondary/65"
              >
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

function AppShellContent({
  ws,
  loginErr,
  notify,
  headerLeading,
  headerActions,
}: {
  ws: ReturnType<typeof useHubWorkspace>;
  loginErr: string | null;
  notify: (msg: string) => void;
  headerLeading?: ReactNode;
  headerActions?: ReactNode;
}) {
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [createGroupEverOpened, setCreateGroupEverOpened] = useState(false);
  const [showHelpGuide, setShowHelpGuide] = useState(false);
  const [helpEverOpened, setHelpEverOpened] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readStoredSidebarCollapsed);
  const [addMemberRequestNonce, setAddMemberRequestNonce] = useState(0);
  const handleAutoOpenAddConsumed = useCallback(() => setAddMemberRequestNonce(0), []);
  const { t } = useI18n();
  const { hydrateFromServer } = useUserPreferences();

  const openCreateGroup = useCallback(() => {
    setCreateGroupEverOpened(true);
    setShowCreateGroup(true);
  }, []);

  const openHelpGuide = useCallback(() => {
    setHelpEverOpened(true);
    setShowHelpGuide(true);
  }, []);

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      writeStoredSidebarCollapsed(next);
      return next;
    });
  }, []);

  const unpricedModels = useMemo(
    () => extractUnpricedModels(ws.breakdownQ.data?.items ?? []),
    [ws.breakdownQ.data?.items],
  );

  const observedModels = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of ws.adminQ.data?.observed_models ?? []) {
      const id = raw.trim().toLowerCase();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    for (const item of ws.breakdownQ.data?.items ?? []) {
      const id = item.model.trim().toLowerCase();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }, [ws.adminQ.data?.observed_models, ws.breakdownQ.data?.items]);

  const handleSyncUpstreamRates = async (targetGroupId: string) => {
    const res = await hubApi.syncUpstreamRates(targetGroupId);
    await ws.refreshAdmin();
    return res;
  };

  useEffect(() => {
    if (ws.authState === 'authed' && ws.me) {
      const sessionKey = ws.isOperator ? 'operator' : `member:${ws.me.user_id ?? ''}`;
      hydrateFromServer(ws.me.preferences, sessionKey);
    }
  }, [ws.authState, ws.isOperator, ws.me, hydrateFromServer]);

  if (ws.authState === 'booting') {
    return <BootingShell />;
  }

  if (ws.authState !== 'authed') {
    return (
      <>
        <RouteErrorBoundary
          resetKey="login"
          title={t('app.chunkError.title')}
          description={t('app.chunkError.description')}
          reloadLabel={t('app.chunkError.reload')}
          className="mx-auto flex min-h-dvh max-w-md items-center justify-center px-4"
        >
          <Suspense fallback={<LoginScreenSkeleton />}>
            <LoginScreen
              initialError={loginErr}
              onLoginSuccess={ws.handleLoginSuccess}
              onOpenHelp={openHelpGuide}
            />
          </Suspense>
        </RouteErrorBoundary>
        {helpEverOpened && (
          <RouteErrorBoundary
            resetKey={showHelpGuide ? 'help-open' : 'help-closed'}
            title={t('app.chunkError.title')}
            description={t('app.chunkError.description')}
            reloadLabel={t('app.chunkError.reload')}
            overlay={showHelpGuide}
            dismissLabel={t('action.close')}
            onDismiss={() => {
              setShowHelpGuide(false);
              setHelpEverOpened(false);
            }}
          >
            <Suspense
              fallback={showHelpGuide ? <ModalLoadingOverlay label={t('ui.loading')} /> : null}
            >
              <HelpGuideModal
                open={showHelpGuide}
                onClose={() => setShowHelpGuide(false)}
                notify={notify}
              />
            </Suspense>
          </RouteErrorBoundary>
        )}
      </>
    );
  }

  const dashboard = ws.dashboardQ.data ?? null;
  const breakdown = ws.breakdownQ.data ?? null;
  const adminOverview = ws.adminQ.data ?? null;
  const persons = ws.personsQ.data?.persons ?? [];
  const operatorPerson = ws.isOperator ? (persons.find((p) => p.is_operator) ?? null) : null;
  const operatorFreeEmails = (operatorPerson?.emails ?? [])
    .filter((e) => !e.active_group_id)
    .map((e) => e.email);
  const operatorDisplayName = operatorPerson?.display_name ?? ws.me?.display_name ?? null;
  const operatorNamed = Boolean(ws.me?.operator_named);
  const myDevices = ws.myDevicesQ.data?.devices ?? [];
  const myDevicesEmail = ws.myDevicesQ.data?.google_email ?? null;
  const activeMyDeviceCount = myDevices.filter((d) => d.status === 'active').length;
  const gid = ws.currentGroup?.group_id ?? null;
  const adminMember = ws.isOperator
    ? (adminOverview?.members.find((m) => m.status !== 'removed' && m.role === 'admin') ?? null)
    : null;
  const sidebarMe =
    ws.isOperator && adminMember
      ? {
          person_id: ws.me?.person_id ?? null,
          user_id: adminMember.user_id,
          display_name: adminMember.display_name,
          role: 'admin' as const,
          is_operator: true,
          operator_named: ws.me?.operator_named,
          group_id: gid ?? '',
          google_email: adminMember.google_email ?? null,
          status: adminMember.status,
          share_pct: adminMember.effective_share_pct ?? ws.me?.share_pct ?? null,
          joined_at: adminMember.joined_at,
          preferences: ws.me?.preferences,
        }
      : ws.me?.is_operator && !ws.me.user_id
        ? {
            ...ws.me,
            display_name:
              ws.me.operator_named && ws.me.display_name
                ? ws.me.display_name
                : t('header.account.admin'),
          }
        : ws.me;
  const currentUserId = adminMember?.user_id ?? (!ws.isOperator ? (ws.me?.user_id ?? null) : null);
  const operatorMyActiveDevices =
    ws.isOperator && adminMember && adminOverview && adminMember.status === 'active'
      ? adminOverview.devices.filter(
          (d) => d.user_id === adminMember.user_id && d.status === 'active',
        )
      : null;
  const operatorMyActiveDeviceCount = operatorMyActiveDevices?.length ?? null;

  const routeViewKey =
    ws.tab === 'settings'
      ? `settings-${gid ?? 'none'}-${ws.settingsSub}`
      : ws.tab === 'profile'
        ? `profile-${gid ?? 'none'}`
        : ws.tab === 'people'
          ? 'people'
          : `${ws.tab}-${gid ?? 'none'}`;

  function resolvePageTitle(): string {
    if (ws.tab === 'profile') return t('nav.profile');
    if (ws.tab === 'people' && ws.isOperator) return t('nav.people');
    if (ws.isOperator && ws.activeGroups.length === 0) return t('app.emptyGroups.title');
    if (!ws.isOperator && !gid) return t('app.groupArchived.title');

    switch (ws.tab) {
      case 'overview':
        return t('overview.title');
      case 'breakdown':
        if (ws.breakdownSub === 'events') return t('nav.breakdownEvents');
        if (ws.breakdownSub === 'rates') return t('nav.modelRates');
        return t('nav.breakdownUsage');
      case 'my-devices':
        return t('nav.myDevices');
      case 'settings':
        if (ws.settingsSub === 'members') return t('app.settings.members');
        if (ws.settingsSub === 'devices') return t('nav.groupDevices');
        if (ws.settingsSub === 'rules') return t('app.settings.rules');
        if (ws.settingsSub === 'rates') return t('nav.modelRates');
        return t('nav.groupSettings');
      default:
        return t('overview.title');
    }
  }

  return (
    <div className="flex min-h-dvh bg-shell-bg">
      <AppSidebar
        collapsed={sidebarCollapsed}
        tab={ws.tab}
        settingsSub={ws.settingsSub}
        breakdownSub={ws.breakdownSub}
        onNavigate={(patch) => ws.navigate(patch)}
        isOperator={ws.isOperator}
        canManageGroup={ws.canManageGroup}
        hasAdminMember={Boolean(adminMember)}
        me={sidebarMe}
        myDevicesEmail={myDevicesEmail}
        activeGroups={ws.activeGroups}
        archivedGroups={ws.archivedGroups}
        currentGroup={ws.currentGroup}
        onSelectGroup={ws.setSelectedGroupId}
        onOpenCreateGroup={openCreateGroup}
        onGroupsChanged={async () => {
          await Promise.all([ws.groupsQ.mutate(), ws.isOperator ? ws.personsQ.mutate() : null]);
        }}
        onPrefetchBreakdown={ws.prefetchBreakdown}
        onLogout={async () => {
          setShowHelpGuide(false);
          setMobileMenuOpen(false);
          await ws.handleLogout();
        }}
        notify={notify}
        mobileOpen={mobileMenuOpen}
        onMobileOpenChange={setMobileMenuOpen}
      />

      <div className="flex min-w-0 flex-1 flex-col p-0 md:p-2.5 md:pl-0">
        <div className="flex min-w-0 flex-1 flex-col bg-background md:rounded-inset">
          <InsetHeader
            title={resolvePageTitle()}
            headerLeading={headerLeading}
            headerActions={headerActions}
            hasActiveGroup={Boolean(gid)}
            canManageGroup={ws.canManageGroup}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebarCollapse={toggleSidebarCollapsed}
            onOpenMobileMenu={() => setMobileMenuOpen(true)}
            onNavigateManageMembers={() => {
              ws.navigate({ tab: 'settings', settingsSub: 'members' });
            }}
            onOpenAddMember={() => {
              ws.navigate({ tab: 'settings', settingsSub: 'members' });
              setAddMemberRequestNonce((n) => n + 1);
            }}
            onOpenHelpGuide={openHelpGuide}
            onRefresh={ws.refreshActive}
            syncing={ws.syncing}
            onlineList={dashboard?.state?.members_online ?? []}
          />

          <main id="main-content" className="flex-1 px-4 pt-2 pb-10 sm:px-7">
            {ws.isOperator &&
            ws.activeGroups.length === 0 &&
            ws.tab !== 'profile' &&
            ws.tab !== 'people' ? (
              <EmptyOperatorGroupsState
                archivedGroups={ws.archivedGroups}
                onOpenCreate={openCreateGroup}
                onGroupsChanged={async () => {
                  await Promise.all([ws.groupsQ.mutate(), ws.personsQ.mutate()]);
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
              <div key={routeViewKey} className="animate-tab-in">
                <RouteErrorBoundary
                  resetKey={routeViewKey}
                  title={t('app.chunkError.title')}
                  description={t('app.chunkError.description')}
                  reloadLabel={t('app.chunkError.reload')}
                >
                  <Suspense fallback={<RouteViewSkeleton />}>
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
                          ws.isOperator
                            ? operatorMyActiveDeviceCount
                            : ws.myDevicesQ.data !== undefined
                              ? activeMyDeviceCount
                              : null
                        }
                        myActiveDevices={
                          ws.isOperator
                            ? (operatorMyActiveDevices ?? [])
                            : myDevices.filter((d) => d.status === 'active')
                        }
                        myGoogleEmail={
                          ws.isOperator
                            ? (adminMember?.google_email ?? null)
                            : ws.me?.google_email || myDevicesEmail
                        }
                        onNavigateManageMembers={() => {
                          ws.navigate({ tab: 'settings', settingsSub: 'members' });
                        }}
                        onNavigateManageDevices={() => {
                          ws.navigate({ tab: 'settings', settingsSub: 'devices' });
                        }}
                        onNavigateMyDevices={() => ws.navigate({ tab: 'my-devices' })}
                        onOpenHelp={openHelpGuide}
                      />
                    )}

                    {ws.tab === 'breakdown' && gid && (
                      <BreakdownView
                        key={gid}
                        groupId={gid}
                        breakdown={breakdown}
                        breakdownCycle={ws.breakdownCycle}
                        onCycleChange={ws.setBreakdownCycle}
                        poolFilter={ws.breakdownPool}
                        onPoolFilterChange={ws.setBreakdownPool}
                        breakdownError={ws.breakdownError}
                        breakdownLoading={ws.breakdownQ.isValidating}
                        onRetryBreakdown={ws.retryBreakdown}
                        memberNames={ws.memberNameMap}
                        members={(adminOverview?.members ?? dashboard?.state?.members_online ?? [])
                          .filter((m) => m.status === 'active')
                          .map((m) => ({ user_id: m.user_id, display_name: m.display_name }))}
                        currentUserId={currentUserId}
                        dashboardPools={dashboard?.state?.pools ?? null}
                        canManageGroup={ws.canManageGroup}
                        activeSubTab={ws.breakdownSub}
                        onSubTabChange={ws.setBreakdownSub}
                        onNavigateEditRates={() => {
                          ws.navigate({ tab: 'breakdown', breakdownSub: 'rates' });
                        }}
                        adminRates={adminOverview?.model_rates ?? null}
                        adminUpstreamSync={adminOverview?.upstream_sync ?? null}
                        adminUpstreamPrices={adminOverview?.upstream_prices ?? null}
                        observedModels={observedModels}
                        onSaveRates={
                          ws.canManageGroup
                            ? async (next) => {
                                await hubApi.updateGroupRates(gid, next);
                              }
                            : undefined
                        }
                        onSyncUpstream={
                          ws.canManageGroup ? () => handleSyncUpstreamRates(gid) : undefined
                        }
                        onRefreshAdmin={ws.canManageGroup ? ws.refreshAdmin : undefined}
                        notify={notify}
                      />
                    )}

                    {ws.tab === 'my-devices' &&
                      gid &&
                      (!ws.isOperator ? (
                        <DevicesView
                          key={`me-${gid}`}
                          mode="member"
                          groupId={gid}
                          devices={myDevices}
                          myGoogleEmail={ws.me?.google_email || myDevicesEmail}
                          selfPaused={(ws.me?.status ?? 'active') === 'paused'}
                          onIssueEnrollCode={() => hubApi.issueMyEnrollCode(gid)}
                          onRenameDevice={(id, name) => hubApi.renameMyDevice(id, name, gid)}
                          onRevokeDevice={(id) => hubApi.revokeMyDevice(id, gid)}
                          onRefresh={async () => {
                            await ws.myDevicesQ.mutate();
                          }}
                          notify={notify}
                        />
                      ) : !adminOverview ? (
                        <div className="flex flex-col gap-4" aria-hidden="true">
                          <div className="h-14 rounded-2xl bg-card" />
                          <div className="h-56 rounded-2xl bg-card" />
                        </div>
                      ) : adminMember ? (
                        <DevicesView
                          key={`admin-me-${gid}-${adminMember.user_id}`}
                          mode="member"
                          groupId={gid}
                          devices={adminOverview.devices.filter(
                            (d) => d.user_id === adminMember.user_id,
                          )}
                          myGoogleEmail={adminMember.google_email}
                          selfPaused={adminMember.status === 'paused'}
                          onIssueEnrollCode={() =>
                            hubApi.issueAdminEnrollCode(gid, adminMember.user_id, 10)
                          }
                          onRenameDevice={(id, name) => hubApi.renameAdminDevice(gid, id, name)}
                          onRevokeDevice={(id) => hubApi.revokeAdminDevice(gid, id)}
                          onRefresh={ws.refreshAdmin}
                          notify={notify}
                        />
                      ) : (
                        <EmptyStateCard
                          icon={<Laptop className="size-5 text-muted-foreground" />}
                          title={t('devices.noAdminMemberTitle')}
                          description={t('devices.noAdminMemberDesc')}
                          action={
                            <Button
                              type="button"
                              size="sm"
                              onClick={() =>
                                ws.navigate({ tab: 'settings', settingsSub: 'members' })
                              }
                            >
                              {t('app.settings.members')}
                            </Button>
                          }
                        />
                      ))}

                    {ws.tab === 'profile' && (
                      <ProfileView
                        key={`profile-${gid ?? 'none'}`}
                        me={ws.me}
                        profile={ws.myProfileQ.data ?? null}
                        profileLoading={ws.myProfileQ.isLoading}
                        isOperator={ws.isOperator}
                        canManageGroup={ws.canManageGroup}
                        currentGroup={ws.currentGroup}
                        adminMember={adminMember}
                        myDevicesEmail={myDevicesEmail}
                        onProfileUpdated={ws.refreshProfile}
                        notify={notify}
                      />
                    )}

                    {ws.tab === 'people' && ws.isOperator && (
                      <PeopleView
                        persons={persons}
                        loading={ws.personsQ.isLoading}
                        onRefresh={ws.refreshAdmin}
                        notify={notify}
                      />
                    )}

                    {ws.tab === 'settings' && ws.canManageGroup && gid && (
                      <div>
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
                            persons={persons}
                            groupConfig={adminOverview.group_config}
                            currentUserId={currentUserId}
                            autoOpenAddNonce={addMemberRequestNonce}
                            onAutoOpenAddConsumed={handleAutoOpenAddConsumed}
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
                        {(ws.settingsSub === 'rules' || ws.settingsSub === 'general') &&
                          adminOverview && (
                            <GroupSettingsView
                              key={`settings-${gid}`}
                              section={ws.settingsSub}
                              groupId={gid}
                              groupConfig={adminOverview.group_config}
                              calibration={ws.adminCalibrationQ.data ?? null}
                              calibrationLoading={ws.adminCalibrationQ.isLoading}
                              calibrationError={ws.adminCalibrationQ.error ?? null}
                              onRetryCalibration={async () => {
                                await ws.adminCalibrationQ.mutate();
                              }}
                              isOperator={ws.isOperator}
                              onRefresh={ws.refreshAdmin}
                              onGroupDeleted={async () => {
                                ws.navigate({ groupId: null, tab: 'overview' }, { replace: true });
                                await Promise.all([
                                  ws.groupsQ.mutate(),
                                  ws.isOperator ? ws.personsQ.mutate() : null,
                                ]);
                              }}
                              notify={notify}
                            />
                          )}
                        {ws.settingsSub === 'rates' && adminOverview && (
                          <ModelRatesView
                            key={`rates-${gid}`}
                            groupId={gid}
                            rates={adminOverview.model_rates}
                            upstreamSync={adminOverview.upstream_sync ?? null}
                            upstreamPrices={adminOverview.upstream_prices ?? null}
                            observedModels={observedModels}
                            unpricedModels={unpricedModels}
                            onSave={async (next) => {
                              await hubApi.updateGroupRates(gid, next);
                            }}
                            onSyncUpstream={() => handleSyncUpstreamRates(gid)}
                            onRefresh={ws.refreshAdmin}
                            notify={notify}
                          />
                        )}
                      </div>
                    )}
                  </Suspense>
                </RouteErrorBoundary>
              </div>
            )}
          </main>
        </div>
      </div>

      {createGroupEverOpened && (
        <RouteErrorBoundary
          resetKey={showCreateGroup ? 'create-group-open' : 'create-group-closed'}
          title={t('app.chunkError.title')}
          description={t('app.chunkError.description')}
          reloadLabel={t('app.chunkError.reload')}
          overlay={showCreateGroup}
          dismissLabel={t('action.close')}
          onDismiss={() => {
            setShowCreateGroup(false);
            setCreateGroupEverOpened(false);
          }}
        >
          <Suspense
            fallback={showCreateGroup ? <ModalLoadingOverlay label={t('ui.loading')} /> : null}
          >
            <CreateGroupModal
              open={showCreateGroup}
              operatorDisplayName={operatorDisplayName}
              operatorNamed={operatorNamed}
              operatorFreeEmails={operatorFreeEmails}
              onClose={() => setShowCreateGroup(false)}
              onCreated={async (created) => {
                setShowCreateGroup(false);
                await Promise.all([ws.groupsQ.mutate(), ws.personsQ.mutate()]);
                ws.navigate({ groupId: created.group_id, tab: 'overview' });
              }}
              notify={notify}
            />
          </Suspense>
        </RouteErrorBoundary>
      )}
      {helpEverOpened && (
        <RouteErrorBoundary
          resetKey={showHelpGuide ? 'help-open' : 'help-closed'}
          title={t('app.chunkError.title')}
          description={t('app.chunkError.description')}
          reloadLabel={t('app.chunkError.reload')}
          overlay={showHelpGuide}
          dismissLabel={t('action.close')}
          onDismiss={() => {
            setShowHelpGuide(false);
            setHelpEverOpened(false);
          }}
        >
          <Suspense
            fallback={showHelpGuide ? <ModalLoadingOverlay label={t('ui.loading')} /> : null}
          >
            <HelpGuideModal
              open={showHelpGuide}
              onClose={() => setShowHelpGuide(false)}
              notify={notify}
            />
          </Suspense>
        </RouteErrorBoundary>
      )}
    </div>
  );
}

function AppShell({
  sessionReady,
  explicitGuest,
  loginErr,
  hashLoginTarget,
  onConsumeHashLogin,
  onSetSessionReady,
  onSetExplicitGuest,
  onSetLoginErr,
  notify,
}: {
  sessionReady: boolean;
  explicitGuest: boolean;
  loginErr: string | null;
  hashLoginTarget: { groupId: string | null; nonce: number } | null;
  onConsumeHashLogin: () => void;
  onSetSessionReady: (ready: boolean) => void;
  onSetExplicitGuest: (guest: boolean) => void;
  onSetLoginErr: (err: string | null) => void;
  notify: (msg: string) => void;
}) {
  const ws = useHubWorkspace({
    sessionReady,
    explicitGuest,
    hashLoginTarget,
    onConsumeHashLogin,
    onSetSessionReady,
    onSetExplicitGuest,
    onSetLoginErr,
    notify,
  });

  return (
    <UserPreferencesProvider authed={ws.authState === 'authed'} onError={notify}>
      <HeaderSlotsProvider>
        <AppShellContent ws={ws} loginErr={loginErr} notify={notify} />
      </HeaderSlotsProvider>
    </UserPreferencesProvider>
  );
}

const TOAST_DURATION_MS = 5000;

export function App() {
  const { t } = useI18n();
  const [sessionReady, setSessionReady] = useState<boolean>(() => !hasHashToken());
  const [explicitGuest, setExplicitGuest] = useState(false);
  const [loginErr, setLoginErr] = useState<string | null>(null);
  const [hashLoginTarget, setHashLoginTarget] = useState<{
    groupId: string | null;
    nonce: number;
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const handleConsumeHashLogin = useCallback(() => setHashLoginTarget(null), []);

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

  const tRef = useRef(t);
  tRef.current = t;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const sessionReadyRef = useRef(sessionReady);
  sessionReadyRef.current = sessionReady;
  const explicitGuestRef = useRef(explicitGuest);
  explicitGuestRef.current = explicitGuest;

  useEffect(() => {
    let disposed = false;

    const processHashToken = async () => {
      if (!hasHashToken()) return;
      const result = await consumeLoginTokenFromHash(tRef.current('login.error.invalidLink'));
      if (!result || disposed) return;
      if (result.ok) {
        setLoginErr(null);
        setExplicitGuest(false);
        setHashLoginTarget((prev) => ({
          groupId: result.groupId,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
        setSessionReady(true);
      } else if (sessionReadyRef.current && !explicitGuestRef.current) {
        notifyRef.current(result.error);
      } else {
        setExplicitGuest(true);
        setLoginErr(result.error);
      }
    };

    void processHashToken();
    window.addEventListener('hashchange', processHashToken);
    return () => {
      disposed = true;
      window.removeEventListener('hashchange', processHashToken);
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
          hashLoginTarget={hashLoginTarget}
          onConsumeHashLogin={handleConsumeHashLogin}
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
