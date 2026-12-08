import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ApiError, hubApi } from './api';
import { AdminGroupsView, CreateGroupModal } from './components/AdminGroupsView';
import { DevicesView } from './components/DevicesView';
import { GroupSettingsView } from './components/GroupSettingsView';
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

type AdminTab = 'overview' | 'breakdown' | 'members' | 'devices' | 'settings' | 'groups' | 'rates';
type MemberTab = 'overview' | 'breakdown' | 'my-devices';

const ADMIN_TAB_TITLES: Record<AdminTab, string> = {
  overview: '总览',
  breakdown: '消费明细',
  members: '成员与份额',
  devices: '设备管理',
  settings: '组设置',
  groups: '家庭组列表',
  rates: '模型倍率',
};

function extractLoginTokenFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash || '';
  const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const fromHash = hashParams.get('token');
  if (fromHash && fromHash.trim()) return fromHash.trim();

  const searchParams = new URLSearchParams(window.location.search || '');
  const fromQuery = searchParams.get('token');
  if (fromQuery && fromQuery.trim()) return fromQuery.trim();
  return null;
}

function scrubTokenFromUrl() {
  if (typeof window === 'undefined') return;
  try {
    const clean = `${window.location.pathname}`;
    window.history.replaceState(null, '', clean);
  } catch {
    // ignore
  }
}

