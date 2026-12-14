import { MAX_BREAKDOWN_HISTORY_CYCLES } from '@agy-fairshare/shared';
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
import { clearRecentEventsCache } from '@/lib/recentEventsCache';
import type {
  AdminCalibrationResponse,
  AdminOverview,
  BreakdownMode,
  BreakdownResponse,
  DashboardResponse,
  DeviceRecord,
  GroupsListResponse,
  MeProfile,
  PersonsListResponse,
  PoolId,
} from '@/types';

export type AuthState = 'booting' | 'authed' | 'guest';
export type TopTab = 'overview' | 'breakdown' | 'my-devices' | 'profile' | 'people' | 'settings';
export type SettingsSubTab = 'members' | 'devices' | 'rules' | 'general' | 'rates';
export type BreakdownSubTab = 'usage' | 'events' | 'rates';
export type BreakdownPoolFilter = 'all' | PoolId;

export interface NavState {
  groupId: string | null;
  tab: TopTab;
  settingsSub: SettingsSubTab;
  breakdownSub: BreakdownSubTab;
  breakdownPool: BreakdownPoolFilter;
  breakdownCycle: number;
}

const VALID_TOP_TABS = new Set<TopTab>([
  'overview',
  'breakdown',
  'my-devices',
  'profile',
  'people',
  'settings',
]);
const VALID_SETTINGS_SUBS = new Set<SettingsSubTab>([
  'general',
  'members',
  'devices',
  'rules',
  'rates',
]);
const VALID_BREAKDOWN_SUBS = new Set<BreakdownSubTab>(['usage', 'events', 'rates']);
const VALID_BREAKDOWN_POOLS = new Set<BreakdownPoolFilter>(['all', 'gemini', '3p']);

const DEFAULT_NAV: NavState = {
  groupId: null,
  tab: 'overview',
  settingsSub: 'general',
  breakdownSub: 'usage',
  breakdownPool: 'all',
  breakdownCycle: 0,
};

export function clampBreakdownCycle(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-MAX_BREAKDOWN_HISTORY_CYCLES, Math.min(0, Math.trunc(raw)));
}

function parseCycleQueryParam(raw: string | null): number {
  if (!raw || !/^-\d+$/.test(raw.trim())) return 0;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed >= 0) return 0;
  return clampBreakdownCycle(parsed);
}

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
  const rawPool = params.get('pool')?.trim() || null;
  const breakdownPool: BreakdownPoolFilter =
    tab === 'breakdown' && rawPool && VALID_BREAKDOWN_POOLS.has(rawPool as BreakdownPoolFilter)
      ? (rawPool as BreakdownPoolFilter)
      : 'all';
  const breakdownCycle = tab === 'breakdown' ? parseCycleQueryParam(params.get('cycle')) : 0;

  return { groupId: rawGroup, tab, settingsSub, breakdownSub, breakdownPool, breakdownCycle };
}

