import { useMemo, useState } from 'preact/hooks';
import type { BreakdownResponse, ClientApp, DashboardResponse, PoolId } from '../types';
import {
  ALERT_STATUS_META,
  CLIENT_APP_LABELS,
  formatCountdown,
  formatPct,
  formatRelativeTime,
  formatTokens,
  formatUsd,
  MEMBER_STATUS_LABELS,
  stripLeadingEmoji,
} from '../utils';

interface OverviewViewProps {
  dashboard: DashboardResponse | null;
  isOperator: boolean;
  myDeviceCount?: number;
  myGoogleEmail?: string | null;
  onGoConnectDevice: () => void;
  onGoMembers: () => void;
}

export function OverviewView({
  dashboard,
  isOperator,
  myDeviceCount,
  myGoogleEmail,
  onGoConnectDevice,
  onGoMembers,
}: OverviewViewProps) {
  const [pool, setPool] = useState<PoolId>('gemini');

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
          <p>请先添加至少 1 位家庭成员并绑定其 Google 邮箱，随后即可查看配额总览与消耗分布。</p>
          {isOperator && (
            <button type="button" class="btn btn-primary" onClick={onGoMembers}>
              前往添加成员
            </button>
          )}
        </div>
      </div>
    );
  }

  const state = dashboard.state;
  const poolSnap = state.pools[pool];
  const rows = dashboard.member_rows[pool] ?? [];
  const overallMeta = ALERT_STATUS_META[state.status] || ALERT_STATUS_META.OK;
  const showNoDeviceBanner = !isOperator && myDeviceCount === 0;

  return (
    <div class="view-stage">
      {showNoDeviceBanner && (
        <div class="onboarding-strip">
          <div>
            <strong>尚未连接本机设备</strong>
            <span class="strip-desc">
              {myGoogleEmail
                ? ` — 连接后将自动统计 ${myGoogleEmail} 在本组的用量`
                : ' — 连接本机 CLI 后即可自动汇总你的用量'}
            </span>
          </div>
          <button type="button" class="btn btn-primary btn-sm" onClick={onGoConnectDevice}>
            立即连接设备
          </button>
        </div>
      )}

      <div class="page-head">
        <div>
          <div class="status-title-row">
            <h2 class="page-title">{state.group_name} · 配额总览</h2>
            <span class={`pill pill-${overallMeta.tone}`}>{overallMeta.label}</span>
          </div>
          <p class="page-sub">{stripLeadingEmoji(state.advisory_markdown)}</p>
        </div>
        <div class="seg-control">
          <button
            type="button"
            class={`seg-btn${pool === 'gemini' ? ' is-active' : ''}`}
            onClick={() => setPool('gemini')}
          >
            Gemini 池
          </button>
          <button
            type="button"
            class={`seg-btn${pool === '3p' ? ' is-active' : ''}`}
            onClick={() => setPool('3p')}
          >
            Claude / GPT (3P)
          </button>
        </div>
      </div>

      {/* 5h & 7d Summary Cards */}
      <div class="window-grid">
        {[
          { title: '5 小时窗口', w: poolSnap.w5h },
          { title: '7 天窗口', w: poolSnap.w7d },
        ].map(({ title, w }) => {
          const meta = ALERT_STATUS_META[w.status] || ALERT_STATUS_META.OK;
          const groupPct = Math.min(100, Math.max(0, w.logged_group_used_pct));
          const officialUsed =
            w.official_remaining_pct !== null
              ? Math.min(100, Math.max(0, 100 - w.official_remaining_pct))
              : null;
          return (
            <div key={title} class="panel-card metric-card">
              <div class="metric-card-head">
                <span class="metric-label">{title}</span>
                <span class={`pill pill-${meta.tone}`}>{meta.label}</span>
              </div>

              <div class="metric-hero">
                <span class="metric-big tnum">
                  {w.user_share_progress_pct !== null ? formatPct(w.user_share_progress_pct) : '0.0%'}
                </span>
                <span class="metric-hero-sub">个人份额已用</span>
              </div>

              <div class="progress-track">
                <div
                  class={`progress-fill tone-${meta.tone}`}
                  style={{ width: `${Math.min(100, Math.max(0, w.user_share_progress_pct ?? 0))}%` }}
                />
              </div>

              <div class="metric-kv-grid">
                <div>
                  <div class="kv-k">个人已用 / 剩余</div>
                  <div class="kv-v tnum">
                    {formatUsd(w.user_quota_usd)} / {formatUsd(w.user_remaining_quota_usd)}
                  </div>
                </div>
                <div>
                  <div class="kv-k">个人份额占比</div>
                  <div class="kv-v tnum">{formatPct(w.user_fair_share_pct)}</div>
                </div>
                <div>
                  <div class="kv-k">全组池上限 / 已记</div>
                  <div class="kv-v tnum">
                    {formatUsd(w.cap_usd)} · {formatPct(groupPct)}
                  </div>
                </div>
                <div>
                  <div class="kv-k">重置时间</div>
                  <div class="kv-v">{formatCountdown(w.reset_at)}</div>
                </div>
              </div>

              {officialUsed !== null && (
                <div class="metric-footnote">
                  官方池已用约 {formatPct(officialUsed)}（剩余 {formatPct(w.official_remaining_pct)}）
                  {w.tail_borrow_open ? ' · 尾期借用已开放' : ''}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Family Members Usage Breakdown Table */}
      <div class="panel-card">
        <div class="panel-toolbar">
          <h3 class="section-h3">全组成员消耗分布</h3>
          <span class="toolbar-meta">
            最近更新：{formatRelativeTime(state.synced_at)}
          </span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>成员</th>
                <th>状态</th>
                <th class="num">份额占比</th>
                <th class="num">5h 已用 / 进度</th>
                <th class="num">7d 已用 / 进度</th>
                <th class="num">剩余可用</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const isMe = !isOperator && r.user_id === state.user_id;
                const m5 = ALERT_STATUS_META[r.w5h.status] || ALERT_STATUS_META.OK;
                return (
                  <tr key={r.user_id}>
                    <td>
                      <div class="cell-primary">
                        {r.display_name}
                        {isMe && <span class="me-badge">我</span>}
                      </div>
                    </td>
                    <td>
                      <span class={`pill ${r.member_status === 'active' ? 'pill-subtle' : 'pill-muted'}`}>
                        {MEMBER_STATUS_LABELS[r.member_status]}
                      </span>
                    </td>
                    <td class="num tnum">{formatPct(r.w5h.user_fair_share_pct)}</td>
                    <td class="num tnum">
                      <span>{formatUsd(r.w5h.user_quota_usd)}</span>
                      <span class={`inline-pct tone-text-${m5.tone}`}>
                        {' '}
                        ({r.w5h.user_share_progress_pct !== null ? formatPct(r.w5h.user_share_progress_pct) : '0.0%'})
                      </span>
                    </td>
                    <td class="num tnum">
                      <span>{formatUsd(r.w7d.user_quota_usd)}</span>
                      <span class="cell-muted">
                        {' '}
                        ({r.w7d.user_share_progress_pct !== null ? formatPct(r.w7d.user_share_progress_pct) : '0.0%'})
                      </span>
                    </td>
                    <td class="num tnum">{formatUsd(r.w5h.user_remaining_quota_usd)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

interface BreakdownViewProps {
  breakdown: BreakdownResponse | null;
  memberNames: Record<string, string>;
}

export function BreakdownView({ breakdown, memberNames }: BreakdownViewProps) {
  const [poolFilter, setPoolFilter] = useState<'all' | PoolId>('all');
  const [memberFilter, setMemberFilter] = useState<string>('all');
  const [clientFilter, setClientFilter] = useState<string>('all');

  if (!breakdown) {
    return (
      <div class="view-stage">
        <div class="empty-card">
          <h3>正在加载消费明细...</h3>
        </div>
      </div>
    );
  }

  const uniqueMembers = useMemo(
    () => Array.from(new Set(breakdown.items.map((i) => i.user_id))),
    [breakdown.items],
  );
  const uniqueClients = useMemo(
    () => Array.from(new Set(breakdown.items.map((i) => i.client_app))),
    [breakdown.items],
  );

  const filtered = useMemo(() => {
    return breakdown.items.filter((item) => {
      if (poolFilter !== 'all' && item.pool_id !== poolFilter) return false;
      if (memberFilter !== 'all' && item.user_id !== memberFilter) return false;
      if (clientFilter !== 'all' && item.client_app !== clientFilter) return false;
      return true;
    });
  }, [breakdown.items, poolFilter, memberFilter, clientFilter]);

  const totals = useMemo(() => {
    let apiUsd = 0;
    let quotaUsd = 0;
    let steps = 0;
    let tokens = 0;
    for (const i of filtered) {
      apiUsd += i.api_usd;
      quotaUsd += i.quota_usd;
      steps += i.step_count;
      tokens += i.input_tokens + i.cache_read_tokens + i.cache_creation_tokens + i.output_tokens;
    }
    return { apiUsd, quotaUsd, steps, tokens };
  }, [filtered]);

  return (
    <div class="view-stage">
      <div class="page-head">
        <div>
          <h2 class="page-title">消费明细</h2>
          <p class="page-sub">按成员、客户端与模型统计近 7 天真实调用次数、Token 与计额消耗。</p>
        </div>

        <div class="filter-bar">
          <select
            class="compact-select"
            value={poolFilter}
            onChange={(e) => setPoolFilter((e.target as HTMLSelectElement).value as 'all' | PoolId)}
          >
            <option value="all">全部模型池</option>
            <option value="gemini">Gemini</option>
            <option value="3p">Claude / GPT (3P)</option>
          </select>
          <select
            class="compact-select"
            value={memberFilter}
            onChange={(e) => setMemberFilter((e.target as HTMLSelectElement).value)}
          >
            <option value="all">全部成员</option>
            {uniqueMembers.map((uid) => (
              <option key={uid} value={uid}>
                {memberNames[uid] || uid}
              </option>
            ))}
          </select>
          <select
            class="compact-select"
            value={clientFilter}
            onChange={(e) => setClientFilter((e.target as HTMLSelectElement).value)}
          >
            <option value="all">全部客户端</option>
            {uniqueClients.map((app) => (
              <option key={app} value={app}>
                {CLIENT_APP_LABELS[app as ClientApp] || app}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div class="summary-strip-grid">
        <div class="panel-card stat-mini">
          <div class="kv-k">计额消耗 (Quota USD)</div>
          <div class="stat-mini-val tnum">{formatUsd(totals.quotaUsd)}</div>
        </div>
        <div class="panel-card stat-mini">
          <div class="kv-k">官方 API 等值 (API USD)</div>
          <div class="stat-mini-val tnum">{formatUsd(totals.apiUsd)}</div>
        </div>
        <div class="panel-card stat-mini">
          <div class="kv-k">总 Token 量</div>
          <div class="stat-mini-val tnum">{formatTokens(totals.tokens)}</div>
        </div>
        <div class="panel-card stat-mini">
          <div class="kv-k">有效调用步数</div>
          <div class="stat-mini-val tnum">{totals.steps}</div>
        </div>
      </div>

      <div class="panel-card">
        {filtered.length === 0 ? (
          <div class="empty-inline">
            <p>当前筛选条件下暂无消费记录。</p>
          </div>
        ) : (
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>成员</th>
                  <th>客户端</th>
                  <th>模型</th>
                  <th class="num">调用次数</th>
                  <th class="num">输入 / 缓存读</th>
                  <th class="num">输出</th>
                  <th class="num">API $</th>
                  <th class="num">计额 $</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((item, idx) => (
                  <tr key={`${item.user_id}-${item.client_app}-${item.model}-${idx}`}>
                    <td>{memberNames[item.user_id] || item.user_id}</td>
                    <td>{CLIENT_APP_LABELS[item.client_app] || item.client_app}</td>
                    <td class="mono">{item.model}</td>
                    <td class="num tnum">{item.step_count}</td>
                    <td class="num tnum">
                      {formatTokens(item.input_tokens)} / {formatTokens(item.cache_read_tokens)}
                    </td>
                    <td class="num tnum">{formatTokens(item.output_tokens)}</td>
                    <td class="num tnum">{formatUsd(item.api_usd)}</td>
                    <td class="num tnum">
                      <strong>{formatUsd(item.quota_usd)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
