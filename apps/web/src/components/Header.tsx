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
import { cn } from '@/lib/utils';
import type { GroupSummary, MemberOnline, MeProfile } from '@/types';
import { formatRelativeTime, MEMBER_STATUS_LABELS } from '@/utils';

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
    ? '正在同步成员数据…'
    : activeOnline.length > 0
      ? `成员同步状态：${syncedCount}/${activeOnline.length} 已同步`
      : '暂无活跃成员';

  const navItems: Array<{ value: TopTab; label: string }> = isOperator
    ? [
        { value: 'overview', label: '总览' },
        { value: 'breakdown', label: '消费明细' },
        { value: 'settings', label: '设置' },
      ]
    : canManageGroup
      ? [
          { value: 'overview', label: '总览' },
          { value: 'breakdown', label: '消费明细' },
          { value: 'my-devices', label: '我的设备' },
          { value: 'settings', label: '设置' },
        ]
      : [
          { value: 'overview', label: '总览' },
          { value: 'breakdown', label: '消费明细' },
          { value: 'my-devices', label: '我的设备' },
        ];

  const displayName = me?.display_name || (isOperator ? '管理员' : '成员');
  const accountLabel = `${displayName}账号菜单`;

  async function handleRestoreGroup(g: GroupSummary) {
    setRestoringId(g.group_id);
    try {
      await hubApi.updateGroup(g.group_id, { status: 'active' });
      notify(`已恢复「${g.group_name}」`);
      await onGroupsChanged();
      onSelectGroup(g.group_id);
      setGroupMenuOpen(false);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '恢复家庭组失败');
    } finally {
      setRestoringId(null);
    }
  }

  async function handleConfirmDeleteGroup() {
    if (!deletingGroup) return;
    setDeleteBusy(true);
    try {
      await hubApi.deleteGroup(deletingGroup.group_id);
      notify(`已永久删除「${deletingGroup.group_name}」`);
      setDeletingGroup(null);
      await onGroupsChanged();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '删除家庭组失败');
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
                          aria-label={`切换家庭组，当前为${currentGroup.group_name}`}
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
                        切换家庭组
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
                                  <span>{g.member_count}人</span>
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
                          <span>新建家庭组</span>
                        </span>
                      </PopoverItem>

                      {archivedGroups.length > 0 && (
                        <>
                          <div className="my-1 h-px bg-border" />
                          <div className="px-2.5 py-1 text-xs font-medium text-muted-foreground">
                            已归档 ({archivedGroups.length})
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
                                    label={`恢复「${g.group_name}」`}
                                    size="icon-xs"
                                    disabled={restoringId === g.group_id}
                                    onClick={() => void handleRestoreGroup(g)}
                                  >
                                    <RotateCcw className="size-3.5" />
                                  </ActionIconButton>
                                  <ActionIconButton
                                    label={`永久删除「${g.group_name}」`}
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

                <nav aria-label="主导航" className="hidden lg:flex">
                  <Tabs value={tab} onValueChange={(val) => onTabChange(val as TopTab)}>
                    <TabsList variant="nav" aria-label="主导航">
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
                      <span>成员同步状态</span>
                      <span className="tnum">
                        {syncing
                          ? '同步中…'
                          : activeOnline.length > 0
                            ? `${syncedCount}/${activeOnline.length} 已同步`
                            : '暂无成员'}
                      </span>
                    </div>
                    {onlineList.length === 0 ? (
                      <div className="px-2.5 py-2 text-xs text-muted-foreground">暂无同步记录</div>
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
                                  ? MEMBER_STATUS_LABELS[m.status]
                                  : formatRelativeTime(m.logs_flushed_until || m.last_seen_at, now)}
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
                        <span>立即刷新数据</span>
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
                          <span>添加或管理成员</span>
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
                          aria-label="添加成员"
                          onClick={onNavigateManageMembers}
                        />
                      }
                    >
                      <Plus />
                    </TooltipTrigger>
                    <TooltipContent>添加成员</TooltipContent>
                  </Tooltip>
                )}
              </AvatarGroup>
            )}

            <ActionIconButton label="使用指南与命令速查" onClick={onOpenHelpGuide}>
              <HelpCircle className="size-4" />
            </ActionIconButton>

            <Tooltip>
              <TooltipTrigger
                render={
                  <a
                    href={GITHUB_REPO_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="GitHub 仓库"
                    className={cn(
                      buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
                      'hidden sm:inline-flex',
                    )}
                  />
                }
              >
                <GitHubIcon className="size-4" />
              </TooltipTrigger>
              <TooltipContent>GitHub 仓库</TooltipContent>
            </Tooltip>

            <ThemeSwitcher />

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
                    name={me?.display_name}
                  />
                </PopoverTrigger>
                <TooltipContent>{accountLabel}</TooltipContent>
              </Tooltip>
              <PopoverContent align="end" className={me?.display_name ? 'w-60' : 'w-44'}>
                {me?.display_name ? (
                  <>
                    <div className="px-2.5 py-2">
                      <div className="truncate text-sm font-semibold text-foreground">
                        {me.display_name}
                      </div>
                      <div className="mono mt-0.5 truncate text-xs text-muted-foreground">
                        {me.google_email ||
                          myDevicesEmail ||
                          (isOperator ? '平台管理员' : '家庭成员')}
                      </div>
                    </div>
                    <div className="my-1 h-px bg-border" />
                  </>
                ) : !isOperator ? (
                  <>
                    <div className="px-2.5 py-2">
                      <div className="text-sm font-semibold text-foreground">{displayName}</div>
                      <div className="mono mt-0.5 truncate text-xs text-muted-foreground">
                        {myDevicesEmail || '家庭成员'}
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
                    <span>退出登录</span>
                  </span>
                </PopoverItem>
                {!isOperator && (
                  <div className="px-2.5 pt-1 pb-0.5 text-xs text-muted-foreground">
                    退出后重新打开专属链接即可进入
                  </div>
                )}
              </PopoverContent>
            </Popover>
          </div>
        </header>

        {/* Mobile & Tablet Secondary Navigation Row (< lg) */}
        {hasActiveGroup && (
          <nav aria-label="主导航" className="border-t border-border/70 px-4 py-1.5 lg:hidden">
            <Tabs value={tab} onValueChange={(val) => onTabChange(val as TopTab)}>
              <TabsList variant="nav" aria-label="主导航">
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
        title="永久删除家庭组"
        description={`此操作不可恢复，将永久清空「${deletingGroup?.group_name ?? ''}」下的所有成员、设备和历史用量记录。`}
        confirmLabel="确认永久删除"
        danger
        busy={deleteBusy}
        onConfirm={handleConfirmDeleteGroup}
        onCancel={() => setDeletingGroup(null)}
      />
    </>
  );
}