export function serializeNavUrl(nav: NavState, pathname = '/'): string {
  const params = new URLSearchParams();
  if (nav.groupId) params.set('group', nav.groupId);
  if (nav.tab !== 'overview') params.set('tab', nav.tab);
  if (nav.tab === 'settings' && nav.settingsSub !== 'general') {
    params.set('sub', nav.settingsSub);
  } else if (nav.tab === 'breakdown') {
    if (nav.breakdownSub !== 'usage') {
      params.set('sub', nav.breakdownSub);
    }
    if (nav.breakdownPool !== 'all') {
      params.set('pool', nav.breakdownPool);
    }
    const cleanCycle = clampBreakdownCycle(nav.breakdownCycle);
    if (cleanCycle < 0) {
      params.set('cycle', String(cleanCycle));
    }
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
      revalidateOnFocus: true,
      focusThrottleInterval: 30_000,
      revalidateOnReconnect: true,
      shouldRetryOnError: false,
      dedupingInterval: 30_000,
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
  return useCallback(() => {
    clearRecentEventsCache();
    return mutate(() => true, undefined, { revalidate: false });
  }, [mutate]);
}

export function useGroups(
  enabled: boolean,
  groupId: string | null = null,
  config?: SWRConfiguration<GroupsListResponse>,
) {
  return useSWR<GroupsListResponse>(
    enabled ? (['groups', groupId ?? ''] as const) : null,
    ([, gid]: readonly ['groups', string]) => hubApi.listGroups(true, gid || null),
    { keepPreviousData: groupId === null, ...config },
  );
}

export const DASHBOARD_POLL_MS = 120_000;
export const DASHBOARD_POST_EXPIRY_POLL_MS = 15_000;
export const BREAKDOWN_POLL_MS = 120_000;
const BOUNDARY_REFRESH_HORIZON_MS = 15 * 60_000;
const BOUNDARY_REFRESH_GRACE_MS = 3_000;

export function resolveHubPollingIntervals(opts: {
  tab: TopTab;
  breakdownSub: BreakdownSubTab;
  breakdownCycle: number;
}): {
  pollMs: number;
  breakdownPollMs: number;
} {
  // Keep polling active on all tabs (including settings) so device enrollment / status updates reflect automatically
  const pollMs = DASHBOARD_POLL_MS;
  const breakdownPollMs =
    opts.tab === 'breakdown' && opts.breakdownSub === 'usage' && opts.breakdownCycle === 0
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
  cycle = 0,
  mode: BreakdownMode = 'cycle',
  poolId: PoolId | null = null,
  config?: SWRConfiguration<BreakdownResponse>,
) {
  const poolKey = poolId ?? 'all';
  return useSWR<BreakdownResponse>(
    groupId ? (['breakdown', groupId, mode, poolKey, cycle] as const) : null,
    ([, gid, m, p, c]: readonly ['breakdown', string, BreakdownMode, 'all' | PoolId, number]) =>
      hubApi.getBreakdown(gid, c, { mode: m, poolId: p === 'all' ? null : p }),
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

export function useAdminCalibration(
  groupId: string | null,
  config?: SWRConfiguration<AdminCalibrationResponse>,
) {
  return useSWR<AdminCalibrationResponse>(
    groupId ? (['admin-calibration', groupId] as const) : null,
    ([, gid]: readonly ['admin-calibration', string]) => hubApi.getAdminCalibration(gid),
    { ...config, refreshWhenHidden: false },
  );
}

export function usePersons(enabled: boolean, config?: SWRConfiguration<PersonsListResponse>) {
  return useSWR<PersonsListResponse>(
    enabled ? (['admin-persons'] as const) : null,
    () => hubApi.listPersons(),
    { keepPreviousData: true, refreshWhenHidden: false, ...config },
  );
}

export function useMyDevices(
  enabled: boolean,
  groupId: string | null = null,
  config?: SWRConfiguration<{ devices: DeviceRecord[]; google_email: string | null }>,
) {
  return useSWR<{ devices: DeviceRecord[]; google_email: string | null }>(
    enabled ? (['my-devices', groupId] as const) : null,
    ([, gid]: readonly ['my-devices', string | null]) => hubApi.getMyDevices(gid),
    { ...config, refreshWhenHidden: false },
  );
}

export function useMyProfile(
  groupId: string | null,
  enabled: boolean,
  config?: SWRConfiguration<MeProfile>,
) {
  return useSWR<MeProfile>(
    enabled ? (['my-profile', groupId ?? ''] as const) : null,
    ([, gid]: readonly ['my-profile', string]) => hubApi.getMyProfile(gid || null),
    { ...config, refreshWhenHidden: false },
  );
}

export function hasHashToken(): boolean {
  if (typeof window === 'undefined') return false;
  const hash = window.location.hash || '';
  const token = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash).get('token');
  return Boolean(token?.trim());
}

export type HashLoginResult = { ok: true; groupId: string | null } | { ok: false; error: string };

export async function consumeLoginTokenFromHash(
  fallbackError = 'Invalid or expired sign-in link',
): Promise<HashLoginResult | null> {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash || '';
  const token = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash).get('token');
  if (!token?.trim()) return null;
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  } catch {
    // ignore
  }
  try {
    const res = await hubApi.loginWithToken(token.trim());
    return { ok: true, groupId: res.group_id ?? null };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof ApiError ? err.message : fallbackError,
    };
  }
}

