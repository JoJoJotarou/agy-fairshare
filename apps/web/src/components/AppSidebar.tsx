import {
  Activity,
  BarChart3,
  Bell,
  Check,
  ChevronDown,
  ChevronsUpDown,
  Contact,
  Laptop,
  LayoutDashboard,
  LogOut,
  Monitor,
  MonitorSmartphone,
  Moon,
  Plus,
  RotateCcw,
  Settings,
  Sun,
  Tags,
  Trash2,
  UserCircle2,
  Users,
  X,
} from 'lucide-react';
import {
  type ComponentType,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { ApiError, hubApi } from '@/api';
import { BrandMark } from '@/components/InsetHeader';
import { formatSharePct } from '@/components/overview/overviewHelpers';
import {
  ActionIconButton,
  ConfirmDialog,
  PlanTierBadge,
  UserAvatar,
} from '@/components/shared/AppPrimitives';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Drawer, DrawerContent } from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverItem, PopoverTrigger } from '@/components/ui/popover';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  type BreakdownSubTab,
  type NavState,
  type SettingsSubTab,
  type TopTab,
} from '@/hooks/useHubData';
import type { ThemeMode } from '@/hooks/useTheme';
import { useUserPreferences } from '@/hooks/useUserPreferences';
import { type Locale, useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { GroupSummary, MeProfile } from '@/types';
import { normalizePlanTier, PLAN_TIER_LABELS } from '@/utils';

export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'fs_sidebar_collapsed';

export function readStoredSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeStoredSidebarCollapsed(collapsed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

function groupMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'G';
  const chars = Array.from(trimmed);
  return chars.slice(0, 1).join('').toUpperCase();
}

interface SidebarNavItemSpec {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  active: boolean;
  onSelect: () => void;
  onPrefetch?: () => void;
}

function SidebarNavButton({
  item,
  collapsed,
  buttonRef,
}: {
  item: SidebarNavItemSpec;
  collapsed: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  const Icon = item.icon;
  const button = (
    <Button
      ref={buttonRef}
      type="button"
      variant={item.active ? 'sidebar-nav-active' : 'sidebar-nav'}
      size="sidebar"
      onClick={item.onSelect}
      onMouseEnter={item.onPrefetch}
      onFocus={item.onPrefetch}
      aria-current={item.active ? 'page' : undefined}
    >
      <Icon className="size-4 shrink-0" />
      <span
        className={cn(
          'overflow-hidden whitespace-nowrap transition-[max-width,opacity,margin] duration-150 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none',
          collapsed ? 'ml-0 max-w-0 opacity-0' : 'ml-2.5 max-w-40 opacity-100',
        )}
        aria-hidden={collapsed || undefined}
      >
        {item.label}
      </span>
    </Button>
  );

  if (!collapsed) return button;

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent side="right" sideOffset={8}>
        {item.label}
      </TooltipContent>
    </Tooltip>
  );
}

export interface AppSidebarProps {
  collapsed: boolean;
  tab: TopTab;
  settingsSub: SettingsSubTab;
  breakdownSub: BreakdownSubTab;
  onNavigate: (patch: Partial<NavState>) => void;
  isOperator: boolean;
  canManageGroup: boolean;
  hasAdminMember: boolean;
  me: MeProfile | null;
  myDevicesEmail: string | null;
  activeGroups: GroupSummary[];
  archivedGroups: GroupSummary[];
  currentGroup: GroupSummary | null;
  onSelectGroup: (groupId: string) => void;
  onOpenCreateGroup: () => void;
  onGroupsChanged: () => Promise<void>;
  onPrefetchBreakdown?: () => void;
  onLogout: () => void | Promise<void>;
  notify: (msg: string) => void;
  mobileOpen: boolean;
  onMobileOpenChange: (open: boolean) => void;
}

export function AppSidebar({
  collapsed,
  tab,
  settingsSub,
  breakdownSub,
  onNavigate,
  isOperator,
  canManageGroup,
  hasAdminMember,
  me,
  myDevicesEmail,
  activeGroups,
  archivedGroups,
  currentGroup,
  onSelectGroup,
  onOpenCreateGroup,
  onGroupsChanged,
  onPrefetchBreakdown,
  onLogout,
  notify,
  mobileOpen,
  onMobileOpenChange,
}: AppSidebarProps) {
  const { locale, t } = useI18n();
  const { themeMode, updatePreferences } = useUserPreferences();

  const [deletingGroup, setDeletingGroup] = useState<GroupSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onMobileOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileOpen, onMobileOpenChange]);

  useEffect(() => {
    if (!mobileOpen || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(min-width: 768px)');
    if (mq.matches) {
      onMobileOpenChange(false);
      return;
    }
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        onMobileOpenChange(false);
      }
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [mobileOpen, onMobileOpenChange]);

  async function handleConfirmDeleteGroup() {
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
    <>
      {/* Desktop Collapsible Rail */}
      <aside
        aria-label={t('nav.ariaLabel')}
        className={cn(
          'sticky top-0 hidden h-dvh shrink-0 flex-col justify-between bg-shell-bg pb-3 transition-[width] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none md:flex md:pt-2.5',
          collapsed ? 'w-15' : 'w-56',
        )}
      >
        <SidebarInner
          collapsed={collapsed}
          isMobile={false}
          onCloseMobile={() => {}}
          tab={tab}
          settingsSub={settingsSub}
          breakdownSub={breakdownSub}
          onNavigate={onNavigate}
          isOperator={isOperator}
          canManageGroup={canManageGroup}
          hasAdminMember={hasAdminMember}
          me={me}
          myDevicesEmail={myDevicesEmail}
          activeGroups={activeGroups}
          archivedGroups={archivedGroups}
          currentGroup={currentGroup}
          onSelectGroup={onSelectGroup}
          onOpenCreateGroup={onOpenCreateGroup}
          onGroupsChanged={onGroupsChanged}
          onPrefetchBreakdown={onPrefetchBreakdown}
          onLogout={onLogout}
          onRequestDeleteGroup={setDeletingGroup}
          notify={notify}
          locale={locale}
          themeMode={themeMode}
          updatePreferences={updatePreferences}
        />
      </aside>

      {/* Mobile Overlay Drawer (< md) */}
      <Drawer open={mobileOpen} onOpenChange={onMobileOpenChange}>
        <DrawerContent
          aria-label={t('nav.ariaLabel')}
          overlayClassName="md:hidden"
          className="md:hidden"
        >
          <SidebarInner
            collapsed={false}
            isMobile
            onCloseMobile={() => onMobileOpenChange(false)}
            tab={tab}
            settingsSub={settingsSub}
            breakdownSub={breakdownSub}
            onNavigate={(patch) => {
              onNavigate(patch);
              onMobileOpenChange(false);
            }}
            isOperator={isOperator}
            canManageGroup={canManageGroup}
            hasAdminMember={hasAdminMember}
            me={me}
            myDevicesEmail={myDevicesEmail}
            activeGroups={activeGroups}
            archivedGroups={archivedGroups}
            currentGroup={currentGroup}
            onSelectGroup={(gid) => {
              onSelectGroup(gid);
              onMobileOpenChange(false);
            }}
            onOpenCreateGroup={() => {
              onMobileOpenChange(false);
              onOpenCreateGroup();
            }}
            onGroupsChanged={onGroupsChanged}
            onPrefetchBreakdown={onPrefetchBreakdown}
            onLogout={async () => {
              onMobileOpenChange(false);
              await onLogout();
            }}
            onRequestDeleteGroup={(g) => {
              onMobileOpenChange(false);
              setDeletingGroup(g);
            }}
            notify={notify}
            locale={locale}
            themeMode={themeMode}
            updatePreferences={updatePreferences}
          />
        </DrawerContent>
      </Drawer>

      <ConfirmDialog
        open={Boolean(deletingGroup)}
        title={t('header.group.deleteConfirmTitle')}
        description={t('header.group.deleteConfirmDesc', {
          name: deletingGroup?.group_name ?? '',
        })}
        confirmLabel={t('header.group.deleteConfirmBtn')}
        danger
        busy={deleteBusy}
        onConfirm={handleConfirmDeleteGroup}
        onCancel={() => setDeletingGroup(null)}
      />
    </>
  );
}

