import {
  createElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import useSWR, { SWRConfig, useSWRConfig, type SWRConfiguration } from 'swr';
import { ApiError, hubApi } from '@/api';
import { useI18n } from '@/i18n';
import type {
  AdminOverview,
  BreakdownRange,
  BreakdownResponse,
  DashboardResponse,
  DeviceRecord,
  GroupsListResponse,
} from '@/types';

export type AuthState = 'booting' | 'authed' | 'guest';
export type TopTab = 'overview' | 'breakdown' | 'my-devices' | 'settings';
export type SettingsSubTab = 'members' | 'devices' | 'rules' | 'general' | 'rates';
export type BreakdownSubTab = 'usage' | 'events' | 'rates';

export interface NavState {
  groupId: string | null;
  tab: TopTab;
  settingsSub: SettingsSubTab;
  breakdownSub: BreakdownSubTab;
}

const VALID_TOP_TABS = new Set<TopTab>(['overview', 'breakdown', 'my-devices', 'settings']);
const VALID_SETTINGS_SUBS = new Set<SettingsSubTab>([
  'general',
  'members',
  'devices',
  'rules',
  'rates',
]);
const VALID_BREAKDOWN_SUBS = new Set<BreakdownSubTab>(['usage', 'events', 'rates']);

const DEFAULT_NAV: NavState = {
  groupId: null,
  tab: 'overview',
  settingsSub: 'general',
  breakdownSub: 'usage',
};

export function parseNavSearch(search: string): NavState {
  const params = new URLSearchParams(search);
  const rawTab = params.get('tab');
  const rawSub = params.get('sub');
  const rawGroup = params.get('group')?.trim() || null;

  const tab: TopTab =
    rawTab && VALID_TOP_TABS.has(rawTab as TopTab) ? (rawTab as TopTab) : 'overview';
  const settingsSub: SettingsSubTab =
    tab === 'settings' && rawSub && VALID_SETTINGS_SUBS.has(rawSub as SettingsSubTab)
      ? (rawSub as SettingsSubTab)
      : 'general';
  const breakdownSub: BreakdownSubTab =
    tab === 'breakdown' && rawSub && VALID_BREAKDOWN_SUBS.has(rawSub as BreakdownSubTab)
      ? (rawSub as BreakdownSubTab)
      : 'usage';

  return { groupId: rawGroup, tab, settingsSub, breakdownSub };
}

export function serializeNavUrl(nav: NavState, pathname = '/'): string {
  const params = new URLSearchParams();
  if (nav.groupId) params.set('group', nav.groupId);
  if (nav.tab !== 'overview') params.set('tab', nav.tab);
  if (nav.tab === 'settings' && nav.settingsSub !== 'general') {
    params.set('sub', nav.settingsSub);
  } else if (nav.tab === 'breakdown' && nav.breakdownSub !== 'usage') {
    params.set('sub', nav.breakdownSub);
  }
  const qs = params.toString();
  return `${pathname}${qs ? `?${qs}` : ''}`;
}

function readNavFromLocation(): NavState {
  if (typeof window === 'undefined') return DEFAULT_NAV;
  return parseNavSearch(window.location.search);
}

function buildNavUrl(nav: NavState): string {
  if (typeof window === 'undefined') return '/';
  return serializeNavUrl(nav, window.location.pathname);
}

function writeNavHistory(nav: NavState, replace = false): void {
  if (typeof window === 'undefined') return;
  try {
    const nextUrl = buildNavUrl(nav);
    const curUrl = `${window.location.pathname}${window.location.search}`;
    if (replace) {
      if (nextUrl !== curUrl) {
        window.history.replaceState(nav, '', nextUrl);
      }
    } else if (nextUrl !== curUrl) {
      window.history.pushState(nav, '', nextUrl);
    }
  } catch {
    // ignore history errors in restricted environments
  }
}

export interface HubSWRProviderProps {
  children: ReactNode;
  onUnauthorized?: () => void;
  onError?: (err: unknown) => void;
}

export function HubSWRProvider({ children, onUnauthorized, onError }: HubSWRProviderProps) {
  const swrConfig = useMemo<SWRConfiguration>(
    () => ({
      revalidateOnFocus: false,
      shouldRetryOnError: false,
      dedupingInterval: 2000,
      onError: (err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized?.();
          return;
        }
        onError?.(err);
      },
    }),
    [onUnauthorized, onError],
  );

  return createElement(SWRConfig, { value: swrConfig }, children);
}

