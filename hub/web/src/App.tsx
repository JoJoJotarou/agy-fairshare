import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ApiError, hubApi } from './api';
import { DEMO_GROUPS, DEMO_SCENARIO_LABELS, buildDemoBundle, type DemoScenarioId } from './mockData';
import type {
  AdminOverview,
  AlertStatus,
  BreakdownResponse,
  ClientApp,
  DashboardResponse,
  GroupSummary,
  MemberRole,
  MemberStatus,
  PoolId,
  RemainingReason,
  TokenStats,
  WindowType,
} from './types';

type TabId = 'overview' | 'breakdown' | 'settings';
type SettingsSection = 'members' | 'devices' | 'rates' | 'windows';
type ShareDimension = 'model' | 'client' | 'member';

const PLAN_LABELS: Record<string, string> = {
  ultra_20x: 'Ultra 20×',
  pro_1x: 'Pro 1×',
  custom: '自定义',
};

const CLIENT_LABELS: Record<ClientApp, string> = {
  't3-code': 'T3 Code',
  'antigravity-app': 'App',
  'antigravity-ide': 'IDE',
  'antigravity-cli': 'CLI',
  'acp-other': '其他',
};

const SEG_COLORS = ['var(--seg-1)', 'var(--seg-2)', 'var(--seg-3)', 'var(--seg-4)'];
const ZERO_TOKENS: TokenStats = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

function sumTokens(t?: TokenStats): number {
  if (!t) return 0;
  return t.input_tokens + t.cache_read_tokens + t.cache_creation_tokens + t.output_tokens;
}

function cacheHitPct(t?: TokenStats): number | null {
  if (!t) return null;
  const promptTotal = t.input_tokens + t.cache_read_tokens + t.cache_creation_tokens;
  if (promptTotal <= 0) return null;
  return (t.cache_read_tokens / promptTotal) * 100;
}