interface SidebarInnerProps {
  collapsed: boolean;
  isMobile: boolean;
  onCloseMobile: () => void;
  tab: TopTab;
  settingsSub: SettingsSubTab;
  breakdownSub: BreakdownSubTab;
  onNavigate: (patch: Partial<NavState>) => void;
  isOperator: boolean;
  canManageGroup: boolean;
  hasAdminMember: boolean;
  me: MeProfile | null;
  myDevicesEmail: string | null;
  activeGroups: GroupSummary[];
  archivedGroups: GroupSummary[];
  currentGroup: GroupSummary | null;
  onSelectGroup: (groupId: string) => void;
  onOpenCreateGroup: () => void;
  onGroupsChanged: () => Promise<void>;
  onPrefetchBreakdown?: () => void;
  onLogout: () => void | Promise<void>;
  onRequestDeleteGroup: (group: GroupSummary) => void;
  notify: (msg: string) => void;
  locale: Locale;
  themeMode: ThemeMode;
  updatePreferences: ReturnType<typeof useUserPreferences>['updatePreferences'];
}

function SidebarInner({
  collapsed,
  isMobile,
  onCloseMobile,
  tab,
  settingsSub,
  breakdownSub,
  onNavigate,
  isOperator,
  canManageGroup,
  hasAdminMember,
  me,
  myDevicesEmail,
  activeGroups,
  archivedGroups,
  currentGroup,
  onSelectGroup,
  onOpenCreateGroup,
  onGroupsChanged,
  onPrefetchBreakdown,
  onLogout,
  onRequestDeleteGroup,
  notify,
  locale,
  themeMode,
  updatePreferences,
}: SidebarInnerProps) {
  const { t } = useI18n();
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const [groupTipOpen, setGroupTipOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [accountTipOpen, setAccountTipOpen] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const navTrackRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [navPill, setNavPill] = useState<{ top: number; height: number } | null>(null);
  const [pillAnimated, setPillAnimated] = useState(false);
  const prevCollapsedRef = useRef(collapsed);

  const setItemRef = useCallback((id: string) => {
    return (el: HTMLButtonElement | null) => {
      if (el) {
        itemRefs.current.set(id, el);
      } else {
        itemRefs.current.delete(id);
      }
    };
  }, []);

  const hasActiveGroup = Boolean(currentGroup);
  const isUnresolvedOperator = Boolean(me?.is_operator && !me.user_id && !me.operator_named);
  const resolvedMeName = isUnresolvedOperator ? t('header.account.admin') : me?.display_name;
  const displayName =
    resolvedMeName || (isOperator ? t('header.role.operator') : t('header.role.member'));
  const accountLabel = t('header.account.menuAria', { name: displayName });

  async function handleRestoreGroup(g: GroupSummary) {
    setRestoringId(g.group_id);
    try {
      await hubApi.updateGroup(g.group_id, { status: 'active' });
      notify(t('header.group.restoredToast', { name: g.group_name }));
      await onGroupsChanged();
      onSelectGroup(g.group_id);
      setGroupMenuOpen(false);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('header.group.restoreFailed'));
    } finally {
      setRestoringId(null);
    }
  }

  const primaryItems: SidebarNavItemSpec[] = hasActiveGroup
    ? [
        {
          id: 'overview',
          label: t('overview.title'),
          icon: LayoutDashboard,
          active: tab === 'overview',
          onSelect: () => onNavigate({ tab: 'overview' }),
        },
        {
          id: 'breakdown-usage',
          label: t('nav.breakdownUsage'),
          icon: BarChart3,
          active: tab === 'breakdown' && breakdownSub === 'usage',
          onSelect: () => onNavigate({ tab: 'breakdown', breakdownSub: 'usage' }),
          onPrefetch: onPrefetchBreakdown,
        },
        {
          id: 'breakdown-events',
          label: t('nav.breakdownEvents'),
          icon: Activity,
          active: tab === 'breakdown' && breakdownSub === 'events',
          onSelect: () => onNavigate({ tab: 'breakdown', breakdownSub: 'events' }),
          onPrefetch: onPrefetchBreakdown,
        },
        {
          id: 'breakdown-rates',
          label: t('nav.modelRates'),
          icon: Tags,
          active:
            (tab === 'breakdown' && breakdownSub === 'rates') ||
            (tab === 'settings' && settingsSub === 'rates'),
          onSelect: () => onNavigate({ tab: 'breakdown', breakdownSub: 'rates' }),
          onPrefetch: onPrefetchBreakdown,
        },
      ]
    : [];

  const personalItems: SidebarNavItemSpec[] = [
    ...(hasActiveGroup && (!isOperator || hasAdminMember)
      ? [
          {
            id: 'my-devices',
            label: t('nav.myDevices'),
            icon: Laptop,
            active: tab === 'my-devices',
            onSelect: () => onNavigate({ tab: 'my-devices' }),
          },
        ]
      : []),
    {
      id: 'profile',
      label: t('nav.profile'),
      icon: UserCircle2,
      active: tab === 'profile',
      onSelect: () => onNavigate({ tab: 'profile' }),
    },
  ];

  const groupAdminItems: SidebarNavItemSpec[] =
    canManageGroup && hasActiveGroup
      ? [
          {
            id: 'settings-general',
            label: t('nav.groupSettings'),
            icon: Settings,
            active: tab === 'settings' && settingsSub === 'general',
            onSelect: () => onNavigate({ tab: 'settings', settingsSub: 'general' }),
          },
          {
            id: 'settings-members',
            label: t('app.settings.members'),
            icon: Users,
            active: tab === 'settings' && settingsSub === 'members',
            onSelect: () => onNavigate({ tab: 'settings', settingsSub: 'members' }),
          },
          {
            id: 'settings-devices',
            label: t('nav.groupDevices'),
            icon: MonitorSmartphone,
            active: tab === 'settings' && settingsSub === 'devices',
            onSelect: () => onNavigate({ tab: 'settings', settingsSub: 'devices' }),
          },
          {
            id: 'settings-rules',
            label: t('app.settings.rules'),
            icon: Bell,
            active: tab === 'settings' && settingsSub === 'rules',
            onSelect: () => onNavigate({ tab: 'settings', settingsSub: 'rules' }),
          },
        ]
      : [];

  const globalItems: SidebarNavItemSpec[] = isOperator
    ? [
        {
          id: 'people',
          label: t('nav.people'),
          icon: Contact,
          active: tab === 'people',
          onSelect: () => onNavigate({ tab: 'people' }),
        },
      ]
    : [];

  const activeItemId =
    [...primaryItems, ...personalItems, ...groupAdminItems, ...globalItems].find(
      (item) => item.active,
    )?.id ?? null;

  const measureActivePill = useCallback(() => {
    const track = navTrackRef.current;
    const btn = activeItemId ? itemRefs.current.get(activeItemId) : null;
    if (!track || !btn) {
      setNavPill(null);
      return;
    }
    let top = 0;
    let cur: HTMLElement | null = btn;
    while (cur && cur !== track) {
      top += cur.offsetTop;
      cur = cur.offsetParent as HTMLElement | null;
    }
    if (cur !== track) {
      top = btn.getBoundingClientRect().top - track.getBoundingClientRect().top;
    }
    const height = btn.offsetHeight;
    setNavPill((prev) =>
      prev && prev.top === top && prev.height === height ? prev : { top, height },
    );
  }, [activeItemId]);

  useLayoutEffect(() => {
    const collapsedChanged = prevCollapsedRef.current !== collapsed;
    prevCollapsedRef.current = collapsed;

    if (collapsedChanged) {
      setPillAnimated(false);
    }
    measureActivePill();

    if (collapsedChanged || !pillAnimated) {
      const rafId = window.requestAnimationFrame(() => {
        setPillAnimated(true);
      });
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [
    collapsed,
    activeItemId,
    locale,
    primaryItems.length,
    personalItems.length,
    groupAdminItems.length,
    globalItems.length,
    measureActivePill,
    pillAnimated,
  ]);

  useEffect(() => {
    const track = navTrackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      measureActivePill();
    });
    ro.observe(track);
    const activeBtn = activeItemId ? itemRefs.current.get(activeItemId) : null;
    if (activeBtn) ro.observe(activeBtn);
    return () => ro.disconnect();
  }, [activeItemId, measureActivePill]);

  const themeOptions: ReadonlyArray<{
    value: ThemeMode;
    labelKey: 'theme.light' | 'theme.dark' | 'theme.autoShort';
    icon: typeof Sun;
  }> = [
    { value: 'light', labelKey: 'theme.light', icon: Sun },
    { value: 'dark', labelKey: 'theme.dark', icon: Moon },
    { value: 'system', labelKey: 'theme.autoShort', icon: Monitor },
  ];

  const accountSubtitle =
    me?.google_email ||
    myDevicesEmail ||
    (isOperator ? t('header.role.platformOperator') : t('header.role.familyMember'));

  const showMemberShare = hasActiveGroup && Boolean(me?.user_id);
  const isPausedMember = showMemberShare && me?.status === 'paused';
  const sharePct =
    showMemberShare && !isPausedMember && typeof me?.share_pct === 'number' && me.share_pct > 0
      ? me.share_pct
      : null;
  const formattedShare = sharePct !== null ? formatSharePct(sharePct) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col justify-between px-2">
      {/* Top Section: Brand + Group Switcher + Nav */}
      <div className="flex min-h-0 flex-1 flex-col gap-2.5">
        {/* Brand Row (h-14 aligned with InsetHeader) */}
        <div
          className={cn(
            'flex h-14 shrink-0 items-center',
            collapsed ? 'justify-center' : 'justify-between px-2',
          )}
        >
          <Button
            type="button"
            variant="sidebar-brand"
            size="sidebar-brand"
            onClick={() => onNavigate({ tab: 'overview' })}
            aria-label={t('nav.overview')}
          >
            <BrandMark collapsed={collapsed} />
          </Button>

          {isMobile && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('sidebar.closeMenu')}
              onClick={onCloseMobile}
            >
              <X className="size-4" />
            </Button>
          )}
        </div>

        {/* Group Switcher */}
        {(isOperator || (hasActiveGroup && currentGroup)) && (
          <div className="shrink-0">
            {isOperator || activeGroups.length > 1 ? (
              <Popover
                open={groupMenuOpen}
                onOpenChange={(open) => {
                  setGroupMenuOpen(open);
                  if (open) setGroupTipOpen(false);
                }}
              >
                <Tooltip
                  open={!collapsed ? false : groupMenuOpen ? false : groupTipOpen}
                  onOpenChange={(next) =>
                    setGroupTipOpen(collapsed && !groupMenuOpen ? next : false)
                  }
                >
                  <PopoverTrigger
                    render={
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            variant={collapsed ? 'sidebar-switcher-collapsed' : 'sidebar-switcher'}
                            size={collapsed ? 'sidebar-switcher-collapsed' : 'sidebar-switcher'}
                            aria-label={
                              currentGroup
                                ? t('header.group.switchAria', {
                                    name: currentGroup.group_name,
                                  })
                                : t('header.group.switchEmptyAria')
                            }
                          />
                        }
                      />
                    }
                  >
                    {collapsed ? (
                      currentGroup ? (
                        <span className="flex size-7 items-center justify-center rounded-lg bg-background text-xs font-semibold text-foreground shadow-sm dark:bg-secondary dark:shadow-none">
                          {groupMonogram(currentGroup.group_name)}
                        </span>
                      ) : (
                        <Plus className="size-4 text-muted-foreground" />
                      )
                    ) : currentGroup ? (
                      <>
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {currentGroup.group_name}
                          </span>
                          <PlanTierBadge
                            tier={currentGroup.plan_tier}
                            size="xs"
                            className="shrink-0"
                          />
                        </span>
                        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                      </>
                    ) : (
                      <>
                        <span className="truncate text-sm text-muted-foreground">
                          {t('header.group.emptyLabel')}
                        </span>
                        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                      </>
                    )}
                  </PopoverTrigger>
                  <TooltipContent side="right" sideOffset={8}>
                    {currentGroup
                      ? `${currentGroup.group_name} · ${PLAN_TIER_LABELS[normalizePlanTier(currentGroup.plan_tier)]}`
                      : t('header.group.emptyLabel')}
                  </TooltipContent>
                </Tooltip>
                <PopoverContent
                  align="start"
                  side={collapsed ? 'right' : 'bottom'}
                  sideOffset={collapsed ? 8 : 6}
                  className="w-64"
                >
                  <div className="px-2.5 py-1 text-xs font-medium text-muted-foreground">
                    {t('header.group.switchTitle')}
                  </div>
                  {activeGroups.length > 0 && currentGroup ? (
                    <div className="flex max-h-60 flex-col gap-0.5 overflow-y-auto overscroll-contain">
                      {activeGroups.map((g) => {
                        const isActive = g.group_id === currentGroup.group_id;
                        return (
                          <PopoverItem
                            key={g.group_id}
                            variant={isActive ? 'active' : 'default'}
                            onClick={() => {
                              onSelectGroup(g.group_id);
                              setGroupMenuOpen(false);
                            }}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm font-medium">
                                {g.group_name}
                              </span>
                              <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                                <PlanTierBadge tier={g.plan_tier} size="xs" />
                                <span>
                                  {t('header.group.memberCount', { count: g.member_count })}
                                </span>
                              </span>
                            </span>
                            {isActive && <Check className="size-3.5 shrink-0 text-foreground" />}
                          </PopoverItem>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="px-2.5 py-1.5 text-xs text-muted-foreground">
                      {t('header.group.emptyListHint')}
                    </div>
                  )}
                  {isOperator && (
                    <>
                      <div className="my-1 h-px bg-border" />
                      <PopoverItem
                        onClick={() => {
                          setGroupMenuOpen(false);
                          onOpenCreateGroup();
                        }}
                      >
                        <span className="flex items-center gap-2 font-medium">
                          <Plus className="size-3.5 text-muted-foreground" />
                          <span>{t('header.group.create')}</span>
                        </span>
                      </PopoverItem>

                      {archivedGroups.length > 0 && (
                        <>
                          <div className="my-1 h-px bg-border" />
                          <div className="px-2.5 py-1 text-xs font-medium text-muted-foreground">
                            {t('header.group.archived', { count: archivedGroups.length })}
                          </div>
                          <div className="flex max-h-36 flex-col gap-0.5 overflow-y-auto overscroll-contain p-0.5">
                            {archivedGroups.map((g) => (
                              <div
                                key={g.group_id}
                                className="flex items-center justify-between gap-2 rounded-md px-2.5 py-1"
                              >
                                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                                  {g.group_name}
                                </span>
                                <span className="flex shrink-0 items-center gap-0.5">
                                  <ActionIconButton
                                    label={t('header.group.restoreAria', { name: g.group_name })}
                                    size="icon-xs"
                                    disabled={restoringId === g.group_id}
                                    onClick={() => void handleRestoreGroup(g)}
                                  >
                                    <RotateCcw className="size-3.5" />
                                  </ActionIconButton>
                                  <ActionIconButton
                                    label={t('header.group.deleteAria', { name: g.group_name })}
                                    size="icon-xs"
                                    destructive
                                    onClick={() => {
                                      setGroupMenuOpen(false);
                                      onRequestDeleteGroup(g);
                                    }}
                                  >
                                    <Trash2 className="size-3.5" />
                                  </ActionIconButton>
                                </span>
                              </div>
                            ))}
                          </div>
                        </>
                      )}
                    </>
                  )}
                </PopoverContent>
              </Popover>
            ) : currentGroup ? (
              collapsed ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <div className="flex h-9 w-full items-center justify-center select-none">
                        <span className="flex size-7 items-center justify-center rounded-lg bg-background text-xs font-semibold text-foreground shadow-sm dark:bg-secondary dark:shadow-none">
                          {groupMonogram(currentGroup.group_name)}
                        </span>
                      </div>
                    }
                  />
                  <TooltipContent side="right" sideOffset={8}>
                    {currentGroup.group_name} ·{' '}
                    {PLAN_TIER_LABELS[normalizePlanTier(currentGroup.plan_tier)]}
                  </TooltipContent>
                </Tooltip>
              ) : (
                <div className="flex h-9 items-center justify-between gap-2 rounded-xl bg-black/4 px-2.5 dark:bg-white/6">
                  <span className="truncate text-sm font-medium text-foreground">
                    {currentGroup.group_name}
                  </span>
                  <PlanTierBadge tier={currentGroup.plan_tier} size="xs" className="shrink-0" />
                </div>
              )
            ) : null}
          </div>
        )}

        {/* Navigation Sections */}
        <nav
          aria-label={t('nav.ariaLabel')}
          className="no-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain pt-0.5"
        >
          <div ref={navTrackRef} className="relative flex flex-col gap-4">
            <span
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute inset-x-0 top-0 rounded-xl bg-background shadow-sm dark:bg-secondary dark:shadow-none',
                pillAnimated
                  ? 'transition-[transform,height,opacity] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none'
                  : 'transition-none',
                navPill ? 'opacity-100' : 'opacity-0',
              )}
              style={
                navPill
                  ? {
                      transform: `translateY(${navPill.top}px)`,
                      height: `${navPill.height}px`,
                    }
                  : undefined
              }
            />

            {primaryItems.length > 0 && (
              <div className="flex flex-col gap-0.5">
                {primaryItems.map((item) => (
                  <SidebarNavButton
                    key={item.id}
                    item={item}
                    collapsed={collapsed}
                    buttonRef={setItemRef(item.id)}
                  />
                ))}
              </div>
            )}

            <div className="flex flex-col gap-0.5">
              {collapsed ? (
                primaryItems.length > 0 && <div className="mx-2.5 my-1 h-px bg-border/60" />
              ) : (
                <div className="px-3.5 pb-0.5 text-xs font-medium text-muted-foreground select-none">
                  {t('nav.sectionMine')}
                </div>
              )}
              {personalItems.map((item) => (
                <SidebarNavButton
                  key={item.id}
                  item={item}
                  collapsed={collapsed}
                  buttonRef={setItemRef(item.id)}
                />
              ))}
            </div>

            {groupAdminItems.length > 0 && (
              <div className="flex flex-col gap-0.5">
                {collapsed ? (
                  <div className="mx-2.5 my-1 h-px bg-border/60" />
                ) : (
                  <div className="px-3.5 pb-0.5 text-xs font-medium text-muted-foreground select-none">
                    {t('nav.sectionGroupAdmin')}
                  </div>
                )}
                {groupAdminItems.map((item) => (
                  <SidebarNavButton
                    key={item.id}
                    item={item}
                    collapsed={collapsed}
                    buttonRef={setItemRef(item.id)}
                  />
                ))}
              </div>
            )}

            {globalItems.length > 0 && (
              <div className="flex flex-col gap-0.5">
                {collapsed ? (
                  <div className="mx-2.5 my-1 h-px bg-border/60" />
                ) : (
                  <div className="px-3.5 pb-0.5 text-xs font-medium text-muted-foreground select-none">
                    {t('nav.sectionGlobal')}
                  </div>
                )}
                {globalItems.map((item) => (
                  <SidebarNavButton
                    key={item.id}
                    item={item}
                    collapsed={collapsed}
                    buttonRef={setItemRef(item.id)}
                  />
                ))}
              </div>
            )}
          </div>
        </nav>
      </div>

      {/* Bottom Footer: Single Calm Account Row */}
      <div className="shrink-0 pt-2">
        <Popover
          open={accountMenuOpen}
          onOpenChange={(open) => {
            setAccountMenuOpen(open);
            if (open) setAccountTipOpen(false);
          }}
        >
          <Tooltip
            open={!collapsed ? false : accountMenuOpen ? false : accountTipOpen}
            onOpenChange={(next) => setAccountTipOpen(collapsed && !accountMenuOpen ? next : false)}
          >
            <PopoverTrigger
              render={
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="sidebar-account"
                      size={collapsed ? 'sidebar-account-collapsed' : 'sidebar-account'}
                      aria-label={accountLabel}
                    />
                  }
                />
              }
            >
              <span className={cn('flex min-w-0 items-center', collapsed ? '' : 'gap-2.5')}>
                <UserAvatar
                  size="sm"
                  isAdmin={isOperator || canManageGroup}
                  showAdminBadge={isOperator || canManageGroup}
                  name={resolvedMeName}
                />
                <span
                  className={cn(
                    'flex min-w-0 flex-col overflow-hidden transition-[max-width,opacity] duration-150 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none',
                    collapsed ? 'max-w-0 opacity-0' : 'max-w-34 opacity-100',
                  )}
                  aria-hidden={collapsed || undefined}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate text-sm leading-tight font-medium text-foreground">
                      {displayName}
                    </span>
                    {formattedShare ? (
                      <Badge
                        variant="muted"
                        size="xs"
                        tnum
                        title={t('sidebar.shareBadgeTitle', { pct: formattedShare })}
                      >
                        {formattedShare}
                      </Badge>
                    ) : isPausedMember ? (
                      <Badge variant="muted" size="xs">
                        {t('sidebar.shareBadgePaused')}
                      </Badge>
                    ) : null}
                  </span>
                  <span className="truncate text-xs leading-tight text-muted-foreground">
                    {accountSubtitle}
                  </span>
                </span>
              </span>
              {!collapsed && <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />}
            </PopoverTrigger>
            <TooltipContent side="right" sideOffset={8}>
              {formattedShare
                ? `${displayName} · ${t('sidebar.shareBadgeFull', { pct: formattedShare })}`
                : isPausedMember
                  ? `${displayName} · ${t('sidebar.shareBadgePaused')}`
                  : displayName}
            </TooltipContent>
          </Tooltip>

          <PopoverContent
            side={collapsed ? 'right' : 'top'}
            align={collapsed ? 'end' : 'start'}
            sideOffset={8}
            className="w-72"
          >
            <div className="px-2 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 truncate text-sm font-semibold text-foreground">
                  {displayName}
                </div>
                {formattedShare ? (
                  <Badge
                    variant="secondary"
                    tnum
                    title={t('sidebar.shareBadgeTitle', { pct: formattedShare })}
                  >
                    {t('sidebar.shareBadgeFull', { pct: formattedShare })}
                  </Badge>
                ) : isPausedMember ? (
                  <Badge variant="muted">{t('sidebar.shareBadgePaused')}</Badge>
                ) : null}
              </div>
              <div className="mono mt-0.5 truncate text-xs text-muted-foreground">
                {accountSubtitle}
              </div>
            </div>

            <div className="my-1.5 h-px bg-border" />

            {/* Inline Theme 3-way animated pill */}
            <div className="flex items-center justify-between gap-2 px-2 py-1">
              <span className="text-xs font-medium text-muted-foreground">
                {t('sidebar.themeLabel')}
              </span>
              <Tabs
                value={themeMode}
                onValueChange={(next) => {
                  if (next === 'light' || next === 'dark' || next === 'system') {
                    void updatePreferences({ theme: next as ThemeMode });
                  }
                }}
              >
                <TabsList size="xs" surface="card" aria-label={t('theme.switchAria')}>
                  {themeOptions.map((opt) => {
                    const Icon = opt.icon;
                    return (
                      <TabsTrigger key={opt.value} value={opt.value} size="xs">
                        <Icon className="size-3" aria-hidden="true" />
                        <span>{t(opt.labelKey)}</span>
                      </TabsTrigger>
                    );
                  })}
                </TabsList>
              </Tabs>
            </div>

            {/* Inline Locale 2-way animated pill */}
            <div className="flex items-center justify-between gap-2 px-2 py-1">
              <span className="text-xs font-medium text-muted-foreground">
                {t('sidebar.langLabel')}
              </span>
              <Tabs
                value={locale}
                onValueChange={(next) => {
                  if (next === 'zh-CN' || next === 'en') {
                    void updatePreferences({ locale: next as Locale });
                  }
                }}
              >
                <TabsList size="sm" surface="card" aria-label={t('profile.prefs.localeLabel')}>
                  <TabsTrigger value="zh-CN" size="sm">
                    {t('lang.shortZh')}
                  </TabsTrigger>
                  <TabsTrigger value="en" size="sm">
                    {t('lang.shortEn')}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>

            <div className="my-1.5 h-px bg-border" />

            <PopoverItem
              variant="destructive"
              onClick={() => {
                setAccountMenuOpen(false);
                void onLogout();
              }}
            >
              <span className="flex items-center gap-2">
                <LogOut className="size-3.5" />
                <span>{t('header.account.logout')}</span>
              </span>
            </PopoverItem>
            {!isOperator && (
              <div className="px-2.5 pt-1 pb-0.5 text-xs text-muted-foreground">
                {t('header.account.memberLogoutHint')}
              </div>
            )}
          </PopoverContent>
        </Popover>
      </div>
    </div>
  );
}
