import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  AlertStatus,
  BreakdownResponse,
  ClientApp,
  DashboardResponse,
  ModelRates,
  PoolId,
  RemainingReason,
  TokenStats,
  WindowType,
} from '../types';
import { CLIENT_APP_LABELS, formatTokens, formatUsd, MEMBER_STATUS_LABELS } from '../utils';
import { InfoTip } from './ui';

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
  const denom = t.cache_read_tokens + t.input_tokens;
  if (denom <= 0) return null;
  return (t.cache_read_tokens / denom) * 100;
}

function formatCountdownShort(iso: string | null): string {
  if (!iso) return '尚未启动';
  const diff = new Date(iso).getTime() - Date.now();
  if (diff <= 0) return '即将重置';
  if (diff < 60_000) return '< 1 分钟后重置';
  const mins = Math.floor(diff / 60_000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const remMins = mins % 60;
  if (days > 0) return `${days} 天 ${hours} 小时后重置`;
  if (hours > 0) return `${hours} 小时 ${remMins} 分后重置`;
  return `${remMins} 分钟后重置`;
}

function formatAgoShort(iso: string | null): string {
  if (!iso) return '未同步';
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  return `${Math.floor(hrs / 24)} 天前`;
}

function capSourceText(src: string): string {
  if (src === 'auto_median') return '自动校准';
  if (src === 'admin_override') return '手动设定';
  return '套餐预设';
}

function stateBadge(st: AlertStatus, reason: RemainingReason): { text: string; cls: string; dot: string } {
  if (reason === 'paused_or_zero_weight' || st === 'N_A') {
    return { text: '暂停分配', cls: 'muted', dot: 'dot-muted' };
  }
  if (reason === 'tail_borrow') {
    return { text: '末期共享已开放', cls: 'tail', dot: 'dot-tail' };
  }
  if (st === 'OVER_100' || st === 'OVER_REPEAT') {
    return { text: '已超出个人份额', cls: 'danger', dot: 'dot-danger' };
  }
  if (st === 'WARN_95') {
    return { text: '临近上限', cls: 'danger', dot: 'dot-danger' };
  }
  if (st === 'WARN_80') {
    return { text: '接近个人份额', cls: 'warn', dot: 'dot-warn' };
  }
  if (reason === 'pool_squeezed') {
    return { text: '全池偏紧', cls: 'warn', dot: 'dot-warn' };
  }
  if (reason === 'personal_7d_exhausted') {
    return { text: '本周份额已用完', cls: 'danger', dot: 'dot-danger' };
  }
  return { text: '余量充裕', cls: 'ok', dot: 'dot-ok' };
}

function rowStatusLabel(st: AlertStatus, reason: RemainingReason): { text: string; tone: '' | 'warn' | 'danger' | 'tail' } {
  if (st === 'N_A' || reason === 'paused_or_zero_weight') return { text: '已暂停', tone: '' };
  if (reason === 'tail_borrow') return { text: '末期共享', tone: 'tail' };
  if (st === 'OVER_100' || st === 'OVER_REPEAT') return { text: '已超额', tone: 'danger' };
  if (st === 'WARN_95') return { text: '临近上限', tone: 'danger' };
  if (st === 'WARN_80') return { text: '接近上限', tone: 'warn' };
  if (reason === 'pool_squeezed') return { text: '受全池收紧', tone: 'warn' };
  return { text: '正常', tone: '' };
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
  options: Array<{ value: string; label: string }>;
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const hasFilter = selected.length > 0;
  const summary =
    selected.length === 0
      ? `全部${label}`
      : selected.length === 1
        ? options.find((o) => o.value === selected[0])?.label ?? selected[0]
        : `${label} (${selected.length})`;

  function toggle(val: string) {
    if (selected.includes(val)) {
      onChange(selected.filter((v) => v !== val));
    } else {
      onChange([...selected, val]);
    }
  }

  return (
    <div class="multi-select" ref={wrapRef}>
      <button
        type="button"
        class={`ms-trigger ${hasFilter ? 'has-filter' : ''}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span class="ms-val">{summary}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      {open && (
        <div class="ms-popover">
          <div class="ms-head">
            <span class="popover-heading" style={{ padding: 0 }}>筛选{label}（可多选）</span>
            {hasFilter && (
              <button type="button" class="ms-reset" onClick={() => onChange([])}>
                重置
              </button>
            )}
          </div>
          {options.map((opt) => {
            const checked = selected.includes(opt.value);
            return (
              <button
                key={opt.value}
                type="button"
                class={`ms-option ${checked ? 'checked' : ''}`}
                onClick={() => toggle(opt.value)}
              >
                <span class="ms-check" aria-hidden="true">
                  {checked && (
                    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                      <path d="M2 5.2L4.1 7.3L8 2.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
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

function readDismissed(key: string): boolean {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(key: string) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, '1');
  } catch {
    // ignore storage errors
  }
}

interface OverviewViewProps {
  dashboard: DashboardResponse | null;
  modelRates?: ModelRates | null;
  isOperator: boolean;
  canManageGroup?: boolean;
  activeDeviceCount?: number;
  myActiveDeviceCount?: number | null;
  myGoogleEmail?: string | null;
  onNavigateManageMembers?: () => void;
  onNavigateManageDevices?: () => void;
  onNavigateMyDevices?: () => void;
  onOpenHelp?: () => void;
}

export function OverviewView({
  dashboard,
  modelRates,
  isOperator,
  canManageGroup = isOperator,
  activeDeviceCount,
  myActiveDeviceCount,
  myGoogleEmail,
  onNavigateManageMembers,
  onNavigateManageDevices,
  onNavigateMyDevices,
  onOpenHelp,
}: OverviewViewProps) {
  const [pool, setPool] = useState<PoolId>('gemini');
  const [win, setWin] = useState<WindowType>('5h');
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [dismissedAdminKey, setDismissedAdminKey] = useState<string | null>(null);
  const [dismissedMemberKey, setDismissedMemberKey] = useState<string | null>(null);

  if (!dashboard) {
    return (
      <div class="view-stage">
        <div class="empty-card">
          <h3>正在加载看板数据...</h3>
        </div>
      </div>
    );
  }

  if (dashboard.empty_members || !dashboard.state) {
    return (
      <div class="view-stage">
        <div class="empty-card">
          <h3>该家庭组还没有成员</h3>
          <p>请先在「组设置 → 成员与份额」中添加至少 1 位成员并绑定 Google 邮箱，随后即可查看实时配额总览。</p>
          {canManageGroup && onNavigateManageMembers && (
            <button type="button" class="btn-ink" onClick={onNavigateManageMembers}>
              前往添加成员
            </button>
          )}
        </div>
      </div>
    );
  }

  const state = dashboard.state;
  const activePoolState = state.pools[pool];
  const activeSnap = win === '5h' ? activePoolState.w5h : activePoolState.w7d;
  const activeRows = dashboard.member_rows[pool] ?? [];
  const heroState = stateBadge(activeSnap.status, activeSnap.remaining_reason);
  const myFairUsd = (activeSnap.cap_usd * activeSnap.user_fair_share_pct) / 100;
  const carbonMult = modelRates?.models?.['gemini-4-carbon']?.quota_multiplier ?? 3;
  const onlineMap = new Map(state.members_online.map((m) => [m.user_id, m.logs_flushed_until ?? m.last_seen_at]));
  const perspectiveName =
    state.members_online.find((m) => m.user_id === state.user_id)?.display_name ?? state.user_id;

  const adminDismissKey = `fs_onboard_admin_${state.group_id}`;
  const memberDismissKey = `fs_onboard_member_${state.group_id}`;
  const isAdminDismissed = dismissedAdminKey === adminDismissKey || readDismissed(adminDismissKey);
  const isMemberDismissed = dismissedMemberKey === memberDismissKey || readDismissed(memberDismissKey);
  const total7dUsd =
    (dashboard.member_rows.gemini ?? []).reduce((s, r) => s + (r.w7d.user_quota_usd || 0) + (r.w7d.user_api_usd || 0), 0) +
    (dashboard.member_rows['3p'] ?? []).reduce((s, r) => s + (r.w7d.user_quota_usd || 0) + (r.w7d.user_api_usd || 0), 0);
  const total7dLoggedPct =
    (state.pools.gemini.w7d.logged_group_used_pct || 0) + (state.pools['3p'].w7d.logged_group_used_pct || 0);
  const showAdminZeroState =
    Boolean(canManageGroup) && activeDeviceCount === 0 && total7dUsd === 0 && total7dLoggedPct === 0 && !isAdminDismissed;
  const showMemberZeroState = !canManageGroup && myActiveDeviceCount === 0 && !isMemberDismissed;

  const heroNote =
    activeSnap.remaining_reason === 'paused_or_zero_weight' || activeSnap.status === 'N_A'
      ? '当前成员处于暂停或零权重状态，不参与本周期配额分配。'
      : activeSnap.tail_borrow_open
        ? `7 日末期余量共享已开放，当前可共享全组余量约 ${formatUsd(activeSnap.shared_borrow_usd)}（${formatCountdownShort(activeSnap.reset_at)}）。`
        : activeSnap.user_share_progress_pct !== null
          ? `${pool === 'gemini' ? 'Gemini' : '3P'} ${win} 已用个人份额 ${activeSnap.user_share_progress_pct.toFixed(1)}%（已耗 ${formatUsd(activeSnap.user_quota_usd)}，${formatCountdownShort(activeSnap.reset_at)}）${activeSnap.official_remaining_pct !== null ? ` · 官方全池剩 ${activeSnap.official_remaining_pct.toFixed(1)}%` : ''}`
          : '';

  return (
    <div class="view-stage">
      {showAdminZeroState && (
        <section class="onboard-card" aria-label="快速上手引导">
          <div class="onboard-card-head">
            <div>
              <div class="onboard-card-title">3 步开启家庭组配额协作</div>
              <div class="onboard-card-sub">
                当前尚无活跃设备，完成以下准备即可自动汇总 4 端用量与官方剩余快照。
              </div>
            </div>
            <div class="onboard-card-head-actions">
              {onOpenHelp && (
                <button type="button" class="btn btn-ghost btn-xs" onClick={onOpenHelp}>
                  使用指南
                </button>
              )}
              <button
                type="button"
                class="icon-btn"
                aria-label="收起引导"
                onClick={() => {
                  writeDismissed(adminDismissKey);
                  setDismissedAdminKey(adminDismissKey);
                }}
              >
                ×
              </button>
            </div>
          </div>

          <div class="onboard-steps">
            <div class="onboard-step">
              <span class="onboard-step-num tnum">1</span>
              <div class="onboard-step-body">
                <div class="onboard-step-title">添加成员并分配份额</div>
                <div class="onboard-step-desc">绑定 Google 邮箱并设置均分或自定义占比</div>
              </div>
              {onNavigateManageMembers && (
                <button type="button" class="btn btn-secondary btn-xs" onClick={onNavigateManageMembers}>
                  成员与份额
                </button>
              )}
            </div>

            <div class="onboard-step">
              <span class="onboard-step-num tnum">2</span>
              <div class="onboard-step-body">
                <div class="onboard-step-title">复制专属链接发给家人</div>
                <div class="onboard-step-desc">成员点开即可免密进入看板并自助绑定</div>
              </div>
              {onNavigateManageMembers && (
                <button type="button" class="btn btn-secondary btn-xs" onClick={onNavigateManageMembers}>
                  生成链接
                </button>
              )}
            </div>

            <div class="onboard-step">
              <span class="onboard-step-num tnum">3</span>
              <div class="onboard-step-body">
                <div class="onboard-step-title">绑定首台电脑开启自启</div>
                <div class="onboard-step-desc">按 3 步向导安装 CLI、安装插件并开启守护</div>
              </div>
              {onNavigateManageDevices && (
                <button type="button" class="btn btn-secondary btn-xs" onClick={onNavigateManageDevices}>
                  绑定设备
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      {showMemberZeroState && (
        <div class="onboarding-strip" role="region" aria-label="设备绑定引导">
          <div class="onboarding-strip-main">
            <strong>尚未绑定常用电脑</strong>
            <span class="strip-desc">
              ，绑定后即可自动汇总本机 4 端用量
              {myGoogleEmail ? `（${myGoogleEmail}）` : ''}
            </span>
          </div>
          <div class="onboarding-strip-actions">
            {onNavigateMyDevices && (
              <button type="button" class="btn btn-primary btn-xs" onClick={onNavigateMyDevices}>
                去连接设备
              </button>
            )}
            {onOpenHelp && (
              <button type="button" class="btn btn-secondary btn-xs" onClick={onOpenHelp}>
                使用指南
              </button>
            )}
            <button
              type="button"
              class="icon-btn"
              aria-label="忽略提示"
              onClick={() => {
                writeDismissed(memberDismissKey);
                setDismissedMemberKey(memberDismissKey);
              }}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* Pool Switcher & Meta Row */}
      <div class="toolbar">
        <div class="segmented" role="tablist" aria-label="额度池">
          <button class={`seg-btn ${pool === 'gemini' ? 'active' : ''}`} onClick={() => setPool('gemini')}>
            Gemini 池
            <span class="seg-tag">Carbon {carbonMult}×</span>
          </button>
          <button class={`seg-btn ${pool === '3p' ? 'active' : ''}`} onClick={() => setPool('3p')}>
            3P 池
            <span class="seg-tag">Claude</span>
          </button>
        </div>

        <div class="toolbar-meta tnum">
          <span class="toolbar-cap-meta">
            <span>
              满池基准 <strong>{formatUsd(activeSnap.cap_usd)}</strong>
            </span>
            <span class="pill pill-subtle">{capSourceText(activeSnap.cap_source)}</span>
            <InfoTip
              content="初始使用订阅套餐预设容量；采集到 3 个干净的官方快照样本后，系统会自动锁定中位数（自动校准）；管理员也可在组设置中手动设定。"
              label="满池基准说明"
            />
          </span>
          <span>{formatCountdownShort(activeSnap.reset_at)}</span>
        </div>
      </div>

      {/* Hero Split: Personal Remaining + Shared Pool Composition */}
      <section class="hero-grid">
        {/* Left: Remaining Allowance */}
        <div class="tile">
          <div>
            <div class="tile-eyebrow">
              <span>
                {pool === 'gemini' ? 'Gemini' : '3P'} · {win === '5h' ? '5 小时' : '7 天'}
                {isOperator ? `（${perspectiveName} 视角可用）` : ' · 你还能用'}
              </span>
              <span class={`state-inline st-${heroState.cls}`}>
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

            <p class="hero-note">{heroNote}</p>
          </div>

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

          <div class="pool-stats tnum">
            <div class="stat-cell">
              <span class="stat-label">全组已上报</span>
              <span class="stat-value">{activeSnap.logged_group_used_pct.toFixed(1)}%</span>
            </div>
            <div class="stat-cell">
              <span class="stat-label stat-label-tip">
                <span>未同步差额</span>
                <InfoTip
                  content="官方全池剩余百分比与家庭组已上报消耗之间的差额（可能来自未监控设备、短时预扣或套餐预设误差），绝不会摊派或计入任何已绑定成员的消耗。"
                  label="未同步差额说明"
                />
              </span>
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
            {win === '7d' ? (
              <div class="stat-cell">
                <span class="stat-label">末期余量共享</span>
                <span
                  class="stat-value"
                  style={{ color: activeSnap.tail_borrow_open ? 'var(--tail)' : 'var(--ink-2)' }}
                >
                  {activeSnap.tail_borrow_open ? '已开放' : '未开放'}
                </span>
              </div>
            ) : (
              <div class="stat-cell">
                <span class="stat-label">5h 池上限</span>
                <span class="stat-value">{formatUsd(activeSnap.cap_usd)}</span>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Member Fair-Share Hairline List + Smooth Expandable Token Drawer */}
      <section style={{ marginTop: '34px' }}>
        <div class="section-head">
          <div class="section-title-row">
            <h2 class="section-title">成员公平配额</h2>
            <InfoTip
              content="「已用」按计额金额（quota_usd = 公开单价估算 × 模型倍率，如 Gemini 4 Carbon 为 3×）计入共享池；点击任意成员行可查看 API 估算金额（api_usd）与 4 类 Token 构成。"
              label="计额说明"
            />
          </div>
          <span class="section-hint">点击成员行展开本窗 4 类 Token 构成</span>
        </div>

        <div class="member-list">
          {activeRows.map((row) => {
            const snap = win === '5h' ? row.w5h : row.w7d;
            const isOpen = expandedUserId === row.user_id;
            const isMe = !isOperator && row.user_id === state.user_id;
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
                        {row.member_status !== 'active'
                          ? MEMBER_STATUS_LABELS[row.member_status]
                          : formatAgoShort(flushed)}
                      </span>
                    </div>
                  </div>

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
                      <span>占全池 {snap.user_pool_pct.toFixed(1)}% · 份额 {snap.user_fair_share_pct.toFixed(1)}%</span>
                      <span>
                        {snap.user_share_progress_pct !== null
                          ? `已用个人份额 ${Math.round(snap.user_share_progress_pct)}%`
                          : '不参与分配'}
                      </span>
                    </div>
                  </div>

                  <div class="m-spent tnum">
                    <span class="m-spent-main">已用 {formatUsd(snap.user_quota_usd)}</span>
                    <span class="m-spent-sub">
                      {tokTotal > 0
                        ? `${formatTokens(tokTotal)} tok${hit !== null ? ` · 缓存 ${Math.round(hit)}%` : ''}`
                        : '本窗暂无消耗'}
                    </span>
                  </div>

                  <div class="m-rem tnum">
                    <span class="m-rem-main">剩 {formatUsd(snap.user_remaining_quota_usd)}</span>
                    <span class={`m-rem-status ${st.tone}`}>{st.text}</span>
                  </div>

                  <svg class="m-chevron" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                    <path d="M3.5 5.25L7 8.75L10.5 5.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </button>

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
  );
}

interface BreakdownViewProps {
  breakdown: BreakdownResponse | null;
  memberNames: Record<string, string>;
}

export function BreakdownView({ breakdown, memberNames }: BreakdownViewProps) {
  const [breakdownPool, setBreakdownPool] = useState<'all' | PoolId>('all');
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [selectedClients, setSelectedClients] = useState<ClientApp[]>([]);
  const [shareDim, setShareDim] = useState<'model' | 'client' | 'member'>('model');

  const items = breakdown?.items ?? [];
  const modelRatesMap = breakdown?.model_rates?.models;

  const getModelMultiplier = (model: string): number | null => {
    const m = modelRatesMap?.[model]?.quota_multiplier;
    return typeof m === 'number' && Number.isFinite(m) && m !== 1 ? m : null;
  };

  // All Hooks MUST run unconditionally BEFORE any early return (Rules of Hooks)
  const breakdownMembers = useMemo(
    () =>
      Array.from(new Set(items.map((i) => i.user_id))).map((uid) => ({
        value: uid,
        label: memberNames[uid] || uid,
      })),
    [items, memberNames],
  );

  const breakdownModels = useMemo(
    () =>
      Array.from(new Set(items.map((i) => i.model)))
        .sort()
        .map((m) => ({ value: m, label: m })),
    [items],
  );

  const filteredBreakdown = useMemo(() => {
    return items.filter((item) => {
      if (breakdownPool !== 'all' && item.pool_id !== breakdownPool) return false;
      if (selectedMembers.length > 0 && !selectedMembers.includes(item.user_id)) return false;
      if (selectedModels.length > 0 && !selectedModels.includes(item.model)) return false;
      if (selectedClients.length > 0 && !selectedClients.includes(item.client_app)) return false;
      return true;
    });
  }, [items, breakdownPool, selectedMembers, selectedModels, selectedClients]);

  const { totalQuota, totalApi, multiplierDelta, breakdownTokens, breakdownTotalTokens, breakdownCacheHit } =
    useMemo(() => {
      let q = 0;
      let a = 0;
      const tok: TokenStats = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
      for (const i of filteredBreakdown) {
        q += i.quota_usd;
        a += i.api_usd;
        tok.input_tokens += i.input_tokens;
        tok.cache_read_tokens += i.cache_read_tokens;
        tok.cache_creation_tokens += i.cache_creation_tokens;
        tok.output_tokens += i.output_tokens;
      }
      return {
        totalQuota: q,
        totalApi: a,
        multiplierDelta: q - a,
        breakdownTokens: tok,
        breakdownTotalTokens: sumTokens(tok),
        breakdownCacheHit: cacheHitPct(tok),
      };
    }, [filteredBreakdown]);

  const shareBreakdown = useMemo(() => {
    const map = new Map<string, { label: string; quotaUsd: number; multiplier: number | null }>();
    for (const item of filteredBreakdown) {
      const key =
        shareDim === 'model' ? item.model : shareDim === 'client' ? item.client_app : item.user_id;
      const label =
        shareDim === 'model'
          ? item.model
          : shareDim === 'client'
            ? CLIENT_APP_LABELS[item.client_app] || item.client_app
            : memberNames[item.user_id] || item.user_id;
      const mult = shareDim === 'model' ? getModelMultiplier(item.model) : null;
      const prev = map.get(key) ?? { label, quotaUsd: 0, multiplier: mult };
      prev.quotaUsd += item.quota_usd;
      map.set(key, prev);
    }
    const sorted = Array.from(map.entries())
      .map(([key, v]) => ({ key, ...v }))
      .sort((a, b) => b.quotaUsd - a.quotaUsd);

    const sum = sorted.reduce((acc, s) => acc + s.quotaUsd, 0);
    if (sum <= 0) return [];
    const top = sorted.slice(0, 3).map((s) => ({ ...s, pct: (s.quotaUsd / sum) * 100, isOther: false }));
    if (sorted.length > 3) {
      const restUsd = sorted.slice(3).reduce((acc, s) => acc + s.quotaUsd, 0);
      top.push({
        key: '__other__',
        label: `其余 ${sorted.length - 3} 项`,
        quotaUsd: restUsd,
        pct: (restUsd / sum) * 100,
        multiplier: null,
        isOther: true,
      });
    }
    return top;
  }, [filteredBreakdown, shareDim, memberNames, modelRatesMap]);

  if (!breakdown) {
    return (
      <div class="view-stage">
        <div class="empty-card">
          <h3>正在加载消费明细...</h3>
        </div>
      </div>
    );
  }

  return (
    <div class="view-stage">
      <section class="kpi-strip tnum">
        <div class="kpi-tile">
          <span class="kpi-label">7 天计额消耗</span>
          <span class="kpi-val">{formatUsd(totalQuota)}</span>
          <span class="kpi-sub">
            含倍率差额 {multiplierDelta >= 0 ? `+${formatUsd(multiplierDelta)}` : `-${formatUsd(Math.abs(multiplierDelta))}`}
          </span>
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

      <section class="analytics-grid tnum">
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
                  style={{ width: `${item.pct}%`, background: SEG_COLORS[idx % SEG_COLORS.length] }}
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
                  <span class="legend-swatch" style={{ background: SEG_COLORS[idx % SEG_COLORS.length] }} />
                  <span class={`share-item-name ${shareDim === 'model' ? 'mono' : ''}`}>{item.label}</span>
                  {item.multiplier !== null && (
                    <span class="mult-chip" style={{ marginLeft: 0 }}>
                      {item.multiplier}×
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
              { value: 'antigravity-cli', label: 'Antigravity CLI' },
              { value: 'acp-other', label: '其他客户端' },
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
              <th class="num">调用次数</th>
              <th class="num">总 Token</th>
              <th class="num">缓存命中</th>
              <th class="num">
                <span class="th-with-tip th-with-tip-end">
                  <span>API 估算</span>
                  <InfoTip
                    content="按公开 API 单价直接折算的参考金额（api_usd），未乘模型倍率。"
                    label="API 估算说明"
                    align="right"
                  />
                </span>
              </th>
              <th class="num">
                <span class="th-with-tip th-with-tip-end">
                  <span>计额消耗</span>
                  <InfoTip
                    content="按模型倍率折算后实际计入共享池的金额（quota_usd，例如 Gemini 4 Carbon 按 3× 计入）。"
                    label="计额消耗说明"
                    align="right"
                  />
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            {filteredBreakdown.length === 0 ? (
              <tr>
                <td colSpan={8} style={{ textAlign: 'center', color: 'var(--ink-3)', padding: '28px 0' }}>
                  当前筛选条件下暂无消费记录
                </td>
              </tr>
            ) : (
              filteredBreakdown.map((item) => {
                const rowTok = sumTokens(item);
                const rowHit = cacheHitPct(item);
                const rowMult = getModelMultiplier(item.model);
                const rowKey = `${item.user_id}:${item.pool_id}:${item.client_app}:${item.model}`;
                return (
                  <tr key={rowKey}>
                    <td style={{ fontWeight: 600 }}>{memberNames[item.user_id] || item.user_id}</td>
                    <td class="mono">
                      {item.model}
                      {rowMult !== null && <span class="mult-chip">{rowMult}×</span>}
                    </td>
                    <td style={{ color: 'var(--ink-2)' }}>{CLIENT_APP_LABELS[item.client_app] || item.client_app}</td>
                    <td class="num" style={{ color: 'var(--ink-2)' }}>{item.step_count}</td>
                    <td class="num">{formatTokens(rowTok)}</td>
                    <td class="num" style={{ color: 'var(--ink-2)' }}>
                      {rowHit === null ? '—' : `${rowHit.toFixed(0)}%`}
                    </td>
                    <td class="num" style={{ color: 'var(--ink-2)' }}>${item.api_usd.toFixed(2)}</td>
                    <td class="num" style={{ fontWeight: 650 }}>${item.quota_usd.toFixed(2)}</td>
                  </tr>
                );
              })
            )}
          </tbody>
          {filteredBreakdown.length > 0 && (
            <tfoot>
              <tr>
                <td colSpan={4}>筛选合计</td>
                <td class="num">{formatTokens(breakdownTotalTokens)}</td>
                <td class="num">{breakdownCacheHit === null ? '—' : `${breakdownCacheHit.toFixed(0)}%`}</td>
                <td class="num">${totalApi.toFixed(2)}</td>
                <td class="num">${totalQuota.toFixed(2)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