export function useNowTick(intervalMs = 30_000): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const tick = () => setNowMs(Date.now());
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') tick();
    }, intervalMs);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs]);

  return nowMs;
}

export function useClearHubCache() {
  const { mutate } = useSWRConfig();
  return useCallback(() => mutate(() => true, undefined, { revalidate: false }), [mutate]);
}

export function useGroups(enabled: boolean, config?: SWRConfiguration<GroupsListResponse>) {
  return useSWR<GroupsListResponse>(
    enabled ? (['groups'] as const) : null,
    () => hubApi.listGroups(true),
    config,
  );
}

export const DASHBOARD_POLL_MS = 120_000;
export const BREAKDOWN_POLL_MS = 180_000;

export function resolveHubPollingIntervals(opts: {
  tab: TopTab;
  breakdownSub: BreakdownSubTab;
  breakdownRange: BreakdownRange;
}): {
  pollMs: number;
  breakdownPollMs: number;
} {
  // Pause auto-polling on settings tab so unsaved form drafts are never wiped mid-edit
  const pollMs = opts.tab === 'settings' ? 0 : DASHBOARD_POLL_MS;
  const breakdownPollMs =
    opts.tab === 'breakdown' && opts.breakdownSub === 'usage' && opts.breakdownRange !== '30d'
      ? BREAKDOWN_POLL_MS
      : 0;
  return { pollMs, breakdownPollMs };
}

export function useDashboard(groupId: string | null, config?: SWRConfiguration<DashboardResponse>) {
  return useSWR<DashboardResponse>(
    groupId ? (['dashboard', groupId] as const) : null,
    ([, gid]: readonly ['dashboard', string]) => hubApi.getDashboard(gid),
    { ...config, refreshWhenHidden: false },
  );
}

export function useBreakdown(
  groupId: string | null,
  range: BreakdownRange = '7d',
  config?: SWRConfiguration<BreakdownResponse>,
) {
  return useSWR<BreakdownResponse>(
    groupId ? (['breakdown', groupId, range] as const) : null,
    ([, gid, r]: readonly ['breakdown', string, BreakdownRange]) => hubApi.getBreakdown(gid, r),
    { ...config, refreshWhenHidden: false },
  );
}

export function useAdminOverview(groupId: string | null, config?: SWRConfiguration<AdminOverview>) {
  return useSWR<AdminOverview>(
    groupId ? (['admin-overview', groupId] as const) : null,
    ([, gid]: readonly ['admin-overview', string]) => hubApi.getAdminOverview(gid),
    { ...config, refreshWhenHidden: false },
  );
}

export function useMyDevices(
  enabled: boolean,
  config?: SWRConfiguration<{ devices: DeviceRecord[]; google_email: string | null }>,
) {
  return useSWR<{ devices: DeviceRecord[]; google_email: string | null }>(
    enabled ? (['my-devices'] as const) : null,
    () => hubApi.getMyDevices(),
    { ...config, refreshWhenHidden: false },
  );
}

export function hasHashToken(): boolean {
  if (typeof window === 'undefined') return false;
  const hash = window.location.hash || '';
  const token = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash).get('token');
  return Boolean(token?.trim());
}

export function consumeLoginTokenFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash || '';
  const token = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash).get('token');
  if (!token?.trim()) return null;
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  } catch {
    // ignore
  }
  return token.trim();
}

