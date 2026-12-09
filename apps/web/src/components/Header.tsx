import {
  Check,
  ChevronDown,
  HelpCircle,
  LogOut,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  UserPlus,
} from 'lucide-react';
import { useState } from 'react';
import { ApiError, hubApi } from '@/api';
import {
  ActionIconButton,
  ConfirmDialog,
  PlanTierBadge,
  ThemeSwitcher,
  UserAvatar,
} from '@/components/shared/AppPrimitives';
import { GitHubIcon } from '@/components/shared/BrandIcons';
import {
  AvatarGroup,
  AvatarGroupButton,
  AvatarGroupCount,
  AvatarGroupTrigger,
} from '@/components/ui/avatar';
import { Button, buttonVariants } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverItem, PopoverTrigger } from '@/components/ui/popover';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type TopTab, useNowTick } from '@/hooks/useHubData';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { GroupSummary, MemberOnline, MeProfile } from '@/types';
import { formatRelativeTime } from '@/utils';

const GITHUB_REPO_URL = 'https://github.com/JoJoJotarou/agy-fairshare';

export function BrandMark({ compactOnMobile = false }: { compactOnMobile?: boolean }) {
  return (
    <div className="inline-flex shrink-0 items-center gap-2 text-foreground select-none">
      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <circle
          cx="10"
          cy="10"
          r="7.5"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeOpacity="0.18"
        />
        <path
          d="M10 2.5A7.5 7.5 0 0 1 17.5 10"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
        <path
          d="M10 17.5A7.5 7.5 0 0 1 2.5 10"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
        <circle cx="10" cy="10" r="2.2" fill="currentColor" />
      </svg>
      <span
        className={cn(
          'text-sm font-semibold tracking-tight',
          compactOnMobile && 'hidden sm:inline',
        )}
      >
        FairShare
      </span>
    </div>
  );
}

function HeaderSlash() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      className="shrink-0 text-muted-foreground/45 select-none"
      aria-hidden="true"
    >
      <path d="M10.5 2.5L5.5 13.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  );
}

export interface HeaderProps {
  tab: TopTab;
  onTabChange: (tab: TopTab) => void;
  isOperator: boolean;
  canManageGroup: boolean;
  me: MeProfile | null;
  myDevicesEmail: string | null;
  activeGroups: GroupSummary[];
  archivedGroups: GroupSummary[];
  currentGroup: GroupSummary | null;
  onSelectGroup: (groupId: string) => void;
  onOpenCreateGroup: () => void;
  onNavigateManageMembers?: () => void;
  onGroupsChanged: () => Promise<void>;
  onOpenHelpGuide: () => void;
  onRefresh: () => void | Promise<void>;
  onPrefetchBreakdown?: () => void;
  onLogout: () => void | Promise<void>;
  notify: (msg: string) => void;
  syncing: boolean;
  onlineList: MemberOnline[];
}