export function App() {
  const [booting, setBooting] = useState(true);
  const [authed, setAuthed] = useState(false);
  const [isOperator, setIsOperator] = useState(false);
  const [me, setMe] = useState<MeProfile | null>(null);

  // Login screen state
  const [loginToken, setLoginToken] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginErr, setLoginErr] = useState<string | null>(null);

  // Groups & navigation state
  const [allGroups, setAllGroups] = useState<GroupSummary[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [adminTab, setAdminTab] = useState<AdminTab>('groups');
  const [memberTab, setMemberTab] = useState<MemberTab>('overview');
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Dropdown menus
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const groupMenuRef = useRef<HTMLDivElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);

  // Loaded data
  const [syncing, setSyncing] = useState(false);
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);
  const [breakdown, setBreakdown] = useState<BreakdownResponse | null>(null);
  const [adminOverview, setAdminOverview] = useState<AdminOverview | null>(null);
  const [globalRates, setGlobalRates] = useState<ModelRates | null>(null);
  const [myDevices, setMyDevices] = useState<DeviceRecord[]>([]);
  const [myDevicesEmail, setMyDevicesEmail] = useState<string | null>(null);

  // Toast
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  // Close popovers on outside click
  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      const target = e.target as Node;
      if (groupMenuRef.current && !groupMenuRef.current.contains(target)) {
        setGroupMenuOpen(false);
      }
      if (accountMenuRef.current && !accountMenuRef.current.contains(target)) {
        setAccountMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const activeGroups = useMemo(
    () => allGroups.filter((g) => g.status !== 'archived'),
    [allGroups],
  );
  const currentGroup = useMemo(
    () => activeGroups.find((g) => g.group_id === activeGroupId) ?? null,
    [activeGroups, activeGroupId],
  );

  const refreshGroupsAndSession = useCallback(async (preferredGroupId?: string | null) => {
    try {
      const res = await hubApi.listGroups(true);
      const operator = Boolean(res.is_operator);
      const list = res.groups ?? [];
      setAuthed(true);
      setIsOperator(operator);
      setMe(res.me ?? null);
      setAllGroups(list);

      const running = list.filter((g) => g.status !== 'archived');
      let nextGroupId: string | null = null;
      if (preferredGroupId && running.some((g) => g.group_id === preferredGroupId)) {
        nextGroupId = preferredGroupId;
      } else {
        setActiveGroupId((prev) => {
          if (prev && running.some((g) => g.group_id === prev)) {
            nextGroupId = prev;
            return prev;
          }
          nextGroupId = running[0]?.group_id ?? null;
          return nextGroupId;
        });
      }
      if (preferredGroupId !== undefined) {
        setActiveGroupId(nextGroupId);
      }

      if (operator) {
        if (running.length === 0) {
          setAdminTab((prev) => (prev === 'rates' ? 'rates' : 'groups'));
        }
      }
      return { operator, running, nextGroupId };
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthed(false);
        setIsOperator(false);
        setMe(null);
        setAllGroups([]);
        setActiveGroupId(null);
        return null;
      }
      throw err;
    }
  }, []);

  // Bootstrap: exchange URL #token= if present, then check session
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
            if (!cancelled) {
              setLoginErr(err instanceof ApiError ? err.message : '登录链接无效或已过期');
            }
          }
        }
        const info = await refreshGroupsAndSession();
        if (!cancelled && info && info.operator) {
          setAdminTab(info.running.length > 0 ? 'overview' : 'groups');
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
  }, [refreshGroupsAndSession]);

  // Load view-specific data whenever group / tab / auth changes
  const refreshActiveData = useCallback(async () => {
    if (!authed) return;
    setSyncing(true);
    try {
      if (isOperator) {
        if (adminTab === 'rates') {
          const r = await hubApi.getGlobalRates();
          setGlobalRates(r.model_rates);
        } else if (adminTab === 'groups') {
          await refreshGroupsAndSession();
        } else if (activeGroupId) {
          if (adminTab === 'overview') {
            const [d, ov] = await Promise.all([
              hubApi.getDashboard(activeGroupId),
              hubApi.getAdminOverview(activeGroupId),
            ]);
            setDashboard(d);
            setAdminOverview(ov);
          } else if (adminTab === 'breakdown') {
            const [b, ov] = await Promise.all([
              hubApi.getBreakdown(activeGroupId),
              hubApi.getAdminOverview(activeGroupId),
            ]);
            setBreakdown(b);
            setAdminOverview(ov);
          } else {
            const ov = await hubApi.getAdminOverview(activeGroupId);
            setAdminOverview(ov);
          }
        }
      } else if (activeGroupId) {
        if (memberTab === 'overview') {
          const [d, dev] = await Promise.all([
            hubApi.getDashboard(activeGroupId),
            hubApi.getMyDevices(),
          ]);
          setDashboard(d);
          setMyDevices(dev.devices);
          setMyDevicesEmail(dev.google_email);
        } else if (memberTab === 'breakdown') {
          const [b, d] = await Promise.all([
            hubApi.getBreakdown(activeGroupId),
            hubApi.getDashboard(activeGroupId),
          ]);
          setBreakdown(b);
          setDashboard(d);
        } else if (memberTab === 'my-devices') {
          const dev = await hubApi.getMyDevices();
          setMyDevices(dev.devices);
          setMyDevicesEmail(dev.google_email);
        }
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthed(false);
      } else {
        notify(err instanceof ApiError ? err.message : '数据同步失败');
      }
    } finally {
      setSyncing(false);
    }
  }, [authed, isOperator, adminTab, memberTab, activeGroupId, refreshGroupsAndSession, notify]);

  useEffect(() => {
    void refreshActiveData();
  }, [refreshActiveData]);

  // Background 60s refresh
  useEffect(() => {
    if (!authed) return;
    const id = window.setInterval(() => {
      void refreshActiveData();
    }, 60_000);
    return () => window.clearInterval(id);
  }, [authed, refreshActiveData]);

  async function handleLoginSubmit(e: Event) {
    e.preventDefault();
    const tok = loginToken.trim();
    if (!tok) {
      setLoginErr('请输入管理员 Token 或成员登录 Token');
      return;
    }
    setLoginBusy(true);
    setLoginErr(null);
    try {
      await hubApi.loginWithToken(tok);
      setLoginToken('');
      const info = await refreshGroupsAndSession();
      if (info?.operator) {
        setAdminTab(info.running.length > 0 ? 'overview' : 'groups');
      } else {
        setMemberTab('overview');
      }
    } catch (err) {
      setLoginErr(err instanceof ApiError ? err.message : '登录失败，请检查 Token');
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleLogout() {
    setAccountMenuOpen(false);
    try {
      await hubApi.logout();
    } catch {
      // clear UI even if session already expired
    }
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
      <div class="auth-page">
        <div class="auth-card">
          <div class="brand-lockup">
            <span class="brand-dot" />
            <span>FairShare</span>
          </div>
          <p class="auth-sub">正在检查会话状态...</p>
        </div>
      </div>
    );
  }

  if (!authed) {
    return (
      <div class="auth-page">
        <div class="auth-card">
          <div class="brand-lockup">
            <span class="brand-dot" />
            <span>FairShare</span>
          </div>
          <h1 class="auth-title">登录配额管理看板</h1>
          <p class="auth-sub">
            管理员请输入部署时设置的 <code class="mono">ADMIN_TOKENS</code>；普通家庭成员请直接打开管理员发送的专属链接免密进入。
          </p>
          <form onSubmit={handleLoginSubmit} class="auth-form">
            <div class="field">
              <label>管理员 Token</label>
              <input
                type="password"
                value={loginToken}
                onInput={(e) => setLoginToken((e.target as HTMLInputElement).value)}
                placeholder="输入 ADMIN_TOKENS..."
                autoComplete="current-password"
                autoFocus
              />
            </div>
            {loginErr && <div class="form-error">{loginErr}</div>}
            <button type="submit" class="btn btn-primary btn-block" disabled={loginBusy}>
              {loginBusy ? '登录中...' : '登录'}
            </button>
          </form>
        </div>
        {toast && <div class="toast">{toast}</div>}
      </div>
    );
  }

  // =========================================================================
  // ADMIN SHELL: Fixed Slim Left Sidebar (Current Group vs Global) + Pure Topbar
  // =========================================================================
  if (isOperator) {
    const hasActiveGroup = Boolean(currentGroup);
    const groupNavItems: Array<{ id: AdminTab; label: string }> = [
      { id: 'overview', label: '总览' },
      { id: 'breakdown', label: '消费明细' },
      { id: 'members', label: '成员与份额' },
      { id: 'devices', label: '设备管理' },
      { id: 'settings', label: '组设置' },
    ];
    const globalNavItems: Array<{ id: AdminTab; label: string }> = [
      { id: 'groups', label: '家庭组列表' },
      { id: 'rates', label: '模型倍率' },
    ];

    const topbarTitle =
      adminTab === 'groups' || adminTab === 'rates'
        ? ADMIN_TAB_TITLES[adminTab]
        : currentGroup
          ? `${currentGroup.group_name} / ${ADMIN_TAB_TITLES[adminTab]}`
          : ADMIN_TAB_TITLES[adminTab];

    return (
      <div class="admin-shell">
        {mobileMenuOpen && (
          <div class="sidebar-scrim" onClick={() => setMobileMenuOpen(false)} />
        )}

        <aside class={`sidebar${mobileMenuOpen ? ' is-open' : ''}`}>
          <div class="sidebar-brand">
            <span class="brand-dot" />
            <span>FairShare</span>
          </div>

          {/* Group Switcher */}
          <div class="sidebar-switcher" ref={groupMenuRef}>
            {hasActiveGroup ? (
              <>
                <button
                  type="button"
                  class="switcher-btn"
                  onClick={() => setGroupMenuOpen((v) => !v)}
                  aria-expanded={groupMenuOpen}
                >
                  <span class="switcher-name">{currentGroup!.group_name}</span>
                  <span class="caret">▾</span>
                </button>
                {groupMenuOpen && (
                  <div class="popover-menu switcher-pop">
                    <div class="popover-section-label">切换家庭组</div>
                    {activeGroups.map((g) => (
                      <button
                        key={g.group_id}
                        type="button"
                        class={`popover-item${g.group_id === activeGroupId ? ' is-selected' : ''}`}
                        onClick={() => {
                          setActiveGroupId(g.group_id);
                          setGroupMenuOpen(false);
                          setMobileMenuOpen(false);
                          if (adminTab === 'groups' || adminTab === 'rates') {
                            setAdminTab('overview');
                          }
                        }}
                      >
                        <span>{g.group_name}</span>
                        {g.group_id === activeGroupId && <span class="check-mark">当前</span>}
                      </button>
                    ))}
                    <div class="popover-divider" />
                    <button
                      type="button"
                      class="popover-item popover-action"
                      onClick={() => {
                        setGroupMenuOpen(false);
                        setMobileMenuOpen(false);
                        setShowCreateGroup(true);
                      }}
                    >
                      + 新建家庭组
                    </button>
                  </div>
                )}
              </>
            ) : (
              <button
                type="button"
                class="btn btn-primary btn-block btn-sm"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setShowCreateGroup(true);
                }}
              >
                + 新建家庭组
              </button>
            )}
          </div>

          <nav class="sidebar-nav">
            <div class="nav-section-label">当前家庭组</div>
            {groupNavItems.map((item) => (
              <button
                key={item.id}
                type="button"
                class={`side-nav-item${adminTab === item.id ? ' is-active' : ''}`}
                disabled={!hasActiveGroup}
                onClick={() => {
                  setAdminTab(item.id);
                  setMobileMenuOpen(false);
                }}
              >
                {item.label}
              </button>
            ))}

            <div class="sidebar-divider" />

            <div class="nav-section-label">全局管理</div>
            {globalNavItems.map((item) => (
              <button
                key={item.id}
                type="button"
                class={`side-nav-item${adminTab === item.id ? ' is-active' : ''}`}
                onClick={() => {
                  setAdminTab(item.id);
                  setMobileMenuOpen(false);
                }}
              >
                {item.label}
              </button>
            ))}
          </nav>
        </aside>

        <div class="admin-main-col">
          <header class="topbar">
            <div class="topbar-left">
              <button
                type="button"
                class="icon-btn mobile-menu-btn"
                onClick={() => setMobileMenuOpen((v) => !v)}
                aria-label="打开菜单"
              >
                ≡
              </button>
              <span class="topbar-title">{topbarTitle}</span>
            </div>

            <div class="topbar-right">
              <button
                type="button"
                class="sync-pill"
                onClick={() => void refreshActiveData()}
                title="点击刷新数据"
              >
                <span class={`sync-dot${syncing ? ' is-syncing' : ''}`} />
                <span>{syncing ? '同步中' : '正常'}</span>
              </button>

              <div class="account-wrap" ref={accountMenuRef}>
                <button
                  type="button"
                  class="account-btn"
                  onClick={() => setAccountMenuOpen((v) => !v)}
                >
                  <span>管理员</span>
                  <span class="caret">▾</span>
                </button>
                {accountMenuOpen && (
                  <div class="popover-menu account-pop">
                    <div class="popover-header">
                      <div class="popover-name">管理员</div>
                      <div class="popover-sub">Hub 全局管理权限</div>
                    </div>
                    <div class="popover-divider" />
                    <button
                      type="button"
                      class="popover-item popover-danger"
                      onClick={handleLogout}
                    >
                      退出登录
                    </button>
                  </div>
                )}
              </div>
            </div>
          </header>

          <main class="content-area">
            {adminTab === 'groups' && (
              <AdminGroupsView
                groups={allGroups}
                activeGroupId={activeGroupId}
                onEnterGroup={(gid) => {
                  setActiveGroupId(gid);
                  setAdminTab('overview');
                }}
                onOpenCreate={() => setShowCreateGroup(true)}
                onRefresh={async () => {
                  await refreshGroupsAndSession();
                }}
                notify={notify}
              />
            )}

            {adminTab === 'rates' && (
              <ModelRatesView
                rates={globalRates}
                onRefresh={async () => {
                  const r = await hubApi.getGlobalRates();
                  setGlobalRates(r.model_rates);
                }}
                notify={notify}
              />
            )}

            {adminTab === 'overview' && currentGroup && (
              <OverviewView
                dashboard={dashboard}
                isOperator={true}
                onGoConnectDevice={() => setAdminTab('devices')}
                onGoMembers={() => setAdminTab('members')}
              />
            )}

            {adminTab === 'breakdown' && currentGroup && (
              <BreakdownView breakdown={breakdown} memberNames={memberNameMap} />
            )}

            {adminTab === 'members' && currentGroup && adminOverview && (
              <MembersSharesView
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

            {adminTab === 'devices' && currentGroup && adminOverview && (
              <DevicesView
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

            {adminTab === 'settings' && currentGroup && adminOverview && (
              <GroupSettingsView
                groupId={currentGroup.group_id}
                groupConfig={adminOverview.group_config}
                windows={adminOverview.windows}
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
                  const info = await refreshGroupsAndSession(null);
                  setAdminTab(info && info.running.length > 0 ? 'overview' : 'groups');
                }}
                notify={notify}
              />
            )}
          </main>
        </div>

        {showCreateGroup && (
          <CreateGroupModal
            onClose={() => setShowCreateGroup(false)}
            onCreated={async (created) => {
              setShowCreateGroup(false);
              await refreshGroupsAndSession(created.group_id);
              setActiveGroupId(created.group_id);
              setAdminTab('members');
            }}
            notify={notify}
          />
        )}

        {toast && <div class="toast">{toast}</div>}
      </div>
    );
  }

  // =========================================================================
  // MEMBER SHELL: Lightweight Minimal Topbar (3 Tabs: 总览 | 消费明细 | 我的设备)
  // =========================================================================
  const memberNavItems: Array<{ id: MemberTab; label: string }> = [
    { id: 'overview', label: '总览' },
    { id: 'breakdown', label: '消费明细' },
    { id: 'my-devices', label: '我的设备' },
  ];
  const activeMyDeviceCount = myDevices.filter((d) => d.status === 'active').length;

  return (
    <div class="member-shell">
      <header class="member-header-wrap">
        <div class="member-header">
          <div class="member-header-left">
            <div class="brand-lockup">
              <span class="brand-dot" />
              <span>FairShare</span>
            </div>
            {currentGroup && (
              <>
                <span class="crumb-sep">/</span>
                <span class="crumb-group">{currentGroup.group_name}</span>
              </>
            )}
            <nav class="member-nav">
              {memberNavItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  class={`top-nav-item${memberTab === item.id ? ' is-active' : ''}`}
                  onClick={() => setMemberTab(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </nav>
          </div>

          <div class="topbar-right">
            <button
              type="button"
              class="sync-pill"
              onClick={() => void refreshActiveData()}
              title="点击刷新数据"
            >
              <span class={`sync-dot${syncing ? ' is-syncing' : ''}`} />
              <span>{syncing ? '同步中' : '正常'}</span>
            </button>

            <div class="account-wrap" ref={accountMenuRef}>
              <button
                type="button"
                class="account-btn"
                onClick={() => setAccountMenuOpen((v) => !v)}
              >
                <span>{me?.display_name || '成员'}</span>
                <span class="caret">▾</span>
              </button>
              {accountMenuOpen && (
                <div class="popover-menu account-pop">
                  <div class="popover-header">
                    <div class="popover-name">{me?.display_name || '成员'}</div>
                    <div class="popover-sub mono">
                      {me?.google_email || myDevicesEmail || '家庭成员'}
                    </div>
                  </div>
                  <div class="popover-divider" />
                  <button
                    type="button"
                    class="popover-item popover-danger"
                    onClick={handleLogout}
                  >
                    退出登录
                  </button>
                  <div class="popover-hint">退出后重新打开专属链接即可进入</div>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <main class="member-content">
        {memberTab === 'overview' && currentGroup && (
          <OverviewView
            dashboard={dashboard}
            isOperator={false}
            myDeviceCount={activeMyDeviceCount}
            myGoogleEmail={me?.google_email || myDevicesEmail}
            onGoConnectDevice={() => setMemberTab('my-devices')}
            onGoMembers={() => setMemberTab('overview')}
          />
        )}

        {memberTab === 'breakdown' && currentGroup && (
          <BreakdownView breakdown={breakdown} memberNames={memberNameMap} />
        )}

        {memberTab === 'my-devices' && currentGroup && (
          <DevicesView
            mode="member"
            groupId={currentGroup.group_id}
            devices={myDevices}
            myGoogleEmail={me?.google_email || myDevicesEmail}
            onRefresh={async () => {
              const dev = await hubApi.getMyDevices();
              setMyDevices(dev.devices);
              setMyDevicesEmail(dev.google_email);
            }}
            notify={notify}
          />
        )}
      </main>

      {toast && <div class="toast">{toast}</div>}
    </div>
  );
}
