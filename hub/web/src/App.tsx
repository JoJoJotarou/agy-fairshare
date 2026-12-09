import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ApiError, hubApi } from './api';
import { AdminGroupsView, CreateGroupModal } from './components/AdminGroupsView';
import { DevicesView } from './components/DevicesView';
import { GroupSettingsView } from './components/GroupSettingsView';
import { HelpGuideModal } from './components/GuideAndEnrollModals';
import { MembersSharesView } from './components/MembersSharesView';
import { ModelRatesView } from './components/ModelRatesView';
import { BreakdownView, OverviewView } from './components/OverviewAndBreakdown';
import type {
  AdminOverview,
  BreakdownResponse,
  DashboardResponse,
  DeviceRecord,
  GroupSummary,
  MeProfile,
  ModelRates,
} from './types';
import { formatRelativeTime, MEMBER_STATUS_LABELS, PLAN_TIER_LABELS } from './utils';

type TopTab = 'overview' | 'breakdown' | 'manage' | 'groups' | 'rates' | 'my-devices';
type ManageSubTab = 'members' | 'devices' | 'settings';

function extractLoginTokenFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  // Strictly read from URL fragment (#token=...) so secrets never leak via query strings/logs
  const hash = window.location.hash || '';
  const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const fromHash = hashParams.get('token');
  if (fromHash && fromHash.trim()) return fromHash.trim();
  return null;
}

function scrubTokenFromUrl() {
  if (typeof window === 'undefined') return;
  try {
    window.history.replaceState(null, '', window.location.pathname);
  } catch {
    // ignore
  }
}

function BrandMark() {
  return (
    <div class="brand-mark">
      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="2.2" stroke-opacity="0.18" />
        <path d="M10 2.5A7.5 7.5 0 0 1 17.5 10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
        <path d="M10 17.5A7.5 7.5 0 0 1 2.5 10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
        <circle cx="10" cy="10" r="2.2" fill="currentColor" />
      </svg>
      <span class="brand-text">FairShare</span>
    </div>
  );
}