export function useHubWorkspace({
  sessionReady,
  explicitGuest,
  hashLoginTarget,
  onConsumeHashLogin,
  onSetSessionReady,
  onSetExplicitGuest,
  onSetLoginErr,
  notify,
}: {
  sessionReady: boolean;
  explicitGuest: boolean;
  hashLoginTarget?: { groupId: string | null; nonce: number } | null;
  onConsumeHashLogin?: () => void;
  onSetSessionReady: (ready: boolean) => void;
  onSetExplicitGuest: (guest: boolean) => void;
  onSetLoginErr: (err: string | null) => void;
  notify: (msg: string) => void;
}) {
  const { mutate: globalMutate } = useSWRConfig();
  const clearCache = useClearHubCache();
  const { t } = useI18n();
  const [nav, setNav] = useState<NavState>(() => readNavFromLocation());
  const [prefetchedBreakdownGroupId, setPrefetchedBreakdownGroupId] = useState<string | null>(null);
  const [visitedBreakdownGid, setVisitedBreakdownGid] = useState<string | null>(null);
  const [visitedProfileScope, setVisitedProfileScope] = useState<string | null>(null);
  const navRef = useRef<NavState>(nav);
  navRef.current = nav;
  const cyclesByPoolRef = useRef<Record<BreakdownPoolFilter, number>>({
    all: 0,
    gemini: 0,
    '3p': 0,
    [nav.breakdownPool]: nav.breakdownCycle,
  });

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
      cyclesByPoolRef.current[next.breakdownPool] = next.breakdownCycle;
      setNav(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const {
    groupId: selectedGroupId,
    tab,
    settingsSub,
    breakdownSub,
    breakdownPool,
    breakdownCycle,
  } = nav;

  const setSelectedGroupId = useCallback(
    (groupId: string | null) => {
      cyclesByPoolRef.current = { all: 0, gemini: 0, '3p': 0 };
      navigate({ groupId, breakdownCycle: 0 });
    },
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
  const setBreakdownPool = useCallback(
    (nextPool: BreakdownPoolFilter) => {
      cyclesByPoolRef.current[navRef.current.breakdownPool] = navRef.current.breakdownCycle;
      const restoredCycle = cyclesByPoolRef.current[nextPool] ?? 0;
      navigate({ breakdownPool: nextPool, breakdownCycle: restoredCycle });
    },
    [navigate],
  );
  const setBreakdownCycle = useCallback(
    (nextCycle: number, opts?: { replace?: boolean }) => {
      const clamped = clampBreakdownCycle(nextCycle);
      cyclesByPoolRef.current[navRef.current.breakdownPool] = clamped;
      navigate({ breakdownCycle: clamped }, opts);
    },
    [navigate],
  );

  const groupsQ = useGroups(sessionReady, selectedGroupId);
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
      setVisitedBreakdownGid(null);
      setVisitedProfileScope(null);
      cyclesByPoolRef.current = { all: 0, gemini: 0, '3p': 0 };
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

  const onConsumeHashLoginRef = useRef(onConsumeHashLogin);
  onConsumeHashLoginRef.current = onConsumeHashLogin;
  const handledHashNonceRef = useRef(0);

  useEffect(() => {
    if (!authed || !hashLoginTarget) return;
    if (handledHashNonceRef.current === hashLoginTarget.nonce) return;

    let cancelled = false;
    const targetNonce = hashLoginTarget.nonce;
    const targetGroupId = hashLoginTarget.groupId;

    (async () => {
      clearRecentEventsCache();
      await globalMutate((key) => Array.isArray(key) && key[0] === 'groups');
      await globalMutate(
        (key) =>
          Array.isArray(key) &&
          (key[0] === 'dashboard' ||
            key[0] === 'breakdown' ||
            key[0] === 'admin-overview' ||
            key[0] === 'admin-calibration' ||
            key[0] === 'admin-persons' ||
            key[0] === 'my-devices' ||
            key[0] === 'my-profile'),
      );
      if (cancelled) return;
      handledHashNonceRef.current = targetNonce;
      cyclesByPoolRef.current = { all: 0, gemini: 0, '3p': 0 };
      navigate(
        {
          groupId: targetGroupId,
          tab: 'overview',
          breakdownPool: 'all',
          breakdownCycle: 0,
        },
        { replace: true },
      );
      onConsumeHashLoginRef.current?.();
    })();

    return () => {
      cancelled = true;
    };
  }, [authed, hashLoginTarget, globalMutate, navigate]);

  // Normalize forbidden/stale URL params once authenticated (replaceState, no extra history step)
  useEffect(() => {
    if (!authed || hashLoginTarget) return;
    const patch: Partial<NavState> = {};
    if ((!canManageGroup && nav.tab === 'settings') || (!isOperator && nav.tab === 'people')) {
      patch.tab = 'overview';
    }
    if (nav.groupId && !activeGroups.some((g) => g.group_id === nav.groupId)) {
      patch.groupId = null;
    }
    if (Object.keys(patch).length > 0) {
      navigate(patch, { replace: true });
    }
  }, [
    authed,
    hashLoginTarget,
    canManageGroup,
    isOperator,
    activeGroups,
    nav.tab,
    nav.groupId,
    navigate,
  ]);

  const gid = authed ? activeGroupId : null;
  const profileScope = authed ? (gid ?? '') : null;

  useEffect(() => {
    setPrefetchedBreakdownGroupId((prev) => (prev === gid ? prev : null));
    setVisitedBreakdownGid((prev) => (prev === gid ? prev : null));
    setVisitedProfileScope((prev) => (prev === profileScope ? prev : null));
  }, [gid, profileScope]);

  useEffect(() => {
    if (!authed) return;
    if (gid && (tab === 'breakdown' || prefetchedBreakdownGroupId === gid)) {
      setVisitedBreakdownGid(gid);
    }
    if (profileScope !== null && tab === 'profile') {
      setVisitedProfileScope(profileScope);
    }
  }, [authed, gid, profileScope, tab, prefetchedBreakdownGroupId]);

  const needDashboard = Boolean(gid);
  const needBreakdown = Boolean(
    gid &&
    (tab === 'breakdown' || prefetchedBreakdownGroupId === gid || visitedBreakdownGid === gid),
  );
  const needAdmin = Boolean(
    gid &&
    canManageGroup &&
    (tab === 'overview' ||
      tab === 'breakdown' ||
      tab === 'my-devices' ||
      tab === 'settings' ||
      tab === 'profile'),
  );
  const needAdminCalibration = Boolean(
    gid && canManageGroup && tab === 'settings' && settingsSub === 'rules',
  );
  const needMyDevices = Boolean(
    gid && !isOperator && (tab === 'overview' || tab === 'my-devices' || tab === 'profile'),
  );
  const needMyProfile = Boolean(
    authed &&
    (tab === 'profile' || (profileScope !== null && visitedProfileScope === profileScope)),
  );
  const needPersons = Boolean(authed && isOperator);

  const activeBreakdownCycle = breakdownCycle;
  const breakdownMode: BreakdownMode = breakdownPool === 'all' ? 'calendar' : 'cycle';
  const breakdownPoolId: PoolId | null = breakdownPool === 'all' ? null : breakdownPool;
  const isHistoricalBreakdown = activeBreakdownCycle < 0;
  const { pollMs, breakdownPollMs } = resolveHubPollingIntervals({
    tab,
    breakdownSub,
    breakdownCycle: activeBreakdownCycle,
  });

  const dashboardRefreshInterval = useCallback(
    (latest?: DashboardResponse): number => {
      const pools = latest?.state?.pools;
      if (pools) {
        const windows = [pools.gemini.w5h, pools.gemini.w7d, pools['3p'].w5h, pools['3p'].w7d];
        if (windows.some((w) => w.awaiting_new_cycle || (!w.idle && !w.reset_at))) {
          return DASHBOARD_POST_EXPIRY_POLL_MS;
        }
      }
      return pollMs;
    },
    [pollMs],
  );

  const dashboardQ = useDashboard(needDashboard ? gid : null, {
    refreshInterval: dashboardRefreshInterval,
  });
  const dashboardMutateRef = useRef(dashboardQ.mutate);
  dashboardMutateRef.current = dashboardQ.mutate;

  // Trigger a one-shot refresh shortly after an upcoming 5H/7D reset boundary so users
  // do not have to wait for the regular 120s poll interval after a cycle rolls over.
  useEffect(() => {
    if (typeof window === 'undefined' || !needDashboard) return;
    const pools = dashboardQ.data?.state?.pools;
    if (!pools) return;
    const now = Date.now();
    let soonestMs: number | null = null;
    for (const w of [pools.gemini.w5h, pools.gemini.w7d, pools['3p'].w5h, pools['3p'].w7d]) {
      if (w.idle || !w.reset_at) continue;
      const resetMs = Date.parse(w.reset_at);
      if (!Number.isFinite(resetMs)) continue;
      const diff = resetMs - now;
      if (diff > 0 && diff <= BOUNDARY_REFRESH_HORIZON_MS) {
        if (soonestMs === null || resetMs < soonestMs) {
          soonestMs = resetMs;
        }
      }
    }
    if (soonestMs === null) return;
    const delayMs = Math.max(1_000, soonestMs - now + BOUNDARY_REFRESH_GRACE_MS);
    const id = window.setTimeout(() => {
      if (document.visibilityState === 'visible') {
        void dashboardMutateRef.current();
      }
    }, delayMs);
    return () => window.clearTimeout(id);
  }, [needDashboard, dashboardQ.data]);

  const breakdownQ = useBreakdown(
    needBreakdown ? gid : null,
    activeBreakdownCycle,
    breakdownMode,
    breakdownPoolId,
    {
      refreshInterval: breakdownPollMs,
      ...(isHistoricalBreakdown
        ? {
            dedupingInterval: 300_000,
            revalidateOnFocus: false,
            revalidateIfStale: false,
          }
        : {}),
      shouldRetryOnError: (err) =>
        tab === 'breakdown' && !(err instanceof ApiError && err.status === 401),
      errorRetryCount: 2,
      errorRetryInterval: 2000,
    },
  );
  const adminQ = useAdminOverview(needAdmin ? gid : null, { refreshInterval: pollMs });
  const adminCalibrationQ = useAdminCalibration(needAdminCalibration ? gid : null, {
    refreshInterval: pollMs,
  });
  const personsQ = usePersons(needPersons);
  const myDevicesQ = useMyDevices(needMyDevices, gid, { refreshInterval: pollMs });
  const myProfileQ = useMyProfile(gid, needMyProfile);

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
    adminCalibrationQ.isValidating ||
    personsQ.isValidating ||
    myDevicesQ.isValidating ||
    myProfileQ.isValidating;

  const refreshActive = async () => {
    await Promise.all([
      groupsQ.mutate(),
      needDashboard ? dashboardQ.mutate() : null,
      needBreakdown ? breakdownQ.mutate() : null,
      needAdmin ? adminQ.mutate() : null,
      needAdminCalibration ? adminCalibrationQ.mutate() : null,
      needPersons ? personsQ.mutate() : null,
      needMyDevices ? myDevicesQ.mutate() : null,
      needMyProfile ? myProfileQ.mutate() : null,
    ]);
  };

  const refreshAdmin = async () => {
    clearRecentEventsCache();
    await Promise.all([
      needAdmin ? adminQ.mutate() : null,
      needAdminCalibration ? adminCalibrationQ.mutate() : null,
      needPersons ? personsQ.mutate() : null,
      groupsQ.mutate(),
      needMyProfile ? myProfileQ.mutate() : null,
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
                    (key[2] !== breakdownMode ||
                      key[3] !== (breakdownPoolId ?? 'all') ||
                      key[4] !== activeBreakdownCycle),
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

  const refreshProfile = async () => {
    clearRecentEventsCache();
    await Promise.all([
      groupsQ.mutate(),
      myProfileQ.mutate(),
      needAdmin ? adminQ.mutate() : null,
      needAdminCalibration ? adminCalibrationQ.mutate() : null,
      needPersons ? personsQ.mutate() : null,
      needDashboard ? dashboardQ.mutate() : null,
      gid
        ? globalMutate(
            (key) => Array.isArray(key) && key[0] === 'breakdown' && key[1] === gid,
            undefined,
            { revalidate: true },
          )
        : null,
    ]);
  };

  const handleLoginSuccess = async () => {
    onSetLoginErr(null);
    onSetExplicitGuest(false);
    if (sessionReady) {
      await globalMutate((key) => Array.isArray(key) && key[0] === 'groups');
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
    setVisitedBreakdownGid(null);
    setVisitedProfileScope(null);
    cyclesByPoolRef.current = { all: 0, gemini: 0, '3p': 0 };
    clearRecentEventsCache();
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
    breakdownPool,
    setBreakdownPool,
    breakdownMode,
    breakdownCycle,
    setBreakdownCycle,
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
    adminCalibrationQ,
    personsQ,
    myDevicesQ,
    myProfileQ,
    memberNameMap,
    refreshActive,
    refreshAdmin,
    refreshProfile,
    prefetchBreakdown,
    retryBreakdown,
    handleLoginSuccess,
    handleLogout,
  };
}