function formatTokens(n: number): string {
  if (n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 100_000_000) return `${(n / 1_000_000).toFixed(0)}M`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

function formatCountdownShort(iso: string | null): string {
  if (!iso) return '满额待机';
  const diffSec = Math.max(0, Math.floor((new Date(iso).getTime() - Date.now()) / 1000));
  if (diffSec === 0) return '即将刷新';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}天 ${hours}小时后重置`;
  if (hours > 0) return `${hours}小时 ${mins}分后重置`;
  return `${mins}分钟后重置`;
}

function formatAgoShort(iso: string | null): string {
  if (!iso) return '未同步';
  const mins = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60_000));
  if (mins < 2) return '刚刚同步';
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  return `离线 ${hrs} 小时`;
}

function formatUsd(val: number): string {
  if (val === 0) return '$0';
  if (val >= 100 || Math.abs(val - Math.round(val)) < 0.05) {
    return `$${Math.round(val)}`;
  }
  return `$${val.toFixed(1)}`;
}

function capSourceText(src: string): string {
  if (src === 'auto_median') return '自动校准已锁定';
  if (src === 'admin_override') return '手动设定';
  return '套餐默认';
}

function stateBadge(st: AlertStatus, reason: RemainingReason): { text: string; cls: string; dot: string } {
  if (reason === 'pool_squeezed') {
    return { text: '受池余量限制', cls: 'st-warn', dot: 'dot-warn' };
  }
  if (reason === 'personal_7d_exhausted' && st !== 'OVER_REPEAT' && st !== 'OVER_100') {
    return { text: '本周额度已用完', cls: 'st-muted', dot: 'dot-muted' };
  }
  if (reason === 'tail_borrow') {
    return { text: '尾期借用开放', cls: 'st-tail', dot: 'dot-tail' };
  }
  switch (st) {
    case 'OK':
      return { text: '余量充裕', cls: 'st-ok', dot: 'dot-ok' };
    case 'WARN_80':
      return { text: '已达 80% 预警', cls: 'st-warn', dot: 'dot-warn' };
    case 'WARN_95':
      return { text: '临近红线', cls: 'st-warn', dot: 'dot-warn' };
    case 'OVER_100':
      return { text: '已达个人上限', cls: 'st-danger', dot: 'dot-danger' };
    case 'OVER_REPEAT':
      return { text: '超额使用中', cls: 'st-danger', dot: 'dot-danger' };
    case 'N_A':
      return { text: '已暂停', cls: 'st-muted', dot: 'dot-muted' };
  }
}

function rowStatusLabel(st: AlertStatus, reason: RemainingReason): { text: string; tone: '' | 'warn' | 'danger' | 'tail' } {
  if (reason === 'paused_or_zero_weight') return { text: '暂停份额', tone: '' };
  if (reason === 'pool_squeezed') return { text: '未超额 · 池受挤', tone: 'warn' };
  if (reason === 'personal_7d_exhausted') {
    return st === 'OVER_REPEAT' || st === 'OVER_100'
      ? { text: '本周已超额', tone: 'danger' }
      : { text: '7 天已用完', tone: '' };
  }
  if (reason === 'tail_borrow') return { text: '尾期可借用', tone: 'tail' };
  switch (st) {
    case 'WARN_80':
      return { text: '80% 预警', tone: 'warn' };
    case 'WARN_95':
      return { text: '95% 临近上限', tone: 'warn' };
    case 'OVER_100':
      return { text: '已达上限', tone: 'danger' };
    case 'OVER_REPEAT':
      return { text: '超额追告中', tone: 'danger' };
    default:
      return { text: '正常', tone: '' };
  }
}

function TokenBar({ stats }: { stats: TokenStats }) {
  const total = sumTokens(stats);
  if (total <= 0) {
    return <div class="token-bar" />;
  }
  const pCache = (stats.cache_read_tokens / total) * 100;
  const pIn = (stats.input_tokens / total) * 100;
  const pOut = (stats.output_tokens / total) * 100;
  const pWrite = (stats.cache_creation_tokens / total) * 100;

  return (
    <div class="token-bar" aria-label="Token 构成比例">
      {pCache > 0.2 && <div class="token-bar-seg" style={{ width: `${pCache}%`, background: 'var(--tok-cache)' }} />}
      {pIn > 0.2 && <div class="token-bar-seg" style={{ width: `${pIn}%`, background: 'var(--tok-in)' }} />}
      {pOut > 0.2 && <div class="token-bar-seg" style={{ width: `${pOut}%`, background: 'var(--tok-out)' }} />}
      {pWrite > 0.2 && <div class="token-bar-seg" style={{ width: `${pWrite}%`, background: 'var(--tok-write)' }} />}
    </div>
  );
}

function MultiSelectDropdown({
  label,
  options,
  selected,
  onChange,
}: {
  label: string;
  options: { value: string; label: string }[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  const toggle = (val: string) => {
    if (selected.includes(val)) {
      onChange(selected.filter((v) => v !== val));
    } else {
      onChange([...selected, val]);
    }
  };

  const hasFilter = selected.length > 0 && selected.length < options.length;
  const summary =
    !hasFilter
      ? '全部'
      : selected.length === 1
        ? options.find((o) => o.value === selected[0])?.label ?? selected[0]
        : `已选 ${selected.length} 项`;

  return (
    <div class="multi-select" ref={wrapRef}>
      <button
        type="button"
        class={`ms-trigger ${hasFilter ? 'has-filter' : ''}`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{label}</span>
        <span class="ms-val">{summary}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>

      {open && (
        <div class="ms-popover">
          <div class="ms-head">
            <span class="popover-heading" style={{ padding: 0 }}>筛选{label}（可多选）</span>
            {selected.length > 0 && (
              <button type="button" class="ms-reset" onClick={() => onChange([])}>
                重置
              </button>
            )}
          </div>
          {options.map((opt) => {
            const checked = selected.includes(opt.value);
            return (
              <button
                type="button"
                key={opt.value}
                class={`ms-option ${checked ? 'checked' : ''}`}
                onClick={() => toggle(opt.value)}
              >
                <span class="ms-check" aria-hidden="true">
                  {checked && (
                    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                      <path d="M2 5.2L4.1 7.3L8 3.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  )}
                </span>
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function App() {
  const [mode, setMode] = useState<'boot' | 'auth' | 'setup' | 'live' | 'demo'>(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search);
      if (p.get('demo') === '1') return 'demo';
    }
    return 'boot';
  });
  const [loginToken, setLoginToken] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [isOperator, setIsOperator] = useState(false);

  // Web onboarding / new family group form state (zero curl needed!)
  const [setupGroupName, setSetupGroupName] = useState('我的家庭组');
  const [setupGroupId, setSetupGroupId] = useState('my-family');
  const [setupPlanTier, setSetupPlanTier] = useState<GroupSummary['plan_tier']>('ultra_20x');
  const [setupUserId, setSetupUserId] = useState('me');
  const [setupDisplayName, setSetupDisplayName] = useState('Me');
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);

  const [liveGroups, setLiveGroups] = useState<GroupSummary[]>([]);
  const [liveDashboard, setLiveDashboard] = useState<DashboardResponse | null>(null);
  const [liveBreakdown, setLiveBreakdown] = useState<BreakdownResponse | null>(null);
  const [liveAdmin, setLiveAdmin] = useState<AdminOverview | null>(null);

  const [groupId, setGroupId] = useState<string>(DEMO_GROUPS[0].group_id);
  const [scenario, setScenario] = useState<DemoScenarioId>('normal');
  const [tab, setTab] = useState<TabId>('overview');
  const [tabAnimated, setTabAnimated] = useState(false);
  const switchTab = (next: TabId) => {
    if (next !== tab) {
      setTabAnimated(true);
      setTab(next);
    }
  };
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('members');
  const [pool, setPool] = useState<PoolId>('gemini');
  const [win, setWin] = useState<WindowType>('5h');
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [breakdownPool, setBreakdownPool] = useState<'all' | PoolId>('all');
  const [selectedClients, setSelectedClients] = useState<ClientApp[]>([]);
  const [shareDim, setShareDim] = useState<ShareDimension>('model');

  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const [syncMenuOpen, setSyncMenuOpen] = useState(false);
  const [dockOpen, setDockOpen] = useState(true);

  const [newUserId, setNewUserId] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newRole, setNewRole] = useState<MemberRole>('member');
  const [newWeightPct, setNewWeightPct] = useState('33');

  const [multipliers, setMultipliers] = useState<Record<string, number>>({
    'gemini-4-carbon': 3.0,
    'gemini-4-neon': 1.0,
    'gemini-4-hydrogen': 1.0,
    'gemini-4-argon': 1.0,
    'claude-opus-5-5': 1.0,
    'claude-sonnet-5-5': 1.0,
  });
  const [revokedIds, setRevokedIds] = useState<Record<string, boolean>>({});
  const [memberStatuses, setMemberStatuses] = useState<Record<string, MemberStatus>>({});
  const [issuedCode, setIssuedCode] = useState<{ name: string; userId: string; code: string; link: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const headerRef = useRef<HTMLDivElement>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2800);
  }, []);

  const loadLiveGroup = useCallback(async (gid: string, role: MemberRole) => {
    try {
      const [dash, brk, adm] = await Promise.all([
        hubApi.getDashboard(gid),
        hubApi.getBreakdown(gid),
        role === 'admin' ? hubApi.getAdminOverview(gid).catch(() => null) : Promise.resolve(null),
      ]);
      setLiveDashboard(dash);
      setLiveBreakdown(brk);
      setLiveAdmin(adm);
      if (brk.model_rates?.models) {
        const nextMult: Record<string, number> = {};
        for (const [mid, entry] of Object.entries(brk.model_rates.models)) {
          nextMult[mid] = entry.quota_multiplier;
        }
        setMultipliers(nextMult);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setMode('auth');
      }
    }
  }, []);

  useEffect(() => {
    if (mode !== 'boot') return;
    let cancelled = false;
    (async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
        const urlToken = hashParams.get('token')?.trim() || params.get('token')?.trim();
        if (urlToken) {
          await hubApi.loginWithToken(urlToken);
          params.delete('token');
          hashParams.delete('token');
          const cleanQ = params.toString();
          const cleanH = hashParams.toString();
          const nextUrl = window.location.pathname + (cleanQ ? `?${cleanQ}` : '') + (cleanH ? `#${cleanH}` : '');
          window.history.replaceState({}, '', nextUrl);
        }
        const { groups, is_operator } = await hubApi.listGroups();
        if (cancelled) return;
        setIsOperator(Boolean(is_operator));
        if (groups.length === 0) {
          setMode(is_operator ? 'setup' : 'auth');
          return;
        }
        setLiveGroups(groups);
        setGroupId(groups[0].group_id);
        setMode('live');
        await loadLiveGroup(groups[0].group_id, groups[0].role);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          setMode('auth');
        } else {
          setMode('demo');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, loadLiveGroup]);

  useEffect(() => {
    if (mode !== 'live') return;
    const curGroup = liveGroups.find((g) => g.group_id === groupId);
    if (!curGroup) return;
    void loadLiveGroup(curGroup.group_id, curGroup.role);
    const id = window.setInterval(() => {
      void loadLiveGroup(curGroup.group_id, curGroup.role);
    }, 60_000);
    return () => window.clearInterval(id);
  }, [mode, groupId, liveGroups, loadLiveGroup]);

  const handleLogin = async (e: Event) => {
    e.preventDefault();
    const tok = loginToken.trim();
    if (tok.length < 16) {
      setLoginError('请输入有效的访问凭证（至少 16 位）');
      return;
    }
    setLoginBusy(true);
    setLoginError(null);
    try {
      await hubApi.loginWithToken(tok);
      const { groups, is_operator } = await hubApi.listGroups();
      setIsOperator(Boolean(is_operator));
      setLiveGroups(groups);
      if (groups.length > 0) {
        setGroupId(groups[0].group_id);
        setMode('live');
        await loadLiveGroup(groups[0].group_id, groups[0].role);
      } else if (is_operator) {
        setMode('setup');
      } else {
        setLoginError('当前账号尚未加入任何活跃家庭组');
      }
      setLoginToken('');
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : '登录失败，请检查凭证');
    } finally {
      setLoginBusy(false);
    }
  };

  const handleCreateGroupSetup = async (e: Event) => {
    e.preventDefault();
    const gid = setupGroupId.trim().toLowerCase();
    const gname = setupGroupName.trim();
    const uid = setupUserId.trim().toLowerCase();
    const uname = setupDisplayName.trim() || uid;
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(gid)) {
      setSetupError('家庭组 ID 需为小写字母或数字开头（仅限 a-z、0-9、-、_）');
      return;
    }
    if (!gname) {
      setSetupError('请填写家庭组名称');
      return;
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(uid)) {
      setSetupError('成员 ID 需为小写字母或数字开头（仅限 a-z、0-9、-、_）');
      return;
    }
    setSetupBusy(true);
    setSetupError(null);
    try {
      await hubApi.createGroup({ group_id: gid, name: gname, plan_tier: setupPlanTier });
      const memberRes = await hubApi.createMember(gid, {
        user_id: uid,
        display_name: uname,
        role: 'admin',
        status: 'active',
        share_weight: 1.0,
        issue_enroll_code: true,
        rotate_web_token: true,
      });
      const { groups, is_operator } = await hubApi.listGroups();
      setIsOperator(Boolean(is_operator));
      setLiveGroups(groups);
      setGroupId(gid);
      if (memberRes.enroll_code) {
        setIssuedCode({
          name: uname,
          userId: uid,
          code: memberRes.enroll_code,
          link: memberRes.web_login_url || window.location.origin,
        });
      }
      setMode('live');
      setTab('settings');
      setSettingsSection('members');
      await loadLiveGroup(gid, 'admin');
      notify(`已创建家庭组「${gname}」并生成本机接入命令`);
    } catch (err) {
      setSetupError(err instanceof Error ? err.message : '创建家庭组失败');
    } finally {
      setSetupBusy(false);
    }
  };

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setGroupMenuOpen(false);
        setSyncMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const copyText = (text: string, label: string) => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    notify(`已复制${label}`);
  };

  const demoBundle = useMemo(() => buildDemoBundle(groupId, scenario), [groupId, scenario]);
  const isLive = mode === 'live' && liveDashboard !== null && liveBreakdown !== null;
  const availableGroups = isLive ? liveGroups : DEMO_GROUPS;
  const activeGroupSummary =
    availableGroups.find((g) => g.group_id === groupId) ?? availableGroups[0] ?? demoBundle.summary;

  const bundle = useMemo(() => {
    if (isLive) {
      return {
        summary: activeGroupSummary,
        state: liveDashboard!.state,
        memberRows: liveDashboard!.member_rows,
        breakdown: liveBreakdown!,
        admin: liveAdmin ?? demoBundle.admin,
      };
    }
    return demoBundle;
  }, [isLive, activeGroupSummary, liveDashboard, liveBreakdown, liveAdmin, demoBundle]);

  const publicRates = bundle.breakdown.model_rates ?? bundle.admin.model_rates;
  const isAdmin = bundle.summary.role === 'admin';
  const activePoolState = bundle.state.pools[pool];
  const activeSnap = win === '5h' ? activePoolState.w5h : activePoolState.w7d;
  const activeRows = bundle.memberRows[pool];

  const myFairUsd = (activeSnap.cap_usd * activeSnap.user_fair_share_pct) / 100;
  const heroState = stateBadge(activeSnap.status, activeSnap.remaining_reason);

  const windowGroupTokens = useMemo<TokenStats>(() => {
    return activeRows.reduce<TokenStats>(
      (acc, r) => {
        const t = (win === '5h' ? r.w5h : r.w7d).tokens;
        if (!t) return acc;
        return {
          input_tokens: acc.input_tokens + t.input_tokens,
          cache_read_tokens: acc.cache_read_tokens + t.cache_read_tokens,
          cache_creation_tokens: acc.cache_creation_tokens + t.cache_creation_tokens,
          output_tokens: acc.output_tokens + t.output_tokens,
        };
      },
      { ...ZERO_TOKENS },
    );
  }, [activeRows, win]);

  const activeMembers = bundle.state.members_online.filter((m) => m.status === 'active');
  const onlineCount = activeMembers.filter(
    (m) => m.logs_flushed_until && Date.now() - new Date(m.logs_flushed_until).getTime() <= 30 * 60_000,
  ).length;
  const allSynced = onlineCount === activeMembers.length;

  const onlineMap = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const m of bundle.state.members_online) {
      map.set(m.user_id, m.logs_flushed_until);
    }
    return map;
  }, [bundle]);

  const breakdownMembers = useMemo(() => {
    const seen = new Map<string, string>();
    for (const m of bundle.state.members_online) {
      seen.set(m.user_id, m.display_name);
    }
    for (const item of bundle.breakdown.items) {
      if (!seen.has(item.user_id)) seen.set(item.user_id, item.user_id);
    }
    return Array.from(seen.entries()).map(([value, label]) => ({ value, label }));
  }, [bundle]);

  const breakdownModels = useMemo(() => {
    const seen = new Set<string>();
    for (const item of bundle.breakdown.items) seen.add(item.model);
    return Array.from(seen).map((m) => ({ value: m, label: m }));
  }, [bundle]);

  const filteredBreakdown = useMemo(() => {
    return bundle.breakdown.items.filter((item) => {
      if (selectedMembers.length > 0 && !selectedMembers.includes(item.user_id)) return false;
      if (selectedModels.length > 0 && !selectedModels.includes(item.model)) return false;
      if (breakdownPool !== 'all' && item.pool_id !== breakdownPool) return false;
      if (selectedClients.length > 0 && !selectedClients.includes(item.client_app)) return false;
      return true;
    });
  }, [bundle, selectedMembers, selectedModels, breakdownPool, selectedClients]);

  const totalApi = filteredBreakdown.reduce((s, x) => s + x.api_usd, 0);
  const totalQuota = filteredBreakdown.reduce((s, x) => s + x.quota_usd, 0);
  const multiplierDelta = Math.max(0, totalQuota - totalApi);

  const shareBreakdown = useMemo(() => {
    const map = new Map<string, { key: string; label: string; quotaUsd: number; tokens: number; isCarbon: boolean; isOther?: boolean }>();
    const nameMap = new Map(breakdownMembers.map((m) => [m.value, m.label]));
    for (const item of filteredBreakdown) {
      const key = shareDim === 'model' ? item.model : shareDim === 'client' ? item.client_app : item.user_id;
      const label =
        shareDim === 'model'
          ? item.model
          : shareDim === 'client'
            ? CLIENT_LABELS[item.client_app]
            : nameMap.get(item.user_id) ?? item.user_id;
      const prev = map.get(key) ?? { key, label, quotaUsd: 0, tokens: 0, isCarbon: shareDim === 'model' && item.model.includes('carbon') };
      prev.quotaUsd += item.quota_usd;
      prev.tokens += sumTokens(item);
      map.set(key, prev);
    }
    const sorted = Array.from(map.values()).sort((a, b) => b.quotaUsd - a.quotaUsd);
    const compact =
      sorted.length <= 4
        ? sorted
        : [
            ...sorted.slice(0, 3),
            {
              key: '__other__',
              label: `其他 ${sorted.length - 3} 项`,
              quotaUsd: sorted.slice(3).reduce((s, x) => s + x.quotaUsd, 0),
              tokens: sorted.slice(3).reduce((s, x) => s + x.tokens, 0),
              isCarbon: false,
              isOther: true,
            },
          ];
    const denom = compact.reduce((s, x) => s + x.quotaUsd, 0);
    return compact.map((x) => ({
      ...x,
      pct: denom > 0 ? (x.quotaUsd / denom) * 100 : 0,
    }));
  }, [filteredBreakdown, shareDim, breakdownMembers]);

  const breakdownTokens = useMemo<TokenStats>(() => {
    return filteredBreakdown.reduce<TokenStats>(
      (acc, item) => ({
        input_tokens: acc.input_tokens + item.input_tokens,
        cache_read_tokens: acc.cache_read_tokens + item.cache_read_tokens,
        cache_creation_tokens: acc.cache_creation_tokens + item.cache_creation_tokens,
        output_tokens: acc.output_tokens + item.output_tokens,
      }),
      { ...ZERO_TOKENS },
    );
  }, [filteredBreakdown]);
  const breakdownTotalTokens = sumTokens(breakdownTokens);
  const breakdownCacheHit = cacheHitPct(breakdownTokens);

  if (mode === 'auth') {
    return (
      <main class="page">
        <form class="auth-gate" onSubmit={handleLogin}>
          <div class="brand-mark">
            <svg width="22" height="22" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="2.2" stroke-opacity="0.18" />
              <path d="M10 2.5A7.5 7.5 0 0 1 17.5 10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
              <path d="M10 17.5A7.5 7.5 0 0 1 2.5 10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
              <circle cx="10" cy="10" r="2.2" fill="currentColor" />
            </svg>
            <span>FairShare</span>
          </div>
          <div>
            <h1 class="section-title" style={{ fontSize: '18px' }}>登录家庭配额看板</h1>
            <p class="section-hint" style={{ marginTop: '4px' }}>
              粘贴管理员发给你的免密凭证或管理员 Token，或直接打开免密链接。
            </p>
          </div>
          <input
            type="password"
            class="auth-input mono"
            placeholder="输入访问凭证..."
            value={loginToken}
            onInput={(e) => setLoginToken((e.target as HTMLInputElement).value)}
          />
          {loginError && <p style={{ fontSize: '12.5px', color: 'var(--danger)' }}>{loginError}</p>}
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button type="submit" class="btn-ink" disabled={loginBusy} style={{ flex: 1, padding: '10px 16px' }}>
              {loginBusy ? '验证中...' : '登录'}
            </button>
            <button
              type="button"
              class="btn-soft"
              style={{ padding: '10px 14px' }}
              onClick={() => setMode('demo')}
            >
              体验演示
            </button>
          </div>
        </form>
      </main>
    );
  }

  if (mode === 'setup') {
    return (
      <main class="page">
        <form class="auth-gate" style={{ maxWidth: '460px' }} onSubmit={handleCreateGroupSetup}>
          <div class="brand-mark">
            <svg width="22" height="22" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="2.2" stroke-opacity="0.18" />
              <path d="M10 2.5A7.5 7.5 0 0 1 17.5 10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
              <path d="M10 17.5A7.5 7.5 0 0 1 2.5 10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
              <circle cx="10" cy="10" r="2.2" fill="currentColor" />
            </svg>
            <span>FairShare</span>
          </div>
          <div>
            <h1 class="section-title" style={{ fontSize: '18px' }}>
              {liveGroups.length === 0 ? '创建你的第一个家庭组' : '新建家庭组'}
            </h1>
            <p class="section-hint" style={{ marginTop: '4px' }}>
              直接在网页完成初始化，无需任何 curl 命令；创建后立刻生成本机采集接入命令。
            </p>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', color: 'var(--ink-2)' }}>
              <span>家庭组名称</span>
              <input
                class="auth-input"
                value={setupGroupName}
                onInput={(e) => setSetupGroupName((e.target as HTMLInputElement).value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', color: 'var(--ink-2)' }}>
              <span>组 ID（英文/数字）</span>
              <input
                class="auth-input mono"
                value={setupGroupId}
                onInput={(e) => setSetupGroupId((e.target as HTMLInputElement).value)}
              />
            </label>
          </div>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', color: 'var(--ink-2)' }}>
            <span>订阅套餐档位</span>
            <select
              class="auth-input"
              value={setupPlanTier}
              onChange={(e) => setSetupPlanTier((e.target as HTMLSelectElement).value as GroupSummary['plan_tier'])}
            >
              <option value="ultra_20x">Ultra 20×（默认 Gemini 5h=$600 / 7d=$2400）</option>
              <option value="ultra_5x">Ultra 5×（默认 Gemini 5h=$150 / 7d=$600）</option>
              <option value="pro_1x">Pro 1×（默认 Gemini 5h=$30 / 7d=$120）</option>
              <option value="custom">自定义档位</option>
            </select>
          </label>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', color: 'var(--ink-2)' }}>
              <span>你的成员 ID</span>
              <input
                class="auth-input mono"
                value={setupUserId}
                onInput={(e) => setSetupUserId((e.target as HTMLInputElement).value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', color: 'var(--ink-2)' }}>
              <span>显示名称</span>
              <input
                class="auth-input"
                value={setupDisplayName}
                onInput={(e) => setSetupDisplayName((e.target as HTMLInputElement).value)}
              />
            </label>
          </div>

          {setupError && <p style={{ fontSize: '12.5px', color: 'var(--danger)' }}>{setupError}</p>}

          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '4px' }}>
            <button type="submit" class="btn-ink" disabled={setupBusy} style={{ flex: 1, padding: '10px 16px' }}>
              {setupBusy ? '创建中...' : '创建并生成本机接入命令'}
            </button>
            {liveGroups.length > 0 && (
              <button
                type="button"
                class="btn-soft"
                style={{ padding: '10px 14px' }}
                onClick={() => setMode('live')}
              >
                返回
              </button>
            )}
          </div>
        </form>
      </main>
    );
  }

  return (
    <>
      {/* ── Sticky Left-Anchored Mobbin Header ────────────────────────────── */}
      <div class="header-wrap" ref={headerRef}>
        <header class="header">
          <div class="header-left">
            <div class="brand-mark">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="2.2" stroke-opacity="0.18" />
                <path d="M10 2.5A7.5 7.5 0 0 1 17.5 10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
                <path d="M10 17.5A7.5 7.5 0 0 1 2.5 10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
                <circle cx="10" cy="10" r="2.2" fill="currentColor" />
              </svg>
              <span class="brand-text">FairShare</span>
            </div>

            <span class="header-slash">/</span>

            {/* Custom Group Switcher */}
            <div class="group-switcher">
              <button
                class="group-trigger"
                onClick={() => {
                  setGroupMenuOpen((v) => !v);
                  setSyncMenuOpen(false);
                }}
              >
                <span>{bundle.summary.group_name}</span>
                <span class="tier-tag">{PLAN_LABELS[bundle.summary.plan_tier]}</span>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>

              {groupMenuOpen && (
                <div class="popover-menu">
                  <div class="popover-heading">切换家庭组</div>
                  {availableGroups.map((g) => (
                    <button
                      key={g.group_id}
                      class={`popover-item ${g.group_id === groupId ? 'active' : ''}`}
                      onClick={() => {
                        setGroupId(g.group_id);
                        setGroupMenuOpen(false);
                        setExpandedUserId(null);
                        setSelectedMembers([]);
                        setSelectedModels([]);
                        setIssuedCode(null);
                      }}
                    >
                      <div>
                        <span class="popover-item-title">{g.group_name}</span>
                        <span class="popover-item-sub">
                          {PLAN_LABELS[g.plan_tier]} · {g.member_count} 位成员 · {g.role === 'admin' ? '管理员' : '成员'}
                        </span>
                      </div>
                      {g.group_id === groupId && (
                        <svg width="15" height="15" viewBox="0 0 15 15" fill="none" aria-hidden="true">
                          <path d="M3 7.8L6 10.8L12 4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                        </svg>
                      )}
                    </button>
                  ))}
                  {isLive && isOperator && (
                    <button
                      class="popover-item"
                      style={{ marginTop: '4px', borderTop: '1px solid var(--line)', borderRadius: '8px' }}
                      onClick={() => {
                        setGroupMenuOpen(false);
                        setSetupGroupName('');
                        setSetupGroupId('');
                        setSetupError(null);
                        setMode('setup');
                      }}
                    >
                      <span class="popover-item-title" style={{ fontSize: '12.5px' }}>+ 新建家庭组</span>
                    </button>
                  )}
                  {isLive && (
                    <button
                      class="popover-item"
                      style={{ marginTop: isOperator ? '2px' : '4px', borderTop: isOperator ? 'none' : '1px solid var(--line)', borderRadius: '8px' }}
                      onClick={async () => {
                        setGroupMenuOpen(false);
                        await hubApi.logout().catch(() => {});
                        setLiveDashboard(null);
                        setLiveBreakdown(null);
                        setLiveAdmin(null);
                        setMode('auth');
                      }}
                    >
                      <span class="popover-item-sub" style={{ color: 'var(--danger)' }}>退出登录</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            <span class="header-divider" aria-hidden="true" />

            {/* Left-Anchored Navigation Tabs */}
            <nav class="nav" aria-label="主导航">
              <button class={`nav-item ${tab === 'overview' ? 'active' : ''}`} onClick={() => switchTab('overview')}>
                总览
              </button>
              <button class={`nav-item ${tab === 'breakdown' ? 'active' : ''}`} onClick={() => switchTab('breakdown')}>
                消费明细
              </button>
              <button class={`nav-item ${tab === 'settings' ? 'active' : ''}`} onClick={() => switchTab('settings')}>
                组设置
              </button>
            </nav>
          </div>

          {/* Quiet Right Sync Status */}
          <div class="header-right">
            <button
              class="sync-pill"
              onClick={() => {
                setSyncMenuOpen((v) => !v);
                setGroupMenuOpen(false);
              }}
            >
              <span class={`status-dot ${allSynced ? 'dot-ok live' : 'dot-warn'}`} />
              <span class="sync-text tnum">
                {onlineCount}/{activeMembers.length} 已同步
              </span>
            </button>

            {syncMenuOpen && (
              <div class="popover-menu right">
                <div class="popover-heading">成员设备同步状态</div>
                {bundle.state.members_online.map((m) => {
                  const stale =
                    m.status === 'active' &&
                    (!m.logs_flushed_until || Date.now() - new Date(m.logs_flushed_until).getTime() > 30 * 60_000);
                  return (
                    <div class="popover-item" style={{ cursor: 'default' }} key={m.user_id}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span
                          class={`status-dot ${
                            m.status !== 'active' ? 'dot-muted' : stale ? 'dot-warn' : 'dot-ok'
                          }`}
                        />
                        <span class="popover-item-title">{m.display_name}</span>
                      </div>
                      <span class="popover-item-sub">
                        {m.status !== 'active' ? '暂停份额' : formatAgoShort(m.logs_flushed_until)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </header>
      </div>

      {/* ── Main Content Canvas ────────────────────────────────────────────── */}
      <main class="page">
        {/* ═══ TAB 1: OVERVIEW ═══ */}
        {tab === 'overview' && (
          <div class={tabAnimated ? 'view-stage' : ''} key="tab-overview">
            {/* Pool Switcher & Meta Row */}
            <div class="toolbar">
              <div class="segmented" role="tablist" aria-label="额度池">
                <button class={`seg-btn ${pool === 'gemini' ? 'active' : ''}`} onClick={() => setPool('gemini')}>
                  Gemini 池
                  <span class="seg-tag">Carbon {multipliers['gemini-4-carbon']}×</span>
                </button>
                <button class={`seg-btn ${pool === '3p' ? 'active' : ''}`} onClick={() => setPool('3p')}>
                  3P 池
                  <span class="seg-tag">Claude</span>
                </button>
              </div>

              <div class="toolbar-meta tnum">
                <span>
                  满池基准 <strong>{formatUsd(activeSnap.cap_usd)}</strong> · {capSourceText(activeSnap.cap_source)}
                </span>
                <span>{formatCountdownShort(activeSnap.reset_at)}</span>
              </div>
            </div>

            {/* Hero Split: Personal Remaining + Shared Pool Composition */}
            <section class="hero-grid">
              {/* Left: My Remaining Allowance */}
              <div class="tile">
                <div>
                  <div class="tile-eyebrow">
                    <span>
                      {pool === 'gemini' ? 'Gemini' : '3P'} · {win === '5h' ? '5 小时' : '7 天'}你还能用
                    </span>
                    <span class={`state-inline ${heroState.cls}`}>
                      <span class={`status-dot ${heroState.dot}`} />
                      {heroState.text}
                    </span>
                  </div>

                  <div class="hero-figure-row" style={{ marginTop: '14px' }}>
                    <span class="hero-number tnum">{formatUsd(activeSnap.user_remaining_quota_usd)}</span>
                    <span class="hero-sub tnum">
                      {myFairUsd > 0 ? `/ ${formatUsd(myFairUsd)} 约定份额` : '当前不参与本轮分配'}
                    </span>
                  </div>

                  <p class="hero-note">{bundle.state.advisory_markdown}</p>
                </div>

                {/* Dual-Window Switcher */}
                <div class="window-switch">
                  {(['5h', '7d'] as WindowType[]).map((wt) => {
                    const s = wt === '5h' ? activePoolState.w5h : activePoolState.w7d;
                    return (
                      <button
                        key={wt}
                        class={`win-tab ${win === wt ? 'active' : ''}`}
                        onClick={() => setWin(wt)}
                      >
                        <div class="win-tab-top">
                          <span>{wt === '5h' ? '5 小时窗口' : '7 天周窗口'}</span>
                          <span class="tnum">
                            {s.user_share_progress_pct !== null ? `${Math.round(s.user_share_progress_pct)}%` : '—'}
                          </span>
                        </div>
                        <div class="win-tab-val tnum">剩 {formatUsd(s.user_remaining_quota_usd)}</div>
                        <div class="win-tab-meta tnum">{formatCountdownShort(s.reset_at)}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Right: Shared Pool Waterline & Stacked Composition */}
              <div class="tile">
                <div>
                  <div class="tile-eyebrow">
                    <span>全组共享池余量</span>
                    <span class="tnum" style={{ color: 'var(--ink-3)', fontSize: '12px' }}>
                      官方快照 · {formatAgoShort(activeSnap.observed_at)}
                    </span>
                  </div>

                  <div class="pool-head-val" style={{ marginTop: '12px', marginBottom: '16px' }}>
                    <span class="pool-pct-big tnum">
                      {activeSnap.official_remaining_pct === null
                        ? '待刷新'
                        : `${activeSnap.official_remaining_pct.toFixed(1)}%`}
                    </span>
                    <span class="pool-usd-sub tnum">
                      {activeSnap.official_remaining_pct !== null
                        ? `约剩 ${formatUsd((activeSnap.cap_usd * activeSnap.official_remaining_pct) / 100)} / ${formatUsd(activeSnap.cap_usd)}`
                        : `满池 ${formatUsd(activeSnap.cap_usd)}`}
                    </span>
                  </div>

                  {/* Monochrome Stacked Pool Bar */}
                  <div class="stack-track" aria-label="全池成员占用分布">
                    {activeRows.map((r, i) => {
                      const pct = (win === '5h' ? r.w5h : r.w7d).user_pool_pct;
                      if (pct <= 0.1) return null;
                      return (
                        <div
                          key={r.user_id}
                          class="stack-seg"
                          style={{
                            width: `${Math.min(100, pct)}%`,
                            background: SEG_COLORS[i % SEG_COLORS.length],
                          }}
                          title={`${r.display_name} 占池 ${pct.toFixed(1)}%`}
                        />
                      );
                    })}
                    {activeSnap.unexplained_pct !== null && activeSnap.unexplained_pct > 0.4 && (
                      <div
                        class="stack-seg stack-unexplained"
                        style={{ width: `${Math.min(100, activeSnap.unexplained_pct)}%` }}
                        title={`未同步差额 ${activeSnap.unexplained_pct.toFixed(1)}%`}
                      />
                    )}
                  </div>

                  {/* Clean Legend */}
                  <div class="legend-row tnum">
                    {activeRows.map((r, i) => {
                      const pct = (win === '5h' ? r.w5h : r.w7d).user_pool_pct;
                      return (
                        <span class="legend-item" key={r.user_id}>
                          <span class="legend-swatch" style={{ background: SEG_COLORS[i % SEG_COLORS.length] }} />
                          <span>{r.display_name}</span>
                          <span style={{ color: 'var(--ink-3)' }}>{pct.toFixed(0)}%</span>
                        </span>
                      );
                    })}
                    {activeSnap.unexplained_pct !== null && activeSnap.unexplained_pct > 0.4 && (
                      <span class="legend-item">
                        <span class="legend-swatch unexp" />
                        <span>未同步</span>
                        <span style={{ color: 'var(--warn)' }}>{activeSnap.unexplained_pct.toFixed(1)}%</span>
                      </span>
                    )}
                    <span class="legend-item">
                      <span class="legend-swatch open" />
                      <span>剩余可用</span>
                    </span>
                  </div>
                </div>

                {/* Bottom 3-Column Metrics */}
                <div class="pool-stats tnum">
                  <div class="stat-cell">
                    <span class="stat-label">全组已上报</span>
                    <span class="stat-value">{activeSnap.logged_group_used_pct.toFixed(1)}%</span>
                  </div>
                  <div class="stat-cell">
                    <span class="stat-label">未同步差额</span>
                    <span
                      class="stat-value"
                      style={{
                        color:
                          activeSnap.unexplained_pct !== null && activeSnap.unexplained_pct > 15
                            ? 'var(--warn)'
                            : 'var(--ink)',
                      }}
                    >
                      {activeSnap.unexplained_pct === null ? '—' : `${activeSnap.unexplained_pct.toFixed(1)}%`}
                    </span>
                  </div>
                  <div class="stat-cell">
                    <span class="stat-label">尾期借用</span>
                    <span
                      class="stat-value"
                      style={{ color: activeSnap.tail_borrow_open ? 'var(--tail)' : 'var(--ink-2)' }}
                    >
                      {activeSnap.tail_borrow_open
                        ? `已开放 · ${formatUsd(activeSnap.shared_borrow_usd)}`
                        : `末 ${win === '5h' ? '1 小时' : '24 小时'}开放`}
                    </span>
                  </div>
                </div>
              </div>
            </section>

            {/* Member Fair-Share Hairline List + Clickable Token Telemetry Drawer */}
            <section>
              <div class="section-head">
                <h2 class="section-title">
                  成员份额与 Token · {win === '5h' ? '5 小时' : '7 天'}
                </h2>
                <div class="section-token-pill tnum">
                  <span>
                    本窗累计 <strong>{formatTokens(sumTokens(windowGroupTokens))}</strong> tokens
                  </span>
                  {cacheHitPct(windowGroupTokens) !== null && (
                    <span>
                      缓存命中 <strong>{cacheHitPct(windowGroupTokens)!.toFixed(0)}%</strong>
                    </span>
                  )}
                  <span class="section-hint">点击行看 4 类 Token</span>
                </div>
              </div>

              <div class="member-table">
                {activeRows.map((row) => {
                  const snap = win === '5h' ? row.w5h : row.w7d;
                  const isMe = row.user_id === bundle.state.user_id;
                  const isOpen = expandedUserId === row.user_id;
                  const flushed = onlineMap.get(row.user_id) ?? null;
                  const isStale =
                    row.member_status === 'active' &&
                    (!flushed || Date.now() - new Date(flushed).getTime() > 30 * 60_000);

                  const scale = Math.max(55, snap.user_fair_share_pct * 1.65, snap.user_pool_pct * 1.12);
                  const fillW = Math.min(100, (snap.user_pool_pct / scale) * 100);
                  const fairX = Math.min(96, (snap.user_fair_share_pct / scale) * 100);
                  const fillColor =
                    snap.status === 'OVER_100' || snap.status === 'OVER_REPEAT'
                      ? 'var(--danger)'
                      : snap.status === 'WARN_80' || snap.status === 'WARN_95'
                        ? 'var(--warn)'
                        : snap.remaining_reason === 'tail_borrow'
                          ? 'var(--tail)'
                          : 'var(--ink)';

                  const st = rowStatusLabel(snap.status, snap.remaining_reason);
                  const tok = snap.tokens ?? ZERO_TOKENS;
                  const tokTotal = sumTokens(tok);
                  const hit = cacheHitPct(tok);

                  return (
                    <div class={`m-group ${isOpen ? 'open' : ''}`} key={row.user_id}>
                      <button
                        class="m-row"
                        aria-expanded={isOpen}
                        onClick={() => setExpandedUserId((cur) => (cur === row.user_id ? null : row.user_id))}
                      >
                        {/* Person */}
                        <div class="m-person">
                          <span class={`avatar ${isMe ? 'me' : ''}`}>
                            {row.display_name.slice(0, 1).toUpperCase()}
                          </span>
                          <div class="m-name-wrap">
                            <div class="m-name">
                              <span>{row.display_name}</span>
                              {isMe && <span class="me-tag">你</span>}
                            </div>
                            <span class="m-sync">
                              <span
                                class={`status-dot ${
                                  row.member_status !== 'active'
                                    ? 'dot-muted'
                                    : isStale
                                      ? 'dot-warn'
                                      : 'dot-ok'
                                }`}
                              />
                              {row.member_status !== 'active' ? '已暂停' : formatAgoShort(flushed)}
                            </span>
                          </div>
                        </div>

                        {/* Bullet Track */}
                        <div class="m-track-col">
                          <div class="bullet-track">
                            <div class="bullet-fill" style={{ width: `${fillW}%`, background: fillColor }} />
                            {snap.user_fair_share_pct > 0 && (
                              <div
                                class="fair-notch"
                                style={{ left: `${fairX}%` }}
                                title={`约定份额 ${snap.user_fair_share_pct.toFixed(1)}%`}
                              />
                            )}
                          </div>
                          <div class="m-track-sub tnum">
                            <span>占全池 {snap.user_pool_pct.toFixed(1)}%</span>
                            <span>
                              {snap.user_share_progress_pct !== null
                                ? `已用个人份额 ${Math.round(snap.user_share_progress_pct)}%`
                                : '不参与分配'}
                            </span>
                          </div>
                        </div>

                        {/* Spent + Compact Token Summary */}
                        <div class="m-spent tnum">
                          <span class="m-spent-main">已用 {formatUsd(snap.user_quota_usd)}</span>
                          <span class="m-spent-sub">
                            {tokTotal > 0
                              ? `${formatTokens(tokTotal)} tok${hit !== null ? ` · 缓存 ${Math.round(hit)}%` : ''}`
                              : '本窗暂无消耗'}
                          </span>
                        </div>

                        {/* Remaining */}
                        <div class="m-rem tnum">
                          <span class="m-rem-main">剩 {formatUsd(snap.user_remaining_quota_usd)}</span>
                          <span class={`m-rem-status ${st.tone}`}>{st.text}</span>
                        </div>

                        {/* Expand Chevron */}
                        <svg class="m-chevron" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                          <path d="M3.5 5.25L7 8.75L10.5 5.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                        </svg>
                      </button>

                      {/* Smooth Expandable 4-Bucket Token Drawer */}
                      <div class="m-drawer">
                        <div class="m-drawer-inner">
                          <div class="token-drawer-card tnum">
                            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', fontSize: '12px', color: 'var(--ink-2)' }}>
                              <span>
                                本窗 4 类 Token 构成（共 <strong style={{ color: 'var(--ink)' }}>{formatTokens(tokTotal)}</strong>
                                {hit !== null && <> · 缓存命中 <strong style={{ color: 'var(--ink)' }}>{hit.toFixed(1)}%</strong></>}）
                              </span>
                              <span>
                                API 估算 <strong style={{ color: 'var(--ink)' }}>{formatUsd(snap.user_api_usd)}</strong> · 计额消耗{' '}
                                <strong style={{ color: 'var(--ink)' }}>{formatUsd(snap.user_quota_usd)}</strong>
                              </span>
                            </div>
                            <TokenBar stats={tok} />
                            <div class="token-buckets">
                              <div class="tok-cell">
                                <span class="tok-label">
                                  <span class="legend-swatch" style={{ background: 'var(--tok-cache)' }} />
                                  缓存读取
                                </span>
                                <span class="tok-val">{formatTokens(tok.cache_read_tokens)}</span>
                              </div>
                              <div class="tok-cell">
                                <span class="tok-label">
                                  <span class="legend-swatch" style={{ background: 'var(--tok-in)' }} />
                                  输入
                                </span>
                                <span class="tok-val">{formatTokens(tok.input_tokens)}</span>
                              </div>
                              <div class="tok-cell">
                                <span class="tok-label">
                                  <span class="legend-swatch" style={{ background: 'var(--tok-out)' }} />
                                  输出
                                </span>
                                <span class="tok-val">{formatTokens(tok.output_tokens)}</span>
                              </div>
                              <div class="tok-cell">
                                <span class="tok-label">
                                  <span class="legend-swatch" style={{ background: 'var(--tok-write)' }} />
                                  缓存写入
                                </span>
                                <span class="tok-val">{formatTokens(tok.cache_creation_tokens)}</span>
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          </div>
        )}

        {/* ═══ TAB 2: 7D BREAKDOWN & TOKEN TELEMETRY ═══ */}
        {tab === 'breakdown' && (
          <div class="view-stage" key="tab-breakdown">
            <section class="kpi-strip tnum">
              <div class="kpi-tile">
                <span class="kpi-label">7 天计额消耗</span>
                <span class="kpi-val">{formatUsd(totalQuota)}</span>
                <span class="kpi-sub">含倍率差额 +{formatUsd(multiplierDelta)}</span>
              </div>
              <div class="kpi-tile">
                <span class="kpi-label">总 Token 吞吐</span>
                <span class="kpi-val">{formatTokens(breakdownTotalTokens)}</span>
                <span class="kpi-sub">
                  输入 {formatTokens(breakdownTokens.input_tokens)} · 输出 {formatTokens(breakdownTokens.output_tokens)}
                </span>
              </div>
              <div class="kpi-tile">
                <span class="kpi-label">缓存命中率</span>
                <span class="kpi-val">{breakdownCacheHit === null ? '—' : `${breakdownCacheHit.toFixed(1)}%`}</span>
                <span class="kpi-sub">缓存读取 {formatTokens(breakdownTokens.cache_read_tokens)}</span>
              </div>
              <div class="kpi-tile">
                <span class="kpi-label">公开 API 估算</span>
                <span class="kpi-val">{formatUsd(totalApi)}</span>
                <span class="kpi-sub">按公开单价折算</span>
              </div>
            </section>

            {/* 2-Column Analytics Band: Token Composition + Quota Share Distribution */}
            <section class="analytics-grid tnum">
              {/* Left: 4-Bucket Token Composition */}
              <div class="analytics-tile">
                <div class="analytics-head">
                  <span style={{ fontSize: '13.5px', fontWeight: 600 }}>Token 构成</span>
                  <span class="section-hint">命中越高越省额度</span>
                </div>
                <TokenBar stats={breakdownTokens} />
                <div class="analytics-buckets">
                  <div class="tok-cell">
                    <span class="tok-label">
                      <span class="legend-swatch" style={{ background: 'var(--tok-cache)' }} />
                      缓存读取
                    </span>
                    <span class="tok-val">{formatTokens(breakdownTokens.cache_read_tokens)}</span>
                  </div>
                  <div class="tok-cell">
                    <span class="tok-label">
                      <span class="legend-swatch" style={{ background: 'var(--tok-in)' }} />
                      输入
                    </span>
                    <span class="tok-val">{formatTokens(breakdownTokens.input_tokens)}</span>
                  </div>
                  <div class="tok-cell">
                    <span class="tok-label">
                      <span class="legend-swatch" style={{ background: 'var(--tok-out)' }} />
                      输出
                    </span>
                    <span class="tok-val">{formatTokens(breakdownTokens.output_tokens)}</span>
                  </div>
                  <div class="tok-cell">
                    <span class="tok-label">
                      <span class="legend-swatch" style={{ background: 'var(--tok-write)' }} />
                      缓存写入
                    </span>
                    <span class="tok-val">{formatTokens(breakdownTokens.cache_creation_tokens)}</span>
                  </div>
                </div>
              </div>

              {/* Right: Multi-Dimension Quota Share (Model / Client / Member) */}
              <div class="analytics-tile">
                <div class="analytics-head">
                  <span style={{ fontSize: '13.5px', fontWeight: 600 }}>计额占比</span>
                  <div class="mini-seg" role="tablist" aria-label="占比维度">
                    {(
                      [
                        ['model', '按模型'],
                        ['client', '按端'],
                        ['member', '按成员'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        class={`mini-seg-btn ${shareDim === id ? 'active' : ''}`}
                        onClick={() => setShareDim(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div class="token-bar" aria-label="计额占比分布">
                  {shareBreakdown.map((item, idx) =>
                    item.pct > 0.3 ? (
                      <div
                        key={item.key}
                        class="token-bar-seg"
                        style={{
                          width: `${item.pct}%`,
                          background: SEG_COLORS[idx % SEG_COLORS.length],
                        }}
                        title={`${item.label} ${item.pct.toFixed(1)}%`}
                      />
                    ) : null,
                  )}
                </div>

                <div class="share-list">
                  {shareBreakdown.map((item, idx) => (
                    <button
                      type="button"
                      key={item.key}
                      class="share-item"
                      disabled={item.isOther}
                      style={item.isOther ? { cursor: 'default' } : undefined}
                      title={item.isOther ? undefined : '点击快速筛选此项'}
                      onClick={() => {
                        if (item.isOther) return;
                        if (shareDim === 'model') {
                          setSelectedModels((cur) => (cur.length === 1 && cur[0] === item.key ? [] : [item.key]));
                        } else if (shareDim === 'client') {
                          setSelectedClients((cur) =>
                            cur.length === 1 && cur[0] === item.key ? [] : [item.key as ClientApp],
                          );
                        } else {
                          setSelectedMembers((cur) => (cur.length === 1 && cur[0] === item.key ? [] : [item.key]));
                        }
                      }}
                    >
                      <span class="share-item-left">
                        <span
                          class="legend-swatch"
                          style={{ background: SEG_COLORS[idx % SEG_COLORS.length] }}
                        />
                        <span class={`share-item-name ${shareDim === 'model' ? 'mono' : ''}`}>
                          {item.label}
                        </span>
                        {item.isCarbon && (
                          <span class="mult-chip" style={{ marginLeft: 0 }}>
                            {multipliers['gemini-4-carbon']}×
                          </span>
                        )}
                      </span>
                      <span class="share-item-right">
                        <span class="share-item-amt">{formatUsd(item.quotaUsd)}</span>
                        <span class="share-item-pct">{item.pct.toFixed(0)}%</span>
                      </span>
                    </button>
                  ))}
                  {shareBreakdown.length === 0 && (
                    <span class="section-hint" style={{ padding: '6px 0' }}>
                      当前筛选条件下暂无记录
                    </span>
                  )}
                </div>
              </div>
            </section>

            <div class="filter-row">
              <div class="segmented" role="tablist" aria-label="按池筛选">
                {(
                  [
                    ['all', '全部池'],
                    ['gemini', 'Gemini'],
                    ['3p', '3P · Claude'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    class={`seg-btn ${breakdownPool === id ? 'active' : ''}`}
                    onClick={() => setBreakdownPool(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div class="filter-dropdowns">
                <MultiSelectDropdown
                  label="成员"
                  options={breakdownMembers}
                  selected={selectedMembers}
                  onChange={setSelectedMembers}
                />
                <MultiSelectDropdown
                  label="模型"
                  options={breakdownModels}
                  selected={selectedModels}
                  onChange={setSelectedModels}
                />
                <MultiSelectDropdown
                  label="客户端"
                  options={[
                    { value: 't3-code', label: 'T3 Code' },
                    { value: 'antigravity-app', label: 'Antigravity App' },
                    { value: 'antigravity-ide', label: 'Antigravity IDE' },
                    { value: 'antigravity-cli', label: 'agy CLI' },
                  ]}
                  selected={selectedClients}
                  onChange={(vals) => setSelectedClients(vals as ClientApp[])}
                />
              </div>
            </div>

            <div class="data-table-wrap">
              <table class="data-table tnum">
                <thead>
                  <tr>
                    <th>成员</th>
                    <th>模型</th>
                    <th>客户端</th>
                    <th class="num" title="AI 发起模型推理调用的总次数">调用次数</th>
                    <th class="num">总 Token</th>
                    <th class="num">缓存命中</th>
                    <th class="num">API 估算</th>
                    <th class="num">计额消耗</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredBreakdown.map((item, idx) => {
                    const rowTok = sumTokens(item);
                    const rowHit = cacheHitPct(item);
                    return (
                      <tr key={idx}>
                        <td style={{ fontWeight: 600 }}>{item.user_id}</td>
                        <td class="mono">
                          {item.model}
                          {item.model.includes('carbon') && (
                            <span class="mult-chip">{multipliers['gemini-4-carbon']}×</span>
                          )}
                        </td>
                        <td style={{ color: 'var(--ink-2)' }}>{CLIENT_LABELS[item.client_app]}</td>
                        <td class="num" style={{ color: 'var(--ink-2)' }}>{item.step_count}</td>
                        <td class="num" title={`输入 ${formatTokens(item.input_tokens)} · 缓存读 ${formatTokens(item.cache_read_tokens)} · 输出 ${formatTokens(item.output_tokens)}`}>
                          {formatTokens(rowTok)}
                        </td>
                        <td class="num" style={{ color: 'var(--ink-2)' }}>
                          {rowHit === null ? '—' : `${rowHit.toFixed(0)}%`}
                        </td>
                        <td class="num" style={{ color: 'var(--ink-2)' }}>${item.api_usd.toFixed(2)}</td>
                        <td class="num" style={{ fontWeight: 650 }}>${item.quota_usd.toFixed(2)}</td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={4}>筛选合计</td>
                    <td class="num">{formatTokens(breakdownTotalTokens)}</td>
                    <td class="num">{breakdownCacheHit === null ? '—' : `${breakdownCacheHit.toFixed(0)}%`}</td>
                    <td class="num">${totalApi.toFixed(2)}</td>
                    <td class="num">${totalQuota.toFixed(2)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {/* Public Transparent Model Pricing & Pool Multipliers (Visible to ALL members) */}
            <section style={{ marginTop: '36px' }}>
              <div class="section-head">
                <div>
                  <h2 class="section-title">计费单价与扣池倍率</h2>
                  <p class="section-hint" style={{ marginTop: '3px' }}>
                    全员公开透明 · 计额消耗 = 公开 API 估算 × 扣池倍率（单位：美元 / 百万 Token）
                  </p>
                </div>
                {isAdmin && (
                  <button
                    class="btn-soft"
                    onClick={() => {
                      switchTab('settings');
                      setSettingsSection('rates');
                    }}
                  >
                    调整倍率
                  </button>
                )}
              </div>

              <div class="data-table-wrap">
                <table class="data-table tnum">
                  <thead>
                    <tr>
                      <th>模型</th>
                      <th>所属池</th>
                      <th class="num">输入</th>
                      <th class="num">缓存读取</th>
                      <th class="num">缓存写入</th>
                      <th class="num">输出</th>
                      <th class="num">扣池倍率</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(publicRates.models).map(([id, rate]) => {
                      const mult = multipliers[id] ?? rate.quota_multiplier;
                      return (
                        <tr key={id}>
                          <td class="mono" style={{ fontWeight: 500 }}>{id}</td>
                          <td>
                            <span class="pool-chip">{rate.pool_id === 'gemini' ? 'Gemini' : '3P'}</span>
                          </td>
                          <td class="num mono" style={{ color: 'var(--ink-2)' }}>${rate.input_per_1m_usd}</td>
                          <td class="num mono" style={{ color: 'var(--ink-2)' }}>${rate.cache_read_per_1m_usd}</td>
                          <td class="num mono" style={{ color: 'var(--ink-2)' }}>${rate.cache_creation_per_1m_usd}</td>
                          <td class="num mono" style={{ color: 'var(--ink-2)' }}>${rate.output_per_1m_usd}</td>
                          <td class="num">
                            {mult > 1 ? (
                              <span class="mult-chip" style={{ marginLeft: 0 }}>{mult}×</span>
                            ) : (
                              <span class="mono" style={{ color: 'var(--ink-2)' }}>{mult}×</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {/* ═══ TAB 3: SETTINGS (ADMIN) ═══ */}
        {tab === 'settings' && (
          <div class="view-stage" key="tab-settings">
            {!isAdmin ? (
              <div class="empty-state">
                <h2 class="section-title">仅管理员可修改组设置</h2>
                <p class="section-hint" style={{ lineHeight: 1.6 }}>
                  你在「{bundle.summary.group_name}」为普通成员，可随时查看总览与 7 天消费明细。
                </p>
                <button
                  class="btn-ink"
                  style={{ marginTop: '6px' }}
                  onClick={() => {
                    const adminGroup = availableGroups.find((g) => g.role === 'admin');
                    if (adminGroup) setGroupId(adminGroup.group_id);
                  }}
                >
                  切回管理员家庭组
                </button>
              </div>
            ) : (
              <div class="settings-layout">
                <aside class="settings-nav">
                  {(
                    [
                      ['members', '成员与邀请'],
                      ['devices', '已连设备'],
                      ['rates', '模型倍率'],
                      ['windows', '周期与通知'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      class={`settings-nav-btn ${settingsSection === id ? 'active' : ''}`}
                      onClick={() => setSettingsSection(id)}
                    >
                      {label}
                    </button>
                  ))}
                </aside>

                <div class="settings-panel">
                  {settingsSection === 'members' && (
                    <>
                      <div class="section-head">
                        <div>
                          <h2 class="section-title">成员与邀请</h2>
                          <p class="section-hint" style={{ marginTop: '3px' }}>
                            「暂停份额」用于成员短期不用时临时将份额分给其余人（保留设备，随时恢复）；「移出」会立即吊销设备与看板链接。
                          </p>
                        </div>
                      </div>

                      {isLive && (
                        <form
                          class="inline-add-bar"
                          onSubmit={async (e) => {
                            e.preventDefault();
                            const uid = newUserId.trim().toLowerCase();
                            const name = newDisplayName.trim() || uid;
                            const weight = Math.max(0, Math.min(1, Number(newWeightPct) / 100));
                            if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(uid)) {
                              notify('成员 ID 需为小写字母/数字开头');
                              return;
                            }
                            try {
                              const res = await hubApi.createMember(groupId, {
                                user_id: uid,
                                display_name: name,
                                role: newRole,
                                status: 'active',
                                share_weight: weight,
                                issue_enroll_code: true,
                                rotate_web_token: true,
                              });
                              setNewUserId('');
                              setNewDisplayName('');
                              if (res.enroll_code) {
                                setIssuedCode({
                                  name,
                                  userId: uid,
                                  code: res.enroll_code,
                                  link: res.web_login_url || window.location.origin,
                                });
                              }
                              notify(`已添加成员 ${name}`);
                              await loadLiveGroup(groupId, bundle.summary.role);
                            } catch (err) {
                              notify(err instanceof Error ? err.message : '添加失败');
                            }
                          }}
                        >
                          <input
                            class="inline-text-input mono"
                            placeholder="成员 ID (如 david)"
                            value={newUserId}
                            onInput={(e) => setNewUserId((e.target as HTMLInputElement).value)}
                          />
                          <input
                            class="inline-text-input"
                            placeholder="显示名 (如 David)"
                            value={newDisplayName}
                            onInput={(e) => setNewDisplayName((e.target as HTMLInputElement).value)}
                          />
                          <select
                            class="clean-select"
                            value={newRole}
                            onChange={(e) => setNewRole((e.target as HTMLSelectElement).value as MemberRole)}
                          >
                            <option value="member">成员</option>
                            <option value="admin">管理员</option>
                          </select>
                          <input
                            type="number"
                            min="0"
                            max="100"
                            class="clean-num tnum"
                            title="份额占比 (%)"
                            value={newWeightPct}
                            onInput={(e) => setNewWeightPct((e.target as HTMLInputElement).value)}
                          />
                          <button type="submit" class="btn-ink">新增成员</button>
                        </form>
                      )}

                      <div class="data-table-wrap">
                        <table class="data-table tnum">
                          <thead>
                            <tr>
                              <th>成员</th>
                              <th>角色</th>
                              <th>状态</th>
                              <th class="num">份额权重</th>
                              <th class="num">接入邀请</th>
                            </tr>
                          </thead>
                          <tbody>
                            {bundle.admin.members.map((m) => {
                              const curSt = isLive ? m.status : (memberStatuses[m.user_id] ?? m.status);
                              return (
                                <tr key={m.user_id}>
                                  <td style={{ fontWeight: 600 }}>{m.display_name}</td>
                                  <td style={{ color: 'var(--ink-2)' }}>{m.role === 'admin' ? '管理员' : '成员'}</td>
                                  <td>
                                    <select
                                      class="clean-select"
                                      value={curSt}
                                      onChange={async (e) => {
                                        const next = (e.target as HTMLSelectElement).value as MemberStatus;
                                        if (isLive) {
                                          try {
                                            await hubApi.patchMember(groupId, m.user_id, { status: next });
                                            await loadLiveGroup(groupId, bundle.summary.role);
                                          } catch (err) {
                                            notify(err instanceof Error ? err.message : '更新状态失败');
                                            return;
                                          }
                                        } else {
                                          setMemberStatuses((p) => ({ ...p, [m.user_id]: next }));
                                        }
                                        notify(
                                          `已将 ${m.display_name} 状态调整为${
                                            next === 'active' ? '正常' : next === 'paused' ? '暂停份额' : '已移出'
                                          }`,
                                        );
                                      }}
                                    >
                                      <option value="active">正常</option>
                                      <option value="paused">暂停份额</option>
                                      <option value="removed">移出并吊销</option>
                                    </select>
                                  </td>
                                  <td class="num">{(m.share_weight * 100).toFixed(1)}%</td>
                                  <td class="num">
                                    <button
                                      class="btn-soft"
                                      onClick={async () => {
                                        if (isLive) {
                                          try {
                                            const res = await hubApi.issueEnrollCode(groupId, m.user_id, true);
                                            setIssuedCode({
                                              name: m.display_name,
                                              userId: m.user_id,
                                              code: res.enroll_code,
                                              link: res.web_login_url || window.location.origin,
                                            });
                                            notify(`已为 ${m.display_name} 生成一次性邀请`);
                                          } catch (err) {
                                            notify(err instanceof Error ? err.message : '生成邀请失败');
                                          }
                                        } else {
                                          const code = `AGY-${m.user_id.toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
                                          setIssuedCode({
                                            name: m.display_name,
                                            userId: m.user_id,
                                            code,
                                            link: `https://family.example.workers.dev/?token=web_${m.user_id}_${Math.random().toString(36).slice(2, 10)}`,
                                          });
                                          notify(`已为 ${m.display_name} 生成一次性邀请`);
                                        }
                                      }}
                                    >
                                      生成邀请
                                    </button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>

                      {issuedCode && (
                        <div class="invite-box">
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <strong style={{ fontSize: '14px' }}>已为 {issuedCode.name} 生成接入凭证</strong>
                            <span class="section-hint">单次核销 · 24 小时有效</span>
                          </div>
                          <div class="copy-row">
                            <span class="copy-code mono">
                              agy-fairshare enroll --hub "{isLive ? window.location.origin : 'https://family.example.workers.dev'}" --group {groupId} --code {issuedCode.code}
                            </span>
                            <button
                              class="btn-ink"
                              onClick={() =>
                                copyText(
                                  `agy-fairshare enroll --hub "${isLive ? window.location.origin : 'https://family.example.workers.dev'}" --group ${groupId} --code ${issuedCode.code}`,
                                  '终端接入命令',
                                )
                              }
                            >
                              复制命令
                            </button>
                          </div>
                          <div class="copy-row">
                            <span class="copy-code mono">{issuedCode.link}</span>
                            <button
                              class="btn-soft"
                              onClick={() => copyText(issuedCode.link, '免密看板链接')}
                            >
                              复制链接
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  )}

                  {settingsSection === 'devices' && (
                    <>
                      <div class="section-head">
                        <div>
                          <h2 class="section-title">已连设备</h2>
                          <p class="section-hint" style={{ marginTop: '3px' }}>
                            吊销设备后，对应客户端会在下次同步时立即停用并清除凭证。
                          </p>
                        </div>
                      </div>
                      <div class="data-table-wrap">
                        <table class="data-table tnum">
                          <thead>
                            <tr>
                              <th>设备</th>
                              <th>归属</th>
                              <th>系统</th>
                              <th>最近同步</th>
                              <th class="num">时钟偏差</th>
                              <th class="num">操作</th>
                            </tr>
                          </thead>
                          <tbody>
                            {bundle.admin.devices.map((d) => {
                              const isRevoked = revokedIds[d.device_id] || d.status === 'revoked';
                              return (
                                <tr key={d.device_id}>
                                  <td class="mono" style={{ fontWeight: 500 }}>{d.device_id}</td>
                                  <td>{d.user_id}</td>
                                  <td style={{ color: 'var(--ink-2)' }}>{d.os}</td>
                                  <td style={{ color: 'var(--ink-2)' }}>{formatAgoShort(d.logs_flushed_until)}</td>
                                  <td class="num mono" style={{ color: 'var(--ink-2)' }}>{d.clock_skew_ms}ms</td>
                                  <td class="num">
                                    {isRevoked ? (
                                      <span style={{ fontSize: '12px', color: 'var(--ink-3)' }}>已吊销</span>
                                    ) : (
                                      <button
                                        class="btn-ghost-danger"
                                        onClick={async () => {
                                          if (isLive) {
                                            try {
                                              await hubApi.revokeDevice(groupId, d.device_id);
                                              await loadLiveGroup(groupId, bundle.summary.role);
                                            } catch (err) {
                                              notify(err instanceof Error ? err.message : '吊销失败');
                                              return;
                                            }
                                          } else {
                                            setRevokedIds((p) => ({ ...p, [d.device_id]: true }));
                                          }
                                          notify(`已吊销 ${d.device_id}`);
                                        }}
                                      >
                                        吊销
                                      </button>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}

                  {settingsSection === 'rates' && (
                    <>
                      <div class="section-head">
                        <div>
                          <h2 class="section-title">模型单价与扣池倍率</h2>
                          <p class="section-hint" style={{ marginTop: '3px' }}>
                            当平台调整特定模型（如 Carbon）的扣额速度时，在此修改倍率即可实时生效。
                          </p>
                        </div>
                      </div>
                      <div class="data-table-wrap">
                        <table class="data-table tnum">
                          <thead>
                            <tr>
                              <th>模型</th>
                              <th>所属池</th>
                              <th class="num">输入 / 输出（每百万 Token）</th>
                              <th class="num">扣池倍率</th>
                            </tr>
                          </thead>
                          <tbody>
                            {Object.entries(bundle.admin.model_rates.models).map(([id, rate]) => (
                              <tr key={id}>
                                <td class="mono" style={{ fontWeight: 500 }}>{id}</td>
                                <td>
                                  <span class="pool-chip">{rate.pool_id === 'gemini' ? 'Gemini' : '3P'}</span>
                                </td>
                                <td class="num mono" style={{ color: 'var(--ink-2)' }}>
                                  ${rate.input_per_1m_usd} / ${rate.output_per_1m_usd}
                                </td>
                                <td class="num">
                                  <input
                                    type="number"
                                    step="0.5"
                                    min="0.5"
                                    max="20"
                                    class="clean-num mono"
                                    value={multipliers[id] ?? rate.quota_multiplier}
                                    onChange={async (e) => {
                                      const v = Number((e.target as HTMLInputElement).value);
                                      if (v > 0) {
                                        setMultipliers((p) => ({ ...p, [id]: v }));
                                        if (isLive) {
                                          try {
                                            const nextRates = {
                                              ...bundle.admin.model_rates,
                                              updated_at: new Date().toISOString().slice(0, 19) + 'Z',
                                              models: {
                                                ...bundle.admin.model_rates.models,
                                                [id]: { ...rate, quota_multiplier: v },
                                              },
                                            };
                                            await hubApi.updateRates(groupId, nextRates);
                                            await loadLiveGroup(groupId, bundle.summary.role);
                                          } catch (err) {
                                            notify(err instanceof Error ? err.message : '更新倍率失败');
                                            return;
                                          }
                                        }
                                        notify(`已将 ${id} 扣池倍率更新为 ${v}×`);
                                      }
                                    }}
                                  />
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}

                  {settingsSection === 'windows' && (
                    <>
                      <div class="section-head">
                        <div>
                          <h2 class="section-title">周期校准与群通知</h2>
                          <p class="section-hint" style={{ marginTop: '3px' }}>
                            遇到官方提前清零时，仅推进记账起算点并保留原重置倒计时。
                          </p>
                        </div>
                        <button
                          class="btn-ink"
                          onClick={async () => {
                            if (isLive) {
                              try {
                                const res = await hubApi.testNotify(groupId);
                                const okCount = res.results.filter((r) => r.ok).length;
                                notify(`通知测试完成：${okCount}/${res.results.length} 个通道发送成功`);
                              } catch (err) {
                                notify(err instanceof Error ? err.message : '发送测试通知失败');
                              }
                            } else {
                              notify('已向群机器人发送一条测试通知');
                            }
                          }}
                        >
                          发送测试通知
                        </button>
                      </div>

                      <div class="window-card-grid">
                        {bundle.admin.windows.map((w) => (
                          <div class="window-admin-tile" key={`${w.pool_id}-${w.window_type}`}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                              <strong style={{ fontSize: '14.5px' }}>
                                {w.pool_id === 'gemini' ? 'Gemini' : '3P'} · {w.window_type === '5h' ? '5 小时' : '7 天'}
                              </strong>
                              <span class="section-hint tnum">满池 {formatUsd(w.cap_usd)}</span>
                            </div>
                            <span class="section-hint">{capSourceText(w.cap_source)}</span>
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '4px' }}>
                              <button
                                class="btn-soft"
                                onClick={async () => {
                                  if (isLive) {
                                    try {
                                      await hubApi.resetWindow(groupId, w.pool_id, w.window_type);
                                      await loadLiveGroup(groupId, bundle.summary.role);
                                    } catch (err) {
                                      notify(err instanceof Error ? err.message : '重置失败');
                                      return;
                                    }
                                  }
                                  notify(`已推进 ${w.pool_id} ${w.window_type} 起算点`);
                                }}
                              >
                                重置起算点
                              </button>
                              <button
                                class="btn-soft"
                                onClick={async () => {
                                  if (isLive) {
                                    try {
                                      await hubApi.recalibrateWindow(groupId, w.pool_id, w.window_type);
                                      await loadLiveGroup(groupId, bundle.summary.role);
                                    } catch (err) {
                                      notify(err instanceof Error ? err.message : '开启校准失败');
                                      return;
                                    }
                                  }
                                  notify(`已开启 ${w.pool_id} ${w.window_type} 新一轮自动校准`);
                                }}
                              >
                                重新校准满池
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── Unobtrusive Bottom Scenario Dock (Demo Mode Only) ────────────── */}
        {!isLive && (
          <div class="demo-dock-wrap">
            {dockOpen ? (
              <div class="demo-dock" role="toolbar" aria-label="演示场景切换">
                <span class="dock-label">演示</span>
                {(Object.keys(DEMO_SCENARIO_LABELS) as DemoScenarioId[]).map((id) => (
                  <button
                    key={id}
                    class={`dock-btn ${scenario === id ? 'active' : ''}`}
                    title={DEMO_SCENARIO_LABELS[id].desc}
                    onClick={() => setScenario(id)}
                  >
                    {DEMO_SCENARIO_LABELS[id].label}
                  </button>
                ))}
                <button
                  class="dock-close"
                  aria-label="收起场景条"
                  onClick={() => setDockOpen(false)}
                >
                  ×
                </button>
              </div>
            ) : (
              <button class="dock-reopen" onClick={() => setDockOpen(true)}>
                切换演示场景
              </button>
            )}
          </div>
        )}
      </main>

      {toast && <div class="toast">{toast}</div>}
    </>
  );
}