export function useHubWorkspace({
  sessionReady,
  explicitGuest,
  onSetSessionReady,
  onSetExplicitGuest,
  onSetLoginErr,
  notify,
}: {
  sessionReady: boolean;
  explicitGuest: boolean;
  onSetSessionReady: (ready: boolean) => void;
  onSetExplicitGuest: (guest: boolean) => void;
  onSetLoginErr: (err: string | null) => void;
  notify: (msg: string) => void;
}) {
  const { mutate: globalMutate } = useSWRConfig();
  const clearCache = useClearHubCache();
  const { t } = useI18n();
  const [nav, setNav] = useState<NavState>(() => readNavFromLocation());
  const [breakdownRange, setBreakdownRange] = useState<BreakdownRange>('7d');
  const [prefetchedBreakdownGroupId, setPrefetchedBreakdownGroupId] = useState<string | null>(null);
  const navRef = useRef<NavState>(nav);
  navRef.current = nav;

  const navigate = useCallback((patch: Partial<NavState>, options?: { replace?: boolean }) => {
    const next: NavState = { ...navRef.current, ...patch };
    navRef.current = next;
    writeNavHistory(next, Boolean(options?.replace));
    setNav(next);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const next = readNavFromLocation();
      navRef.current = next;
      setNav(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const { groupId: selectedGroupId, tab, settingsSub, breakdownSub } = nav;

  const setSelectedGroupId = useCallback(
    (groupId: string | null) => navigate({ groupId }),
    [navigate],
  );
  const setTab = useCallback((nextTab: TopTab) => navigate({ tab: nextTab }), [navigate]);
  const setSettingsSub = useCallback(
    (nextSub: SettingsSubTab) => navigate({ settingsSub: nextSub }),
    [navigate],
  );
  const setBreakdownSub = useCallback(
    (nextSub: BreakdownSubTab) => navigate({ breakdownSub: nextSub }),
    [navigate],
  );

  const groupsQ = useGroups(sessionReady);
  const groupsData = groupsQ.data;
  const authState: AuthState = explicitGuest
    ? 'guest'
    : groupsData
      ? 'authed'
      : groupsQ.error
        ? 'guest'
        : 'booting';
  const authed = authState === 'authed';

  useEffect(() => {
    if (authState === 'guest') {
      void clearCache();
      setPrefetchedBreakdownGroupId(null);
      setBreakdownRange('7d');
      setNav(DEFAULT_NAV);
      writeNavHistory(DEFAULT_NAV, true);
    }
  }, [authState, clearCache]);

  const isOperator = Boolean(groupsData?.is_operator);
  const me = groupsData?.me ?? null;
  const allGroups = useMemo(() => groupsData?.groups ?? [], [groupsData?.groups]);
  const activeGroups = useMemo(() => allGroups.filter((g) => g.status !== 'archived'), [allGroups]);
  const archivedGroups = useMemo(
    () => allGroups.filter((g) => g.status === 'archived'),
    [allGroups],
  );
  const activeGroupId =
    selectedGroupId && activeGroups.some((g) => g.group_id === selectedGroupId)
      ? selectedGroupId
      : (activeGroups[0]?.group_id ?? null);
  const currentGroup = activeGroups.find((g) => g.group_id === activeGroupId) ?? null;
  const canManageGroup = Boolean(
    isOperator || currentGroup?.role === 'admin' || me?.role === 'admin',
  );

  // Normalize forbidden/stale URL params once authenticated (replaceState, no extra history step)
  useEffect(() => {
    if (!authed) return;
    const patch: Partial<NavState> = {};
    if (!canManageGroup && nav.tab === 'settings') {
      patch.tab = 'overview';
    } else if (isOperator && nav.tab === 'my-devices') {
      patch.tab = 'overview';
    }
    if (nav.groupId && !activeGroups.some((g) => g.group_id === nav.groupId)) {
      patch.groupId = null;
    }
    if (Object.keys(patch).length > 0) {
      navigate(patch, { replace: true });
    }
  }, [authed, canManageGroup, isOperator, activeGroups, nav.tab, nav.groupId, navigate]);

  const gid = authed ? activeGroupId : null;
  const needDashboard = Boolean(gid);
  const needBreakdown = Boolean(gid && (tab === 'breakdown' || prefetchedBreakdownGroupId === gid));
  const needAdmin = Boolean(
    gid && canManageGroup && (tab === 'overview' || tab === 'breakdown' || tab === 'settings'),
  );
  const needMyDevices = Boolean(gid && !isOperator && (tab === 'overview' || tab === 'my-devices'));

  const activeBreakdownRange: BreakdownRange = tab === 'breakdown' ? breakdownRange : '7d';
  const { pollMs, breakdownPollMs } = resolveHubPollingIntervals({
    tab,
    breakdownSub,
    breakdownRange: activeBreakdownRange,
  });

  const dashboardQ = useDashboard(needDashboard ? gid : null, { refreshInterval: pollMs });
  const breakdownQ = useBreakdown(needBreakdown ? gid : null, activeBreakdownRange, {
    refreshInterval: breakdownPollMs,
    shouldRetryOnError: (err) =>
      tab === 'breakdown' && !(err instanceof ApiError && err.status === 401),
    errorRetryCount: 2,
    errorRetryInterval: 2000,
  });
  const adminQ = useAdminOverview(needAdmin ? gid : null, { refreshInterval: pollMs });
  const myDevicesQ = useMyDevices(needMyDevices, { refreshInterval: pollMs });

  const breakdownMutateRef = useRef(breakdownQ.mutate);
  breakdownMutateRef.current = breakdownQ.mutate;
  const breakdownErrorRef = useRef<unknown>(null);
  breakdownErrorRef.current = breakdownQ.error;
  const breakdownValidatingRef = useRef(false);
  breakdownValidatingRef.current = breakdownQ.isValidating;

  // Recover if an earlier hover-prefetch failed before the user switched to breakdown
  useEffect(() => {
    if (
      tab === 'breakdown' &&
      gid &&
      breakdownErrorRef.current &&
      !breakdownValidatingRef.current
    ) {
      void breakdownMutateRef.current();
    }
  }, [tab, gid]);

  const prefetchBreakdown = useCallback(() => {
    if (!gid) return;
    setPrefetchedBreakdownGroupId(gid);
  }, [gid]);

  const retryBreakdown = useCallback(async () => {
    if (!gid) return;
    await breakdownMutateRef.current();
  }, [gid]);

  const syncing =
    groupsQ.isValidating ||
    dashboardQ.isValidating ||
    breakdownQ.isValidating ||
    adminQ.isValidating ||
    myDevicesQ.isValidating;

  const refreshActive = async () => {
    await Promise.all([
      groupsQ.mutate(),
      needDashboard ? dashboardQ.mutate() : null,
      needBreakdown ? breakdownQ.mutate() : null,
      needAdmin ? adminQ.mutate() : null,
      needMyDevices ? myDevicesQ.mutate() : null,
    ]);
  };

  const refreshAdmin = async () => {
    await Promise.all([
      adminQ.mutate(),
      groupsQ.mutate(),
      needDashboard ? dashboardQ.mutate() : null,
      needBreakdown
        ? Promise.all([
            breakdownQ.mutate(),
            gid
              ? globalMutate(
                  (key) =>
                    Array.isArray(key) &&
                    key[0] === 'breakdown' &&
                    key[1] === gid &&
                    key[2] !== activeBreakdownRange,
                  undefined,
                  { revalidate: false },
                )
              : null,
          ])
        : gid
          ? globalMutate(
              (key) => Array.isArray(key) && key[0] === 'breakdown' && key[1] === gid,
              undefined,
              { revalidate: false },
            )
          : null,
    ]);
  };

  const handleLoginSuccess = async () => {
    onSetLoginErr(null);
    onSetExplicitGuest(false);
    if (sessionReady) {
      await globalMutate(['groups']);
    } else {
      onSetSessionReady(true);
    }
    navigate(DEFAULT_NAV, { replace: true });
  };

  const handleLogout = async () => {
    try {
      await hubApi.logout();
    } catch {
      // ignore if already expired
    }
    onSetSessionReady(false);
    onSetExplicitGuest(true);
    setPrefetchedBreakdownGroupId(null);
    setBreakdownRange('7d');
    void clearCache();
    navigate(DEFAULT_NAV, { replace: true });
    notify(t('header.account.signedOutToast'));
  };

  const memberNameMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const m of adminQ.data?.members ?? []) map[m.user_id] = m.display_name;
    for (const m of dashboardQ.data?.state?.members_online ?? []) map[m.user_id] = m.display_name;
    return map;
  }, [adminQ.data, dashboardQ.data]);

  return {
    authState,
    tab,
    setTab,
    settingsSub,
    setSettingsSub,
    breakdownSub,
    setBreakdownSub,
    breakdownRange,
    setBreakdownRange,
    selectedGroupId,
    setSelectedGroupId,
    navigate,
    isOperator,
    me,
    allGroups,
    activeGroups,
    archivedGroups,
    activeGroupId,
    currentGroup,
    canManageGroup,
    syncing,
    groupsQ,
    dashboardQ,
    breakdownQ,
    breakdownError: breakdownQ.error ?? null,
    adminQ,
    myDevicesQ,
    memberNameMap,
    refreshActive,
    refreshAdmin,
    prefetchBreakdown,
    retryBreakdown,
    handleLoginSuccess,
    handleLogout,
  };
}