export function Header({
  tab,
  onTabChange,
  isOperator,
  canManageGroup,
  me,
  myDevicesEmail,
  activeGroups,
  archivedGroups,
  currentGroup,
  onSelectGroup,
  onOpenCreateGroup,
  onNavigateManageMembers,
  onGroupsChanged,
  onOpenHelpGuide,
  onRefresh,
  onPrefetchBreakdown,
  onLogout,
  notify,
  syncing,
  onlineList,
}: HeaderProps) {
  const { locale, toggleLocale, t } = useI18n();
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const [syncMenuOpen, setSyncMenuOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletingGroup, setDeletingGroup] = useState<GroupSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const hasActiveGroup = Boolean(currentGroup);
  const activeOnline = onlineList.filter((m) => m.status === 'active');
  const now = useNowTick();
  const isMemberFresh = (m: MemberOnline) =>
    m.status === 'active' &&
    Boolean(m.logs_flushed_until) &&
    now - Date.parse(m.logs_flushed_until!) <= 30 * 60_000;
  const syncedCount = activeOnline.filter(isMemberFresh).length;
  const sortedActiveOnline = [...activeOnline].sort(
    (a, b) => Number(isMemberFresh(b)) - Number(isMemberFresh(a)),
  );
  const visibleSyncAvatars = sortedActiveOnline.slice(0, 3);
  const overflowSyncCount = Math.max(0, sortedActiveOnline.length - visibleSyncAvatars.length);
  const syncLabel = syncing
    ? t('header.sync.syncing')
    : activeOnline.length > 0
      ? t('header.sync.status', { synced: syncedCount, total: activeOnline.length })
      : t('header.sync.noActive');

  const navItems: Array<{ value: TopTab; label: string }> = isOperator
    ? [
        { value: 'overview', label: t('nav.overview') },
        { value: 'breakdown', label: t('nav.breakdown') },
        { value: 'settings', label: t('nav.settings') },
      ]
    : canManageGroup
      ? [
          { value: 'overview', label: t('nav.overview') },
          { value: 'breakdown', label: t('nav.breakdown') },
          { value: 'my-devices', label: t('nav.myDevices') },
          { value: 'settings', label: t('nav.settings') },
        ]
      : [
          { value: 'overview', label: t('nav.overview') },
          { value: 'breakdown', label: t('nav.breakdown') },
          { value: 'my-devices', label: t('nav.myDevices') },
        ];

  const isUnresolvedOperator = Boolean(me?.is_operator && !me.user_id);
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
      <div className="sticky top-0 z-40 border-b border-border bg-background/85 backdrop-blur-md">
        {/* Single-row Desktop Header (h-14) */}
        <header className="mx-auto flex h-14 max-w-260 items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
            <BrandMark compactOnMobile />

            {hasActiveGroup && currentGroup && (
              <>
                <HeaderSlash />

                {isOperator ? (
                  <Popover open={groupMenuOpen} onOpenChange={setGroupMenuOpen}>
                    <PopoverTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={t('header.group.switchAria', {
                            name: currentGroup.group_name,
                          })}
                          className="min-w-0 shrink max-w-36 sm:max-w-52"
                        />
                      }
                    >
                      <span className="truncate">{currentGroup.group_name}</span>
                      <PlanTierBadge
                        tier={currentGroup.plan_tier}
                        size="xs"
                        className="hidden shrink-0 sm:inline-flex"
                      />
                      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-64">
                      <div className="px-2.5 py-1 text-xs font-medium text-muted-foreground">
                        {t('header.group.switchTitle')}
                      </div>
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
                                      setDeletingGroup(g);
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
                    </PopoverContent>
                  </Popover>
                ) : (
                  <span className="inline-flex min-w-0 max-w-36 items-center gap-1.5 px-1 text-sm font-medium text-foreground sm:max-w-48">
                    <span className="truncate">{currentGroup.group_name}</span>
                    <PlanTierBadge
                      tier={currentGroup.plan_tier}
                      size="xs"
                      className="hidden shrink-0 sm:inline-flex"
                    />
                  </span>
                )}

                <span className="hidden shrink-0 lg:inline-flex" aria-hidden="true">
                  <HeaderSlash />
                </span>

                <nav aria-label={t('nav.ariaLabel')} className="hidden lg:flex">
                  <Tabs value={tab} onValueChange={(val) => onTabChange(val as TopTab)}>
                    <TabsList variant="nav" aria-label={t('nav.ariaLabel')}>
                      {navItems.map((item) => (
                        <TabsTrigger
                          key={item.value}
                          value={item.value}
                          onMouseEnter={
                            item.value === 'breakdown' ? onPrefetchBreakdown : undefined
                          }
                          onFocus={item.value === 'breakdown' ? onPrefetchBreakdown : undefined}
                        >
                          {item.label}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>
                </nav>
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            {hasActiveGroup && (
              <AvatarGroup>
                <Popover open={syncMenuOpen} onOpenChange={setSyncMenuOpen}>
                  <Tooltip>
                    <PopoverTrigger
                      render={
                        <TooltipTrigger
                          render={<AvatarGroupTrigger size="sm" aria-label={syncLabel} />}
                        />
                      }
                    >
                      {visibleSyncAvatars.map((m) => (
                        <UserAvatar
                          key={m.user_id}
                          name={m.display_name}
                          size="sm"
                          statusTone={syncing ? 'warn' : isMemberFresh(m) ? 'ok' : 'warn'}
                        />
                      ))}
                      {(overflowSyncCount > 0 || visibleSyncAvatars.length === 0) && (
                        <AvatarGroupCount>
                          {visibleSyncAvatars.length === 0 ? '0' : `+${overflowSyncCount}`}
                        </AvatarGroupCount>
                      )}
                    </PopoverTrigger>
                    <TooltipContent>{syncLabel}</TooltipContent>
                  </Tooltip>
                  <PopoverContent align="end" className="w-64">
                    <div className="flex items-center justify-between gap-2 px-2.5 py-1 text-xs font-medium text-muted-foreground">
                      <span>{t('header.sync.title')}</span>
                      <span className="tnum">
                        {syncing
                          ? t('header.sync.inProgress')
                          : activeOnline.length > 0
                            ? t('header.sync.shortStatus', {
                                synced: syncedCount,
                                total: activeOnline.length,
                              })
                            : t('header.sync.none')}
                      </span>
                    </div>
                    {onlineList.length === 0 ? (
                      <div className="px-2.5 py-2 text-xs text-muted-foreground">
                        {t('header.sync.empty')}
                      </div>
                    ) : (
                      <div className="flex max-h-55 flex-col gap-0.5 overflow-y-auto overscroll-contain">
                        {onlineList.map((m) => {
                          const fresh = isMemberFresh(m);
                          const tone: 'ok' | 'warn' | 'muted' =
                            m.status !== 'active' ? 'muted' : fresh ? 'ok' : 'warn';
                          return (
                            <div
                              key={m.user_id}
                              className="flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs"
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <UserAvatar name={m.display_name} size="sm" statusTone={tone} />
                                <span className="truncate font-medium text-foreground">
                                  {m.display_name}
                                </span>
                              </span>
                              <span className="shrink-0 text-xs text-muted-foreground">
                                {m.status !== 'active'
                                  ? t(
                                      m.status === 'paused'
                                        ? 'memberStatus.paused'
                                        : 'memberStatus.removed',
                                    )
                                  : formatRelativeTime(
                                      m.logs_flushed_until || m.last_seen_at,
                                      now,
                                      locale,
                                    )}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <div className="my-1 h-px bg-border" />
                    <PopoverItem
                      onClick={() => {
                        setSyncMenuOpen(false);
                        void onRefresh();
                      }}
                    >
                      <span className="flex items-center gap-2 font-medium">
                        <RefreshCw
                          className={cn(
                            'size-3.5 text-muted-foreground',
                            syncing && 'animate-spin',
                          )}
                        />
                        <span>{t('header.sync.refreshNow')}</span>
                      </span>
                    </PopoverItem>
                    {canManageGroup && onNavigateManageMembers && (
                      <PopoverItem
                        onClick={() => {
                          setSyncMenuOpen(false);
                          onNavigateManageMembers();
                        }}
                      >
                        <span className="flex items-center gap-2 font-medium">
                          <UserPlus className="size-3.5 text-muted-foreground" />
                          <span>{t('header.sync.manageMembers')}</span>
                        </span>
                      </PopoverItem>
                    )}
                  </PopoverContent>
                </Popover>

                {canManageGroup && onNavigateManageMembers && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <AvatarGroupButton
                          aria-label={t('header.sync.addMember')}
                          onClick={onNavigateManageMembers}
                        />
                      }
                    >
                      <Plus />
                    </TooltipTrigger>
                    <TooltipContent>{t('header.sync.addMember')}</TooltipContent>
                  </Tooltip>
                )}
              </AvatarGroup>
            )}

            <ActionIconButton label={t('header.helpGuide')} onClick={onOpenHelpGuide}>
              <HelpCircle className="size-4" />
            </ActionIconButton>

            <Tooltip>
              <TooltipTrigger
                render={
                  <a
                    href={GITHUB_REPO_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={t('header.githubRepo')}
                    className={cn(
                      buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
                      'hidden sm:inline-flex',
                    )}
                  />
                }
              >
                <GitHubIcon className="size-4" />
              </TooltipTrigger>
              <TooltipContent>{t('header.githubRepo')}</TooltipContent>
            </Tooltip>

            <ThemeSwitcher />

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={toggleLocale}
                    aria-label={locale === 'zh-CN' ? t('lang.toggleToEn') : t('lang.toggleToZh')}
                    className="h-8"
                  />
                }
              >
                {locale === 'zh-CN' ? t('lang.shortEn') : t('lang.shortZh')}
              </TooltipTrigger>
              <TooltipContent>
                {locale === 'zh-CN' ? t('lang.toggleToEn') : t('lang.toggleToZh')}
              </TooltipContent>
            </Tooltip>

            <Popover open={accountMenuOpen} onOpenChange={setAccountMenuOpen}>
              <Tooltip>
                <PopoverTrigger
                  render={
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="avatar"
                          size="icon-sm"
                          aria-label={accountLabel}
                        />
                      }
                    />
                  }
                >
                  <UserAvatar
                    isAdmin={isOperator || canManageGroup}
                    showAdminBadge={isOperator || canManageGroup}
                    name={resolvedMeName}
                  />
                </PopoverTrigger>
                <TooltipContent>{accountLabel}</TooltipContent>
              </Tooltip>
              <PopoverContent align="end" className={resolvedMeName ? 'w-60' : 'w-44'}>
                {resolvedMeName ? (
                  <>
                    <div className="px-2.5 py-2">
                      <div className="truncate text-sm font-semibold text-foreground">
                        {resolvedMeName}
                      </div>
                      <div className="mono mt-0.5 truncate text-xs text-muted-foreground">
                        {me?.google_email ||
                          myDevicesEmail ||
                          (isOperator
                            ? t('header.role.platformOperator')
                            : t('header.role.familyMember'))}
                      </div>
                    </div>
                    <div className="my-1 h-px bg-border" />
                  </>
                ) : !isOperator ? (
                  <>
                    <div className="px-2.5 py-2">
                      <div className="text-sm font-semibold text-foreground">{displayName}</div>
                      <div className="mono mt-0.5 truncate text-xs text-muted-foreground">
                        {myDevicesEmail || t('header.role.familyMember')}
                      </div>
                    </div>
                    <div className="my-1 h-px bg-border" />
                  </>
                ) : null}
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
        </header>

        {/* Mobile & Tablet Secondary Navigation Row (< lg) */}
        {hasActiveGroup && (
          <nav
            aria-label={t('nav.ariaLabel')}
            className="border-t border-border/70 px-4 py-1.5 lg:hidden"
          >
            <Tabs value={tab} onValueChange={(val) => onTabChange(val as TopTab)}>
              <TabsList variant="nav" aria-label={t('nav.ariaLabel')}>
                {navItems.map((item) => (
                  <TabsTrigger
                    key={item.value}
                    value={item.value}
                    onMouseEnter={item.value === 'breakdown' ? onPrefetchBreakdown : undefined}
                    onFocus={item.value === 'breakdown' ? onPrefetchBreakdown : undefined}
                  >
                    {item.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </nav>
        )}
      </div>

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