export function App() {
  const [booting, setBooting] = useState(true);
  const [authed, setAuthed] = useState(false);
  const [isOperator, setIsOperator] = useState(false);
  const [me, setMe] = useState<MeProfile | null>(null);

  // Login screen
  const [loginToken, setLoginToken] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginErr, setLoginErr] = useState<string | null>(null);

  // Groups & unified Header navigation (NO sidebar!)
  const [allGroups, setAllGroups] = useState<GroupSummary[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const activeGroupIdRef = useRef<string | null>(null);
  const fetchSeqRef = useRef(0);
  const [tab, setTab] = useState<TopTab>('overview');
  const [manageSub, setManageSub] = useState<ManageSubTab>('members');
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [showHelpGuide, setShowHelpGuide] = useState(false);

  // Header popovers
  const [openMenu, setOpenMenu] = useState<'none' | 'group' | 'sync' | 'account'>('none');
  const headerRef = useRef<HTMLDivElement>(null);

  // Loaded data
  const [syncing, setSyncing] = useState(false);
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);
  const [breakdown, setBreakdown] = useState<BreakdownResponse | null>(null);
  const [adminOverview, setAdminOverview] = useState<AdminOverview | null>(null);
  const [globalRates, setGlobalRates] = useState<ModelRates | null>(null);
  const [myDevices, setMyDevices] = useState<DeviceRecord[]>([]);
  const [myDevicesLoaded, setMyDevicesLoaded] = useState(false);
  const [myDevicesEmail, setMyDevicesEmail] = useState<string | null>(null);

  // Toast
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const clearSessionState = useCallback(() => {
    fetchSeqRef.current += 1;
    activeGroupIdRef.current = null;
    setAuthed(false);
    setIsOperator(false);
    setMe(null);
    setAllGroups([]);
    setActiveGroupId(null);
    setDashboard(null);
    setBreakdown(null);
    setAdminOverview(null);
    setGlobalRates(null);
    setMyDevices([]);
    setMyDevicesLoaded(false);
    setMyDevicesEmail(null);
    setShowHelpGuide(false);
  }, []);

  const selectGroup = useCallback((nextId: string | null) => {
    if (activeGroupIdRef.current !== nextId) {
      fetchSeqRef.current += 1;
      activeGroupIdRef.current = nextId;
      setActiveGroupId(nextId);
      setDashboard(null);
      setBreakdown(null);
      setAdminOverview(null);
    }
  }, []);

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setOpenMenu('none');
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpenMenu('none');
      }
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const activeGroups = useMemo(
    () => allGroups.filter((g) => g.status !== 'archived'),
    [allGroups],
  );
  const currentGroup = useMemo(
    () => activeGroups.find((g) => g.group_id === activeGroupId) ?? null,
    [activeGroups, activeGroupId],
  );
  const canManageGroup = Boolean(isOperator || currentGroup?.role === 'admin' || me?.role === 'admin');

  const refreshGroupsAndSession = useCallback(
    async (preferredGroupId?: string | null) => {
      try {
        const res = await hubApi.listGroups(true);
        const operator = Boolean(res.is_operator);
        const list = res.groups ?? [];
        setAuthed(true);
        setIsOperator(operator);
        setMe(res.me ?? null);
        setAllGroups(list);

        const running = list.filter((g) => g.status !== 'archived');
        const prevId = activeGroupIdRef.current;
        let nextGroupId: string | null = null;
        if (preferredGroupId && running.some((g) => g.group_id === preferredGroupId)) {
          nextGroupId = preferredGroupId;
        } else if (preferredGroupId === undefined && prevId && running.some((g) => g.group_id === prevId)) {
          nextGroupId = prevId;
        } else {
          nextGroupId = running[0]?.group_id ?? null;
        }

        if (nextGroupId !== prevId) {
          activeGroupIdRef.current = nextGroupId;
          setActiveGroupId(nextGroupId);
          setDashboard(null);
          setBreakdown(null);
          setAdminOverview(null);
        }

        if (operator && running.length === 0) {
          setTab((prev) => (prev === 'rates' ? 'rates' : 'groups'));
        }
        return { operator, running, nextGroupId };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          clearSessionState();
          return null;
        }
        throw err;
      }
    },
    [clearSessionState],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const urlToken = extractLoginTokenFromUrl();
        if (urlToken) {
          scrubTokenFromUrl();
          try {
            await hubApi.loginWithToken(urlToken);
          } catch (err) {
            // Do NOT silently fall back to a stale cookie of another user when an explicit login link fails
            if (!cancelled) {
              clearSessionState();
              setLoginErr(err instanceof ApiError ? err.message : '登录链接无效或已过期');
            }
            return;
          }
        }
        const info = await refreshGroupsAndSession();
        if (!cancelled && info) {
          if (info.operator) {
            setTab(info.running.length > 0 ? 'overview' : 'groups');
          } else {
            setTab('overview');
          }
        }
      } catch (err) {
        if (!cancelled) {
          setLoginErr(err instanceof ApiError ? err.message : '无法连接服务');
        }
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshGroupsAndSession, clearSessionState]);

  const refreshActiveData = useCallback(async () => {
    if (!authed) return;
    const reqSeq = ++fetchSeqRef.current;
    const targetGroupId = activeGroupId;
    setSyncing(true);
    try {
      if (isOperator && tab === 'groups') {
        await refreshGroupsAndSession();
      } else if (isOperator && tab === 'rates') {
        const r = await hubApi.getGlobalRates();
        if (reqSeq !== fetchSeqRef.current) return;
        setGlobalRates(r.model_rates);
      } else if (targetGroupId) {
        if (canManageGroup) {
          if (tab === 'overview') {
            const [d, ov, dev] = await Promise.all([
              hubApi.getDashboard(targetGroupId),
              hubApi.getAdminOverview(targetGroupId),
              !isOperator ? hubApi.getMyDevices() : Promise.resolve(null),
            ]);
            if (reqSeq !== fetchSeqRef.current) return;
            setDashboard(d);
            setAdminOverview(ov);
            if (dev) {
              setMyDevices(dev.devices);
              setMyDevicesEmail(dev.google_email);
              setMyDevicesLoaded(true);
            }
          } else if (tab === 'breakdown') {
            const [b, ov] = await Promise.all([
              hubApi.getBreakdown(targetGroupId),
              hubApi.getAdminOverview(targetGroupId),
            ]);
            if (reqSeq !== fetchSeqRef.current) return;
            setBreakdown(b);
            setAdminOverview(ov);
          } else if (tab === 'manage') {
            const [ov, d] = await Promise.all([
              hubApi.getAdminOverview(targetGroupId),
              hubApi.getDashboard(targetGroupId),
            ]);
            if (reqSeq !== fetchSeqRef.current) return;
            setAdminOverview(ov);
            setDashboard(d);
          } else if (tab === 'my-devices' && !isOperator) {
            const dev = await hubApi.getMyDevices();
            if (reqSeq !== fetchSeqRef.current) return;
            setMyDevices(dev.devices);
            setMyDevicesEmail(dev.google_email);
            setMyDevicesLoaded(true);
          }
        } else if (tab === 'overview') {
          const [d, dev] = await Promise.all([
            hubApi.getDashboard(targetGroupId),
            hubApi.getMyDevices(),
          ]);
          if (reqSeq !== fetchSeqRef.current) return;
          setDashboard(d);
          setMyDevices(dev.devices);
          setMyDevicesEmail(dev.google_email);
          setMyDevicesLoaded(true);
        } else if (tab === 'breakdown') {
          const [b, d] = await Promise.all([
            hubApi.getBreakdown(targetGroupId),
            hubApi.getDashboard(targetGroupId),
          ]);
          if (reqSeq !== fetchSeqRef.current) return;
          setBreakdown(b);
          setDashboard(d);
        } else if (tab === 'my-devices') {
          const dev = await hubApi.getMyDevices();
          if (reqSeq !== fetchSeqRef.current) return;
          setMyDevices(dev.devices);
          setMyDevicesEmail(dev.google_email);
          setMyDevicesLoaded(true);
        }
      }
    } catch (err) {
      if (reqSeq !== fetchSeqRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        clearSessionState();
      } else {
        notify(err instanceof ApiError ? err.message : '数据同步失败');
      }
    } finally {
      if (reqSeq === fetchSeqRef.current) {
        setSyncing(false);
      }
    }
  }, [authed, isOperator, canManageGroup, tab, activeGroupId, refreshGroupsAndSession, clearSessionState, notify]);

  useEffect(() => {
    void refreshActiveData();
  }, [refreshActiveData]);

  // Pause 60s auto-polling on editing tabs ('manage', 'rates') so unsaved form drafts are never wiped mid-edit!
  useEffect(() => {
    if (!authed || tab === 'manage' || tab === 'rates') return;
    const id = window.setInterval(() => {
      void refreshActiveData();
    }, 60_000);
    return () => window.clearInterval(id);
  }, [authed, tab, refreshActiveData]);

  async function handleLoginSubmit(e: Event) {
    e.preventDefault();
    const tok = loginToken.trim();
    if (!tok) {
      setLoginErr('请输入管理员 Token');
      return;
    }
    setLoginBusy(true);
    setLoginErr(null);
    try {
      await hubApi.loginWithToken(tok);
      setLoginToken('');
      const info = await refreshGroupsAndSession();
      if (info?.operator) {
        setTab(info.running.length > 0 ? 'overview' : 'groups');
      } else {
        setTab('overview');
      }
    } catch (err) {
      setLoginErr(err instanceof ApiError ? err.message : '登录失败，请检查 Token');
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleLogout() {
    setOpenMenu('none');
    try {
      await hubApi.logout();
    } catch {
      // ignore if already expired
    }
    clearSessionState();
    notify('已退出登录');
  }

  const memberNameMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const m of adminOverview?.members ?? []) {
      map[m.user_id] = m.display_name;
    }
    for (const m of dashboard?.state?.members_online ?? []) {
      map[m.user_id] = m.display_name;
    }
    return map;
  }, [adminOverview, dashboard]);

  if (booting) {
    return (
      <main class="page">
        <div class="auth-gate">
          <BrandMark />
          <p class="section-hint">正在检查登录状态...</p>
        </div>
      </main>
    );
  }

  if (!authed) {
    return (
      <main class="page">
        <form class="auth-gate" onSubmit={handleLoginSubmit}>
          <BrandMark />
          <div>
            <h1 class="section-title" style={{ fontSize: '18px' }}>
              登录家庭配额看板
            </h1>
            <p class="section-hint" style={{ marginTop: '4px' }}>
              管理员请输入部署时设置的 <code class="mono">ADMIN_TOKENS</code>；普通成员请直接打开管理员发送的专属链接免密进入。
            </p>
          </div>
          <input
            type="password"
            class="auth-input mono"
            value={loginToken}
            onInput={(e) => setLoginToken((e.target as HTMLInputElement).value)}
            placeholder="输入 ADMIN_TOKENS..."
            autoComplete="current-password"
            autoFocus
          />
          <div class="field-hint">
            家庭成员请直接打开管理员分享的专属链接免密登录；也可手动粘贴令牌或管理员口令。
          </div>
          {loginErr && <div class="form-error">{loginErr}</div>}
          <button type="submit" class="btn-ink" disabled={loginBusy} style={{ padding: '10px 16px' }}>
            {loginBusy ? '登录中...' : '登录'}
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onClick={() => setShowHelpGuide(true)}
            style={{ alignSelf: 'center' }}
          >
            查看使用指南与 4 端配置
          </button>
        </form>
        <HelpGuideModal
          open={showHelpGuide}
          onClose={() => setShowHelpGuide(false)}
          notify={notify}
        />

        {toast && <div class="toast">{toast}</div>}
      </main>
    );
  }

  const hasActiveGroup = Boolean(currentGroup);
  const onlineList = dashboard?.state?.members_online ?? [];
  const activeOnline = onlineList.filter((m) => m.status === 'active');
  const syncedCount = activeOnline.filter(
    (m) => m.logs_flushed_until && Date.now() - new Date(m.logs_flushed_until).getTime() <= 30 * 60_000,
  ).length;
  const allSynced = activeOnline.length === 0 || syncedCount === activeOnline.length;
  const activeMyDeviceCount = myDevices.filter((d) => d.status === 'active').length;
  const inGlobalView = isOperator && (tab === 'groups' || tab === 'rates');

  return (
    <>
      {/* ── Unified Mobbin Header (Group 3-Tab View vs Global View with Back Button) ── */}
      <div class="header-wrap" ref={headerRef}>
        <header class="header">
          <div class="header-left">
            {inGlobalView ? (
              <>
                {hasActiveGroup ? (
                  <button
                    type="button"
                    class="group-trigger"
                    onClick={() => setTab('overview')}
                  >
                    <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                      <path d="M8.75 3.5L5.25 7L8.75 10.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                    <span>返回 {currentGroup!.group_name}</span>
                  </button>
                ) : (
                  <BrandMark />
                )}

                <span class="header-divider" aria-hidden="true" />

                <nav class="nav" aria-label="全局管理导航">
                  <button
                    type="button"
                    class={`nav-item ${tab === 'groups' ? 'active' : ''}`}
                    onClick={() => setTab('groups')}
                  >
                    家庭组管理
                  </button>
                  <button
                    type="button"
                    class={`nav-item ${tab === 'rates' ? 'active' : ''}`}
                    onClick={() => setTab('rates')}
                  >
                    全局模型倍率
                  </button>
                </nav>
              </>
            ) : (
              <>
                <BrandMark />

                {/* Group Switcher (Admin, only when >=1 active group) or Static Group Pill (Member) */}
                {isOperator ? (
                  hasActiveGroup ? (
                    <>
                      <span class="header-slash">/</span>
                      <div class="group-switcher">
                        <button
                          type="button"
                          class="group-trigger"
                          onClick={() => setOpenMenu((m) => (m === 'group' ? 'none' : 'group'))}
                          aria-expanded={openMenu === 'group'}
                        >
                          <span>{currentGroup!.group_name}</span>
                          <span class="tier-tag">
                            {PLAN_TIER_LABELS[currentGroup!.plan_tier] || currentGroup!.plan_tier}
                          </span>
                          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                            <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                          </svg>
                        </button>

                        {openMenu === 'group' && (
                          <div class="popover-menu">
                            <div class="popover-heading">切换家庭组</div>
                            {activeGroups.map((g) => (
                              <button
                                key={g.group_id}
                                type="button"
                                class={`popover-item ${g.group_id === activeGroupId ? 'active' : ''}`}
                                onClick={() => {
                                  selectGroup(g.group_id);
                                  setOpenMenu('none');
                                }}
                              >
                                <span class="popover-item-title">{g.group_name}</span>
                                <span class="popover-item-sub">
                                  {PLAN_TIER_LABELS[g.plan_tier]} · {g.member_count}人
                                </span>
                              </button>
                            ))}
                            <div class="popover-divider" />
                            <button
                              type="button"
                              class="popover-item"
                              onClick={() => {
                                setOpenMenu('none');
                                setShowCreateGroup(true);
                              }}
                            >
                              <span class="popover-item-title" style={{ fontSize: '12.5px' }}>
                                + 新建家庭组
                              </span>
                            </button>
                            <button
                              type="button"
                              class="popover-item"
                              onClick={() => {
                                setOpenMenu('none');
                                setTab('groups');
                              }}
                            >
                              <span class="popover-item-sub">管理所有家庭组</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </>
                  ) : null
                ) : (
                  currentGroup && (
                    <>
                      <span class="header-slash">/</span>
                      <span class="group-trigger" style={{ cursor: 'default' }}>
                        <span>{currentGroup.group_name}</span>
                        <span class="tier-tag">
                          {PLAN_TIER_LABELS[currentGroup.plan_tier] || currentGroup.plan_tier}
                        </span>
                      </span>
                    </>
                  )
                )}

                <span class="header-divider" aria-hidden="true" />

                {/* Role-Specific Group Navigation */}
                <nav class="nav" aria-label="主导航">
                  {canManageGroup ? (
                    <>
                      <button
                        type="button"
                        class={`nav-item ${tab === 'overview' ? 'active' : ''}`}
                        disabled={!hasActiveGroup}
                        onClick={() => setTab('overview')}
                      >
                        总览
                      </button>
                      <button
                        type="button"
                        class={`nav-item ${tab === 'breakdown' ? 'active' : ''}`}
                        disabled={!hasActiveGroup}
                        onClick={() => setTab('breakdown')}
                      >
                        消费明细
                      </button>
                      <button
                        type="button"
                        class={`nav-item ${tab === 'manage' ? 'active' : ''}`}
                        disabled={!hasActiveGroup}
                        onClick={() => setTab('manage')}
                      >
                        组设置
                      </button>
                      {!isOperator && (
                        <button
                          type="button"
                          class={`nav-item ${tab === 'my-devices' ? 'active' : ''}`}
                          disabled={!hasActiveGroup}
                          onClick={() => setTab('my-devices')}
                        >
                          我的设备
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        class={`nav-item ${tab === 'overview' ? 'active' : ''}`}
                        onClick={() => setTab('overview')}
                      >
                        总览
                      </button>
                      <button
                        type="button"
                        class={`nav-item ${tab === 'breakdown' ? 'active' : ''}`}
                        onClick={() => setTab('breakdown')}
                      >
                        消费明细
                      </button>
                      <button
                        type="button"
                        class={`nav-item ${tab === 'my-devices' ? 'active' : ''}`}
                        onClick={() => setTab('my-devices')}
                      >
                        我的设备
                      </button>
                    </>
                  )}
                </nav>
              </>
            )}
          </div>

          <div class="header-right">
            {/* Sync Status Pill (shown in group view) */}
            {!inGlobalView && (
            <div class="group-switcher">
              <button
                type="button"
                class="sync-pill"
                onClick={() => setOpenMenu((m) => (m === 'sync' ? 'none' : 'sync'))}
                title="查看同步状态"
              >
                <span class={`status-dot ${syncing ? 'dot-warn' : allSynced ? 'dot-ok live' : 'dot-warn'}`} />
                <span class="sync-text tnum">
                  {syncing
                    ? '同步中'
                    : activeOnline.length > 0
                      ? `${syncedCount}/${activeOnline.length} 已同步`
                      : '已就绪'}
                </span>
              </button>

              {openMenu === 'sync' && (
                <div class="popover-menu right">
                  <div class="popover-heading">成员设备同步状态</div>
                  {onlineList.length === 0 ? (
                    <div class="popover-item" style={{ cursor: 'default' }}>
                      <span class="popover-item-sub">暂无同步记录</span>
                    </div>
                  ) : (
                    onlineList.map((m) => {
                      const fresh =
                        m.status === 'active' &&
                        m.logs_flushed_until &&
                        Date.now() - new Date(m.logs_flushed_until).getTime() <= 30 * 60_000;
                      return (
                        <div class="popover-item" style={{ cursor: 'default' }} key={m.user_id}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                            <span
                              class={`status-dot ${
                                m.status !== 'active' ? 'dot-muted' : fresh ? 'dot-ok' : 'dot-warn'
                              }`}
                            />
                            <span class="popover-item-title">{m.display_name}</span>
                          </span>
                          <span class="popover-item-sub">
                            {m.status !== 'active'
                              ? MEMBER_STATUS_LABELS[m.status]
                              : formatRelativeTime(m.logs_flushed_until || m.last_seen_at)}
                          </span>
                        </div>
                      );
                    })
                  )}
                  <div class="popover-divider" />
                  <button
                    type="button"
                    class="popover-item"
                    onClick={() => {
                      setOpenMenu('none');
                      void refreshActiveData();
                    }}
                  >
                    <span class="popover-item-title" style={{ fontSize: '12.5px' }}>
                      立即刷新数据
                    </span>
                  </button>
                </div>
              )}
            </div>
            )}

            {/* Dedicated Account Menu (Logout lives HERE, never in Group Switcher) */}
            <div class="account-wrap">
              <button
                type="button"
                class="account-trigger"
                onClick={() => setOpenMenu((m) => (m === 'account' ? 'none' : 'account'))}
              >
                <span>{isOperator ? '管理员' : me?.display_name || '成员'}</span>
                <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>

              {openMenu === 'account' && (
                <div class="popover-menu right">
                  <div class="popover-header">
                    <div class="popover-name">{isOperator ? '管理员' : me?.display_name || '成员'}</div>
                    <div class={`popover-sub${!isOperator ? ' mono' : ''}`}>
                      {isOperator ? 'Hub 全局管理权限' : me?.google_email || myDevicesEmail || '家庭成员'}
                    </div>
                  </div>
                  {isOperator && (
                    <>
                      <div class="popover-divider" />
                      <div class="popover-heading">全局管理</div>
                      <button
                        type="button"
                        class={`popover-item ${tab === 'groups' ? 'active' : ''}`}
                        onClick={() => {
                          setOpenMenu('none');
                          setTab('groups');
                        }}
                      >
                        <span class="popover-item-title">家庭组管理</span>
                        <span class="popover-item-sub">{allGroups.length} 个组</span>
                      </button>
                      <button
                        type="button"
                        class={`popover-item ${tab === 'rates' ? 'active' : ''}`}
                        onClick={() => {
                          setOpenMenu('none');
                          setTab('rates');
                        }}
                      >
                        <span class="popover-item-title">全局模型倍率</span>
                      </button>
                    </>
                  )}
                  <div class="popover-divider" />
                  <button
                    type="button"
                    class="popover-item"
                    onClick={() => {
                      setOpenMenu('none');
                      setShowHelpGuide(true);
                    }}
                  >
                    <span class="popover-item-title" style={{ fontSize: '13px', fontWeight: 550 }}>
                      使用指南与命令速查
                    </span>
                  </button>
                  <div class="popover-divider" />
                  <button type="button" class="popover-item popover-danger" onClick={handleLogout}>
                    退出登录
                  </button>
                  {!isOperator && <div class="popover-hint">退出后重新打开专属链接即可进入</div>}
                </div>
              )}
            </div>
          </div>
        </header>
      </div>

      {/* ── Main Content Canvas (Centered 1040px Mobbin Pure White) ────────── */}
      <main class="page">
        {/* TAB: OVERVIEW */}
        {tab === 'overview' && currentGroup && (
          <OverviewView
            key={currentGroup.group_id}
            dashboard={dashboard}
            modelRates={adminOverview?.model_rates ?? breakdown?.model_rates ?? globalRates}
            isOperator={isOperator}
            canManageGroup={canManageGroup}
            activeDeviceCount={
              adminOverview ? adminOverview.devices.filter((d) => d.status === 'active').length : undefined
            }
            myActiveDeviceCount={!isOperator && myDevicesLoaded ? activeMyDeviceCount : null}
            myGoogleEmail={me?.google_email || myDevicesEmail}
            onNavigateManageMembers={() => {
              setTab('manage');
              setManageSub('members');
            }}
            onNavigateManageDevices={() => {
              setTab('manage');
              setManageSub('devices');
            }}
            onNavigateMyDevices={() => setTab('my-devices')}
            onOpenHelp={() => setShowHelpGuide(true)}
          />
        )}

        {/* TAB: BREAKDOWN */}
        {tab === 'breakdown' && currentGroup && (
          <BreakdownView key={currentGroup.group_id} breakdown={breakdown} memberNames={memberNameMap} />
        )}

        {/* TAB: MEMBER MY DEVICES */}
        {tab === 'my-devices' && !isOperator && currentGroup && (
          <DevicesView
            key={`me-${currentGroup.group_id}`}
            mode="member"
            groupId={currentGroup.group_id}
            devices={myDevices}
            myGoogleEmail={me?.google_email || myDevicesEmail}
            onRefresh={async () => {
              const dev = await hubApi.getMyDevices();
              setMyDevices(dev.devices);
              setMyDevicesEmail(dev.google_email);
              setMyDevicesLoaded(true);
            }}
            notify={notify}
          />
        )}

        {/* GLOBAL: ADMIN FAMILY GROUPS LIST */}
        {tab === 'groups' && isOperator && (
          <AdminGroupsView
            groups={allGroups}
            activeGroupId={activeGroupId}
            onEnterGroup={(gid) => {
              selectGroup(gid);
              setTab('overview');
            }}
            onOpenCreate={() => setShowCreateGroup(true)}
            onRefresh={async () => {
              await refreshGroupsAndSession();
            }}
            notify={notify}
          />
        )}

        {/* GLOBAL: MODEL RATES */}
        {tab === 'rates' && isOperator && (
          <ModelRatesView
            rates={globalRates}
            onRefresh={async () => {
              const r = await hubApi.getGlobalRates();
              setGlobalRates(r.model_rates);
            }}
            notify={notify}
          />
        )}

        {/* TAB: GROUP SETTINGS (Strictly Current Group: Members & Shares / Devices / Group Config) */}
        {tab === 'manage' && canManageGroup && currentGroup && (
          <div class="view-stage">
            <div class="manage-subbar">
              <div class="segmented" role="tablist" aria-label="组设置子项">
                <button
                  type="button"
                  class={`seg-btn ${manageSub === 'members' ? 'active' : ''}`}
                  onClick={() => setManageSub('members')}
                >
                  成员与份额
                </button>
                <button
                  type="button"
                  class={`seg-btn ${manageSub === 'devices' ? 'active' : ''}`}
                  onClick={() => setManageSub('devices')}
                >
                  设备管理
                </button>
                <button
                  type="button"
                  class={`seg-btn ${manageSub === 'settings' ? 'active' : ''}`}
                  onClick={() => setManageSub('settings')}
                >
                  基本信息与上限
                </button>
              </div>
            </div>

            {manageSub === 'members' && adminOverview && (
              <MembersSharesView
                key={`members-${currentGroup.group_id}`}
                groupId={currentGroup.group_id}
                members={adminOverview.members}
                groupConfig={adminOverview.group_config}
                onRefresh={async () => {
                  const [ov] = await Promise.all([
                    hubApi.getAdminOverview(currentGroup.group_id),
                    refreshGroupsAndSession(currentGroup.group_id),
                  ]);
                  setAdminOverview(ov);
                }}
                notify={notify}
              />
            )}

            {manageSub === 'devices' && adminOverview && (
              <DevicesView
                key={`devices-${currentGroup.group_id}`}
                mode="admin"
                groupId={currentGroup.group_id}
                devices={adminOverview.devices}
                members={adminOverview.members}
                onRefresh={async () => {
                  const [ov] = await Promise.all([
                    hubApi.getAdminOverview(currentGroup.group_id),
                    refreshGroupsAndSession(currentGroup.group_id),
                  ]);
                  setAdminOverview(ov);
                }}
                notify={notify}
              />
            )}

            {manageSub === 'settings' && adminOverview && (
              <GroupSettingsView
                key={`settings-${currentGroup.group_id}`}
                groupId={currentGroup.group_id}
                groupConfig={adminOverview.group_config}
                windows={adminOverview.windows}
                isOperator={isOperator}
                onRefresh={async () => {
                  const [ov] = await Promise.all([
                    hubApi.getAdminOverview(currentGroup.group_id),
                    refreshGroupsAndSession(currentGroup.group_id),
                  ]);
                  setAdminOverview(ov);
                }}
                onGroupDeleted={async () => {
                  setAdminOverview(null);
                  setDashboard(null);
                  setBreakdown(null);
                  const info = await refreshGroupsAndSession(null);
                  setTab(info && info.running.length > 0 ? 'overview' : 'groups');
                }}
                notify={notify}
              />
            )}
          </div>
        )}
      </main>

      {showCreateGroup && (
        <CreateGroupModal
          onClose={() => setShowCreateGroup(false)}
          onCreated={async (created) => {
            setShowCreateGroup(false);
            await refreshGroupsAndSession(created.group_id);
            selectGroup(created.group_id);
            setTab('manage');
            setManageSub('members');
          }}
          notify={notify}
        />
      )}

      <HelpGuideModal
        open={showHelpGuide}
        onClose={() => setShowHelpGuide(false)}
        notify={notify}
      />

      {toast && <div class="toast">{toast}</div>}
    </>
  );
}
