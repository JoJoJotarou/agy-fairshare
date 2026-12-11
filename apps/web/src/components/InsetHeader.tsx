import { MAX_FAMILY_MEMBERS } from '@agy-fairshare/shared';
import {
  HelpCircle,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  UserPlus,
} from 'lucide-react';
import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ActionIconButton, UserAvatar } from '@/components/shared/AppPrimitives';
import { GitHubIcon } from '@/components/shared/BrandIcons';
import {
  AvatarGroup,
  AvatarGroupButton,
  AvatarGroupCount,
  AvatarGroupTrigger,
} from '@/components/ui/avatar';
import { Button, buttonVariants } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverItem, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useNowTick } from '@/hooks/useHubData';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { MemberOnline } from '@/types';
import { formatRelativeTime } from '@/utils';

const GITHUB_REPO_URL = 'https://github.com/JoJoJotarou/agy-fairshare';

export function BrandMark({
  compactOnMobile = false,
  collapsed = false,
}: {
  compactOnMobile?: boolean;
  collapsed?: boolean;
}) {
  return (
    <div className="inline-flex shrink-0 items-center text-foreground select-none">
      <svg
        width="20"
        height="20"
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        className="shrink-0"
      >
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
          'overflow-hidden text-sm font-semibold tracking-tight whitespace-nowrap transition-[max-width,opacity,margin] duration-150 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none',
          collapsed ? 'ml-0 max-w-0 opacity-0' : 'ml-2 max-w-32 opacity-100',
          compactOnMobile && 'hidden sm:inline-block',
        )}
        aria-hidden={collapsed || undefined}
      >
        FairShare
      </span>
    </div>
  );
}

interface HeaderSlotsContextValue {
  leadingEl: HTMLDivElement | null;
  actionsEl: HTMLDivElement | null;
  setLeadingEl: (el: HTMLDivElement | null) => void;
  setActionsEl: (el: HTMLDivElement | null) => void;
}

const HeaderSlotsContext = createContext<HeaderSlotsContextValue | null>(null);

export function HeaderSlotsProvider({ children }: { children: ReactNode }) {
  const [leadingEl, setLeadingEl] = useState<HTMLDivElement | null>(null);
  const [actionsEl, setActionsEl] = useState<HTMLDivElement | null>(null);

  const value = useMemo<HeaderSlotsContextValue>(
    () => ({ leadingEl, actionsEl, setLeadingEl, setActionsEl }),
    [leadingEl, actionsEl],
  );

  return <HeaderSlotsContext.Provider value={value}>{children}</HeaderSlotsContext.Provider>;
}

export function InsetHeaderLeading({ children }: { children: ReactNode }) {
  const ctx = useContext(HeaderSlotsContext);
  if (!ctx?.leadingEl) return null;
  return createPortal(children, ctx.leadingEl);
}

export function InsetHeaderActions({ children }: { children: ReactNode }) {
  const ctx = useContext(HeaderSlotsContext);
  if (!ctx?.actionsEl) return null;
  return createPortal(children, ctx.actionsEl);
}

export interface InsetHeaderProps {
  title: string;
  headerLeading?: ReactNode;
  headerActions?: ReactNode;
  hasActiveGroup: boolean;
  canManageGroup: boolean;
  sidebarCollapsed?: boolean;
  onToggleSidebarCollapse?: () => void;
  onOpenMobileMenu: () => void;
  onNavigateManageMembers?: () => void;
  onOpenAddMember?: () => void;
  onOpenHelpGuide: () => void;
  onRefresh: () => void | Promise<void>;
  syncing: boolean;
  onlineList: MemberOnline[];
}

export function InsetHeader({
  title,
  headerLeading,
  headerActions,
  hasActiveGroup,
  canManageGroup,
  sidebarCollapsed = false,
  onToggleSidebarCollapse,
  onOpenMobileMenu,
  onNavigateManageMembers,
  onOpenAddMember,
  onOpenHelpGuide,
  onRefresh,
  syncing,
  onlineList,
}: InsetHeaderProps) {
  const { locale, t } = useI18n();
  const slotsCtx = useContext(HeaderSlotsContext);
  const [syncMenuOpen, setSyncMenuOpen] = useState(false);
  const [syncTipOpen, setSyncTipOpen] = useState(false);

  const nonRemovedMemberCount = onlineList.filter((m) => m.status !== 'removed').length;
  const canAddMoreMembers = nonRemovedMemberCount < MAX_FAMILY_MEMBERS;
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

  return (
    <header className="sticky top-0 z-30 flex min-h-14 flex-wrap items-center justify-between gap-2.5 bg-background/90 px-4 py-3 backdrop-blur-md sm:gap-3 sm:px-7 md:rounded-t-inset">
      <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="-ml-1.5 md:hidden"
          aria-label={t('sidebar.openMenu')}
          onClick={onOpenMobileMenu}
        >
          <Menu className="size-4" aria-hidden="true" />
        </Button>

        {onToggleSidebarCollapse && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-sm"
                  className="-ml-1.5 hidden md:inline-flex"
                  aria-label={sidebarCollapsed ? t('sidebar.expand') : t('sidebar.collapse')}
                  onClick={onToggleSidebarCollapse}
                />
              }
            >
              {sidebarCollapsed ? (
                <PanelLeftOpen className="size-4" aria-hidden="true" />
              ) : (
                <PanelLeftClose className="size-4" aria-hidden="true" />
              )}
            </TooltipTrigger>
            <TooltipContent>
              {sidebarCollapsed ? t('sidebar.expand') : t('sidebar.collapse')}
            </TooltipContent>
          </Tooltip>
        )}

        <h1 className="truncate text-base font-semibold tracking-tight text-foreground">{title}</h1>

        {headerLeading}
        {slotsCtx && <div ref={slotsCtx.setLeadingEl} className="contents" />}
      </div>

      <div className="flex max-w-full flex-wrap items-center justify-end gap-2 sm:shrink-0 sm:gap-2.5">
        {headerActions}
        {slotsCtx && <div ref={slotsCtx.setActionsEl} className="contents" />}

        {hasActiveGroup && (
          <AvatarGroup>
            <Popover
              open={syncMenuOpen}
              onOpenChange={(open) => {
                setSyncMenuOpen(open);
                if (open) setSyncTipOpen(false);
              }}
            >
              <Tooltip
                open={syncMenuOpen ? false : syncTipOpen}
                onOpenChange={(next) => setSyncTipOpen(syncMenuOpen ? false : next)}
              >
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
                  <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto overscroll-contain">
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
                      className={cn('size-3.5 text-muted-foreground', syncing && 'animate-spin')}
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

            {canManageGroup &&
              (onOpenAddMember || onNavigateManageMembers) &&
              canAddMoreMembers && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <AvatarGroupButton
                        aria-label={t('header.sync.addMember')}
                        onClick={onOpenAddMember ?? onNavigateManageMembers}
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
                className={buttonVariants({ variant: 'ghost', size: 'icon-sm' })}
              />
            }
          >
            <GitHubIcon className="size-4" />
          </TooltipTrigger>
          <TooltipContent>{t('header.githubRepo')}</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
