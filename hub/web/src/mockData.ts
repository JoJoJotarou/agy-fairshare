import type {
  AdminOverview,
  BreakdownResponse,
  FamilyMemberPoolRow,
  GroupSummary,
  LocalStateCache,
  PoolId,
  TokenStats,
} from './types';

function synthTokens(apiUsd: number, is3p = false, cacheRatio = 0.82): TokenStats {
  if (apiUsd <= 0) {
    return { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
  }
  const outRate = 16.0;
  const inRate = 3.2;
  const cacheReadRate = 0.16;
  const cacheWriteRate = is3p ? 4.0 : 3.2;
  const output_tokens = Math.round(((apiUsd * 0.44) / outRate) * 1_000_000);
  const input_tokens = Math.round(((apiUsd * 0.30) / inRate) * 1_000_000);
  const cache_creation_tokens = is3p
    ? Math.round(((apiUsd * 0.08) / cacheWriteRate) * 1_000_000)
    : Math.round(((apiUsd * 0.04) / cacheWriteRate) * 1_000_000);
  const cache_read_tokens = Math.round(((apiUsd * (0.18 + (cacheRatio - 0.8) * 0.3)) / cacheReadRate) * 1_000_000);
  return { input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens };
}

function attachTokens(rows: FamilyMemberPoolRow[], is3p = false): FamilyMemberPoolRow[] {
  const ratios = [0.84, 0.79, 0.86, 0.75];
  return rows.map((r, idx) => ({
    ...r,
    w5h: { ...r.w5h, tokens: r.w5h.tokens ?? synthTokens(r.w5h.user_api_usd, is3p, ratios[idx % ratios.length]) },
    w7d: { ...r.w7d, tokens: r.w7d.tokens ?? synthTokens(r.w7d.user_api_usd, is3p, ratios[idx % ratios.length]) },
  }));
}

export type DemoScenarioId = 'normal' | 'squeezed' | 'exhausted' | 'tail_borrow';

export interface DemoGroupBundle {
  summary: GroupSummary;
  state: LocalStateCache;
  memberRows: Record<PoolId, FamilyMemberPoolRow[]>;
  breakdown: BreakdownResponse;
  admin: AdminOverview;
}

const DEFAULT_MODEL_RATES = {
  schema_version: '2.0.0',
  updated_at: '2026-12-07T00:00:00Z',
  effort_suffix_regex: '-(extra-low|low|medium|high|xhigh|max|tiered|control|thinking|trial|n|r)$',
  ignored_patterns: ['*byom*'],
  fallback_rate: {
    pool_id: 'gemini' as const,
    input_per_1m_usd: 2.0,
    cache_read_per_1m_usd: 0.1,
    cache_creation_per_1m_usd: 2.0,
    output_per_1m_usd: 10.0,
    quota_multiplier: 1.0,
  },
  aliases: {
    'antigravity-default': 'gemini-4-neon',
    'gemini-pro-orchestrator-neon': 'gemini-4-neon',
    'gemini-pro-orchestrator-argon': 'gemini-4-argon',
    'gemini-pro-orchestrator': 'gemini-4-carbon',
  },
  models: {
    'gemini-4-neon': {
      pool_id: 'gemini' as const,
      input_per_1m_usd: 3.0,
      cache_read_per_1m_usd: 0.15,
      cache_creation_per_1m_usd: 3.0,
      output_per_1m_usd: 15.0,
      quota_multiplier: 1.0,
    },
    'gemini-4-carbon': {
      pool_id: 'gemini' as const,
      input_per_1m_usd: 4.0,
      cache_read_per_1m_usd: 0.2,
      cache_creation_per_1m_usd: 4.0,
      output_per_1m_usd: 20.0,
      quota_multiplier: 3.0,
    },
    'gemini-4-hydrogen': {
      pool_id: 'gemini' as const,
      input_per_1m_usd: 1.5,
      cache_read_per_1m_usd: 0.075,
      cache_creation_per_1m_usd: 1.5,
      output_per_1m_usd: 7.5,
      quota_multiplier: 1.0,
    },
    'gemini-4-argon': {
      pool_id: 'gemini' as const,
      input_per_1m_usd: 4.0,
      cache_read_per_1m_usd: 0.2,
      cache_creation_per_1m_usd: 4.0,
      output_per_1m_usd: 20.0,
      quota_multiplier: 1.0,
    },
    'claude-opus-5-5': {
      pool_id: '3p' as const,
      input_per_1m_usd: 4.0,
      cache_read_per_1m_usd: 0.2,
      cache_creation_per_1m_usd: 5.0,
      output_per_1m_usd: 20.0,
      quota_multiplier: 1.0,
    },
    'claude-sonnet-5-5': {
      pool_id: '3p' as const,
      input_per_1m_usd: 2.0,
      cache_read_per_1m_usd: 0.1,
      cache_creation_per_1m_usd: 2.5,
      output_per_1m_usd: 10.0,
      quota_multiplier: 1.0,
    },
  },
};

export const DEMO_GROUPS: GroupSummary[] = [
  {
    group_id: 'home-ultra',
    group_name: '主家庭组',
    plan_tier: 'ultra_20x',
    member_count: 3,
    role: 'admin',
  },
  {
    group_id: 'friends-pro',
    group_name: '朋友拼车组',
    plan_tier: 'pro_1x',
    member_count: 4,
    role: 'member',
  },
];

export const DEMO_SCENARIO_LABELS: Record<DemoScenarioId, { label: string; desc: string }> = {
  normal: {
    label: '正常预警',
    desc: '个人 5 小时份额达 84% 提前提醒',
  },
  squeezed: {
    label: '全池受挤',
    desc: '个人仅用 40%，受离线差额挤压但不误报超额',
  },
  exhausted: {
    label: '7 天耗尽',
    desc: 'Bob 周额度达 109% 退出本轮 5h，让给其余成员',
  },
  tail_borrow: {
    label: '尾期借用',
    desc: '重置前最后 1 小时开放全组共享余量',
  },
};

export function buildDemoBundle(groupId: string, scenario: DemoScenarioId): DemoGroupBundle {
  const isPro = groupId === 'friends-pro';
  const nowIso = new Date().toISOString().slice(0, 19) + 'Z';
  const reset5hIso = new Date(Date.now() + (scenario === 'tail_borrow' ? 42 : 157) * 60_000)
    .toISOString()
    .slice(0, 19) + 'Z';
  const reset7dIso = new Date(Date.now() + 106 * 3600_000).toISOString().slice(0, 19) + 'Z';
  const validUntilIso = new Date(Date.now() + 5 * 60_000).toISOString().slice(0, 19) + 'Z';

  if (isPro) {
    // 4-member Pro 1x group (Gemini 5h=$30 / 7d=$120; 3P 5h=$6 / 7d=$12)
    const cap5 = 30;
    const cap7 = 120;
    const w5Base = {
      idle: false,
      cap_usd: cap5,
      cap_source: 'auto_median' as const,
      official_remaining_pct: 52.4,
      logged_group_used_pct: 46.7,
      unexplained_pct: 0.9,
      tail_borrow_open: scenario === 'tail_borrow',
      shared_borrow_usd: scenario === 'tail_borrow' ? 15.72 : 0,
      reset_at: reset5hIso,
      observed_at: nowIso,
    };
    const w7Base = {
      idle: false,
      cap_usd: cap7,
      cap_source: 'auto_median' as const,
      official_remaining_pct: 61.5,
      logged_group_used_pct: 37.5,
      unexplained_pct: 1.0,
      tail_borrow_open: false,
      shared_borrow_usd: 0,
      reset_at: reset7dIso,
      observed_at: nowIso,
    };

    const gRows: FamilyMemberPoolRow[] = [
      {
        user_id: 'alice',
        display_name: 'Alice',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 3.1,
          user_quota_usd: 5.5,
          user_pool_pct: 18.3,
          user_fair_share_pct: 25.0,
          user_share_progress_pct: 73.3,
          user_remaining_quota_usd: 2.0,
          remaining_reason: scenario === 'tail_borrow' ? 'tail_borrow' : 'normal',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 11.4,
          user_quota_usd: 18.0,
          user_pool_pct: 15.0,
          user_fair_share_pct: 25.0,
          user_share_progress_pct: 60.0,
          user_remaining_quota_usd: 12.0,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
      {
        user_id: 'dave',
        display_name: 'Dave',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 4.5,
          user_quota_usd: 6.5,
          user_pool_pct: 21.7,
          user_fair_share_pct: 25.0,
          user_share_progress_pct: 86.7,
          user_remaining_quota_usd: 1.0,
          remaining_reason: 'normal',
          status: scenario === 'tail_borrow' ? 'OK' : 'WARN_80',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 13.0,
          user_quota_usd: 16.5,
          user_pool_pct: 13.8,
          user_fair_share_pct: 25.0,
          user_share_progress_pct: 55.0,
          user_remaining_quota_usd: 13.5,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
      {
        user_id: 'eve',
        display_name: 'Eve',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 2.0,
          user_quota_usd: 2.0,
          user_pool_pct: 6.7,
          user_fair_share_pct: 25.0,
          user_share_progress_pct: 26.7,
          user_remaining_quota_usd: 5.5,
          remaining_reason: 'normal',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 10.5,
          user_quota_usd: 10.5,
          user_pool_pct: 8.8,
          user_fair_share_pct: 25.0,
          user_share_progress_pct: 35.0,
          user_remaining_quota_usd: 19.5,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
      {
        user_id: 'frank',
        display_name: 'Frank',
        member_status: 'paused',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 0,
          user_quota_usd: 0,
          user_pool_pct: 0,
          user_fair_share_pct: 0,
          user_share_progress_pct: null,
          user_remaining_quota_usd: 0,
          remaining_reason: 'paused_or_zero_weight',
          status: 'N_A',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 0,
          user_quota_usd: 0,
          user_pool_pct: 0,
          user_fair_share_pct: 0,
          user_share_progress_pct: null,
          user_remaining_quota_usd: 0,
          remaining_reason: 'paused_or_zero_weight',
          status: 'N_A',
        },
      },
    ];

    const p3Idle = {
      idle: true,
      cap_usd: 6,
      cap_source: 'preset' as const,
      official_remaining_pct: 100,
      logged_group_used_pct: 0,
      unexplained_pct: 0,
      tail_borrow_open: false,
      shared_borrow_usd: 0,
      reset_at: null,
      observed_at: nowIso,
      user_api_usd: 0,
      user_quota_usd: 0,
      user_pool_pct: 0,
      user_fair_share_pct: 25,
      user_share_progress_pct: 0,
      user_remaining_quota_usd: 1.5,
      remaining_reason: 'normal' as const,
      status: 'OK' as const,
    };

    const gRowsWithTokens = attachTokens(gRows, false);
    const p3RowsPro = attachTokens(
      gRows.map((r) => ({
        ...r,
        w5h: r.member_status === 'paused' ? { ...p3Idle, user_fair_share_pct: 0, user_share_progress_pct: null, user_remaining_quota_usd: 0, remaining_reason: 'paused_or_zero_weight', status: 'N_A' } : p3Idle,
        w7d: r.member_status === 'paused' ? { ...p3Idle, cap_usd: 12, user_fair_share_pct: 0, user_share_progress_pct: null, user_remaining_quota_usd: 0, remaining_reason: 'paused_or_zero_weight', status: 'N_A' } : { ...p3Idle, cap_usd: 12, user_remaining_quota_usd: 3 },
      })),
      true,
    );

    return {
      summary: DEMO_GROUPS[1],
      state: {
        schema_version: '2.0.0',
        group_id: 'friends-pro',
        group_name: '朋友拼车组',
        state_version: 18,
        synced_at: nowIso,
        valid_until: validUntilIso,
        user_id: 'alice',
        status: 'OK',
        advisory_markdown: '本轮 5 小时个人份额已用 73.3%，余量充裕，全池尚余 52.4%。',
        members_online: [
          { user_id: 'alice', display_name: 'Alice', status: 'active', last_seen_at: nowIso, logs_flushed_until: nowIso },
          { user_id: 'dave', display_name: 'Dave', status: 'active', last_seen_at: nowIso, logs_flushed_until: nowIso },
          { user_id: 'eve', display_name: 'Eve', status: 'active', last_seen_at: nowIso, logs_flushed_until: nowIso },
          { user_id: 'frank', display_name: 'Frank', status: 'paused', last_seen_at: null, logs_flushed_until: null },
        ],
        pools: {
          gemini: { w5h: gRowsWithTokens[0].w5h, w7d: gRowsWithTokens[0].w7d, member_7d_exhausted: false },
          '3p': { w5h: p3RowsPro[0].w5h, w7d: p3RowsPro[0].w7d, member_7d_exhausted: false },
        },
      },
      memberRows: {
        gemini: gRowsWithTokens,
        '3p': p3RowsPro,
      },
      breakdown: {
        group_id: 'friends-pro',
        computed_at: nowIso,
        valid_until: validUntilIso,
        model_rates: DEFAULT_MODEL_RATES,
        items: [
          { user_id: 'alice', pool_id: 'gemini', client_app: 't3-code', model: 'gemini-4-carbon', step_count: 14, input_tokens: 245_000, cache_read_tokens: 2_840_000, cache_creation_tokens: 48_000, output_tokens: 78_000, api_usd: 3.3, quota_usd: 9.9, unpriced_count: 0 },
          { user_id: 'alice', pool_id: 'gemini', client_app: 'antigravity-cli', model: 'gemini-4-neon', step_count: 42, input_tokens: 820_000, cache_read_tokens: 9_120_000, cache_creation_tokens: 110_000, output_tokens: 262_000, api_usd: 8.1, quota_usd: 8.1, unpriced_count: 0 },
          { user_id: 'dave', pool_id: 'gemini', client_app: 'antigravity-app', model: 'gemini-4-neon', step_count: 68, input_tokens: 1_340_000, cache_read_tokens: 14_200_000, cache_creation_tokens: 190_000, output_tokens: 418_000, api_usd: 13.0, quota_usd: 16.5, unpriced_count: 0 },
          { user_id: 'eve', pool_id: 'gemini', client_app: 'antigravity-ide', model: 'gemini-4-hydrogen', step_count: 95, input_tokens: 2_180_000, cache_read_tokens: 24_600_000, cache_creation_tokens: 260_000, output_tokens: 665_000, api_usd: 10.5, quota_usd: 10.5, unpriced_count: 0 },
        ],
      },
      admin: {
        members: [
          { user_id: 'dave', display_name: 'Dave', role: 'admin', status: 'active', share_weight: 0.3333, joined_at: '2026-12-01T00:00:00Z' },
          { user_id: 'alice', display_name: 'Alice', role: 'member', status: 'active', share_weight: 0.3333, joined_at: '2026-12-01T00:00:00Z' },
          { user_id: 'eve', display_name: 'Eve', role: 'member', status: 'active', share_weight: 0.3334, joined_at: '2026-12-02T00:00:00Z' },
          { user_id: 'frank', display_name: 'Frank', role: 'member', status: 'paused', share_weight: 0, joined_at: '2026-12-02T00:00:00Z' },
        ],
        devices: [
          { device_id: 'alice-mbp', user_id: 'alice', status: 'active', os: 'macos', agent_version: '0.1.0', enrolled_at: '2026-12-01T08:00:00Z', last_seen_at: nowIso, logs_flushed_until: nowIso, clock_skew_ms: 12 },
          { device_id: 'dave-win', user_id: 'dave', status: 'active', os: 'windows', agent_version: '0.1.0', enrolled_at: '2026-12-01T09:00:00Z', last_seen_at: nowIso, logs_flushed_until: nowIso, clock_skew_ms: -48 },
        ],
        windows: [
          { pool_id: 'gemini', window_type: '5h', cap_usd: 30, cap_source: 'auto_median', remaining_pct: 52.4, reset_at: reset5hIso, accounting_started_at: null, source: 't3_cache', observed_at: nowIso },
          { pool_id: 'gemini', window_type: '7d', cap_usd: 120, cap_source: 'auto_median', remaining_pct: 61.5, reset_at: reset7dIso, accounting_started_at: null, source: 't3_cache', observed_at: nowIso },
          { pool_id: '3p', window_type: '5h', cap_usd: 6, cap_source: 'preset', remaining_pct: 100, reset_at: null, accounting_started_at: null, source: 't3_cache', observed_at: nowIso },
          { pool_id: '3p', window_type: '7d', cap_usd: 12, cap_source: 'preset', remaining_pct: 100, reset_at: null, accounting_started_at: null, source: 't3_cache', observed_at: nowIso },
        ],
        group_config: {
          schema_version: '2.0.0',
          group_name: '朋友拼车组（Pro 1×）',
          group_timezone: 'Asia/Shanghai',
          plan_tier: 'pro_1x',
          fairness: {
            tail_5h_minutes: 60,
            tail_7d_hours: 24,
            pool_low_pct: 20,
            warn_pct: 80,
            near_limit_pct: 95,
            overspend_step_pct: 3,
            overspend_repeat_minutes: 10,
            state_cache_seconds: 300,
          },
          calibration: {
            auto_median_samples: 3,
            min_drop_pct: 2.0,
            quiet_margin_seconds: 120,
            redrift_threshold_pct: 25.0,
          },
          retention_days: 30,
          notifiers: {
            wecom_webhook: { enabled: true, webhook_url_env: 'WECOM_WEBHOOK_URL' },
          },
        },
        model_rates: DEFAULT_MODEL_RATES,
      },
    };
  }

  // Primary Group: Home Ultra 20x (Gemini 5h=$600 / 7d=$2400; 3P 5h=$50 / 7d=$100)
  const cap5 = 600;
  const cap7 = 2400;

  let gRows: FamilyMemberPoolRow[];
  let advisory = '';
  let overallStatus: LocalStateCache['status'] = 'WARN_80';

  if (scenario === 'squeezed') {
    const w5Base = {
      idle: false,
      cap_usd: cap5,
      cap_source: 'auto_median' as const,
      official_remaining_pct: 10.0,
      logged_group_used_pct: 18.3,
      unexplained_pct: 71.7,
      tail_borrow_open: false,
      shared_borrow_usd: 0,
      reset_at: reset5hIso,
      observed_at: nowIso,
    };
    const w7Base = {
      idle: false,
      cap_usd: cap7,
      cap_source: 'auto_median' as const,
      official_remaining_pct: 58.0,
      logged_group_used_pct: 24.0,
      unexplained_pct: 18.0,
      tail_borrow_open: false,
      shared_borrow_usd: 0,
      reset_at: reset7dIso,
      observed_at: nowIso,
    };
    gRows = [
      {
        user_id: 'alice',
        display_name: 'Alice',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 40,
          user_quota_usd: 80,
          user_pool_pct: 13.3,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 40.0,
          user_remaining_quota_usd: 0,
          remaining_reason: 'pool_squeezed',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 150,
          user_quota_usd: 320,
          user_pool_pct: 13.3,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 40.0,
          user_remaining_quota_usd: 420,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
      {
        user_id: 'bob',
        display_name: 'Bob',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 30,
          user_quota_usd: 30,
          user_pool_pct: 5.0,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 15.0,
          user_remaining_quota_usd: 15,
          remaining_reason: 'normal',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 180,
          user_quota_usd: 200,
          user_pool_pct: 8.3,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 25.0,
          user_remaining_quota_usd: 480,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
      {
        user_id: 'carol',
        display_name: 'Carol',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 0,
          user_quota_usd: 0,
          user_pool_pct: 0,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 0,
          user_remaining_quota_usd: 45,
          remaining_reason: 'normal',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 56,
          user_quota_usd: 56,
          user_pool_pct: 2.3,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 7.0,
          user_remaining_quota_usd: 492,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
    ];
    overallStatus = 'OK';
    advisory = '你仅用掉个人份额的 40%（未超额），但全池官方余量仅剩 10%，疑似有离线设备尚未同步。';
  } else if (scenario === 'exhausted') {
    const w5Base = {
      idle: false,
      cap_usd: cap5,
      cap_source: 'auto_median' as const,
      official_remaining_pct: 80.0,
      logged_group_used_pct: 20.0,
      unexplained_pct: 0.0,
      tail_borrow_open: false,
      shared_borrow_usd: 0,
      reset_at: reset5hIso,
      observed_at: nowIso,
    };
    const w7Base = {
      idle: false,
      cap_usd: cap7,
      cap_source: 'auto_median' as const,
      official_remaining_pct: 42.5,
      logged_group_used_pct: 57.5,
      unexplained_pct: 0.0,
      tail_borrow_open: false,
      shared_borrow_usd: 0,
      reset_at: reset7dIso,
      observed_at: nowIso,
    };
    gRows = [
      {
        user_id: 'alice',
        display_name: 'Alice',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 48,
          user_quota_usd: 90,
          user_pool_pct: 15.0,
          user_fair_share_pct: 50.0,
          user_share_progress_pct: 45.0,
          user_remaining_quota_usd: 210,
          remaining_reason: 'normal',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 190,
          user_quota_usd: 310,
          user_pool_pct: 12.9,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 38.8,
          user_remaining_quota_usd: 455,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
      {
        user_id: 'bob',
        display_name: 'Bob',
        member_status: 'active',
        member_7d_exhausted: true,
        w5h: {
          ...w5Base,
          user_api_usd: 10,
          user_quota_usd: 30,
          user_pool_pct: 5.0,
          user_fair_share_pct: 0,
          user_share_progress_pct: 15.0,
          user_remaining_quota_usd: 0,
          remaining_reason: 'personal_7d_exhausted',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 340,
          user_quota_usd: 872,
          user_pool_pct: 36.3,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 109.0,
          user_remaining_quota_usd: 0,
          remaining_reason: 'personal_7d_exhausted',
          status: 'OVER_REPEAT',
        },
      },
      {
        user_id: 'carol',
        display_name: 'Carol',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 0,
          user_quota_usd: 0,
          user_pool_pct: 0,
          user_fair_share_pct: 50.0,
          user_share_progress_pct: 0,
          user_remaining_quota_usd: 270,
          remaining_reason: 'normal',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 198,
          user_quota_usd: 198,
          user_pool_pct: 8.3,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 24.8,
          user_remaining_quota_usd: 565,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
    ];
    overallStatus = 'OK';
    advisory = 'Bob 本周 7 天份额已用 109% 并退出本轮 5 小时池，剩余额度已自动平分给你与 Carol。';
  } else {
    const isTail = scenario === 'tail_borrow';
    const w5Base = {
      idle: false,
      cap_usd: cap5,
      cap_source: 'auto_median' as const,
      official_remaining_pct: 64.0,
      logged_group_used_pct: 36.0,
      unexplained_pct: 0.0,
      tail_borrow_open: isTail,
      shared_borrow_usd: isTail ? 384.0 : 0.0,
      reset_at: reset5hIso,
      observed_at: nowIso,
    };
    const w7Base = {
      idle: false,
      cap_usd: cap7,
      cap_source: 'auto_median' as const,
      official_remaining_pct: 62.0,
      logged_group_used_pct: 37.0,
      unexplained_pct: 1.0,
      tail_borrow_open: false,
      shared_borrow_usd: 0,
      reset_at: reset7dIso,
      observed_at: nowIso,
    };
    gRows = [
      {
        user_id: 'alice',
        display_name: 'Alice',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 86,
          user_quota_usd: 168,
          user_pool_pct: 28.0,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 84.0,
          user_remaining_quota_usd: isTail ? 32 : 32,
          remaining_reason: isTail ? 'tail_borrow' : 'normal',
          status: isTail ? 'OK' : 'WARN_80',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 224,
          user_quota_usd: 440,
          user_pool_pct: 18.3,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 55.0,
          user_remaining_quota_usd: 352,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
      {
        user_id: 'bob',
        display_name: 'Bob',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 48,
          user_quota_usd: 48,
          user_pool_pct: 8.0,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 24.0,
          user_remaining_quota_usd: 152,
          remaining_reason: isTail ? 'tail_borrow' : 'normal',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 280,
          user_quota_usd: 280,
          user_pool_pct: 11.7,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 35.0,
          user_remaining_quota_usd: 512,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
      {
        user_id: 'carol',
        display_name: 'Carol',
        member_status: 'active',
        member_7d_exhausted: false,
        w5h: {
          ...w5Base,
          user_api_usd: 0,
          user_quota_usd: 0,
          user_pool_pct: 0,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 0,
          user_remaining_quota_usd: 200,
          remaining_reason: isTail ? 'tail_borrow' : 'normal',
          status: 'OK',
        },
        w7d: {
          ...w7Base,
          user_api_usd: 168,
          user_quota_usd: 168,
          user_pool_pct: 7.0,
          user_fair_share_pct: 33.33,
          user_share_progress_pct: 21.0,
          user_remaining_quota_usd: 624,
          remaining_reason: 'normal',
          status: 'OK',
        },
      },
    ];
    overallStatus = isTail ? 'OK' : 'WARN_80';
    advisory = isTail
      ? '距离 5 小时重置不到 1 小时，已开放尾期借用；全组尚可共享 $384，仍受个人 7 天余量封顶。'
      : '你已用掉本轮 5 小时个人份额的 84%，还能安心使用约 $32，官方全池尚余 64%。';
  }

  const p3Base5 = {
    idle: false,
    cap_usd: 50,
    cap_source: 'preset' as const,
    official_remaining_pct: 76.0,
    logged_group_used_pct: 24.0,
    unexplained_pct: 0.0,
    tail_borrow_open: scenario === 'tail_borrow',
    shared_borrow_usd: scenario === 'tail_borrow' ? 38.0 : 0,
    reset_at: reset5hIso,
    observed_at: nowIso,
  };
  const p3Base7 = {
    idle: false,
    cap_usd: 100,
    cap_source: 'preset' as const,
    official_remaining_pct: 68.0,
    logged_group_used_pct: 32.0,
    unexplained_pct: 0.0,
    tail_borrow_open: false,
    shared_borrow_usd: 0,
    reset_at: reset7dIso,
    observed_at: nowIso,
  };
  const p3Rows: FamilyMemberPoolRow[] = [
    {
      user_id: 'alice',
      display_name: 'Alice（你）',
      member_status: 'active',
      member_7d_exhausted: false,
      w5h: { ...p3Base5, user_api_usd: 8.0, user_quota_usd: 8.0, user_pool_pct: 16.0, user_fair_share_pct: 33.33, user_share_progress_pct: 48.0, user_remaining_quota_usd: 8.67, remaining_reason: 'normal', status: 'OK' },
      w7d: { ...p3Base7, user_api_usd: 16.0, user_quota_usd: 16.0, user_pool_pct: 16.0, user_fair_share_pct: 33.33, user_share_progress_pct: 48.0, user_remaining_quota_usd: 17.33, remaining_reason: 'normal', status: 'OK' },
    },
    {
      user_id: 'bob',
      display_name: 'Bob',
      member_status: 'active',
      member_7d_exhausted: false,
      w5h: { ...p3Base5, user_api_usd: 4.0, user_quota_usd: 4.0, user_pool_pct: 8.0, user_fair_share_pct: 33.33, user_share_progress_pct: 24.0, user_remaining_quota_usd: 12.67, remaining_reason: 'normal', status: 'OK' },
      w7d: { ...p3Base7, user_api_usd: 11.0, user_quota_usd: 11.0, user_pool_pct: 11.0, user_fair_share_pct: 33.33, user_share_progress_pct: 33.0, user_remaining_quota_usd: 22.33, remaining_reason: 'normal', status: 'OK' },
    },
    {
      user_id: 'carol',
      display_name: 'Carol',
      member_status: 'active',
      member_7d_exhausted: false,
      w5h: { ...p3Base5, user_api_usd: 0, user_quota_usd: 0, user_pool_pct: 0, user_fair_share_pct: 33.33, user_share_progress_pct: 0, user_remaining_quota_usd: 16.67, remaining_reason: 'normal', status: 'OK' },
      w7d: { ...p3Base7, user_api_usd: 5.0, user_quota_usd: 5.0, user_pool_pct: 5.0, user_fair_share_pct: 33.33, user_share_progress_pct: 15.0, user_remaining_quota_usd: 28.33, remaining_reason: 'normal', status: 'OK' },
    },
  ];

  const gRowsFinal = attachTokens(gRows, false);
  const p3RowsFinal = attachTokens(p3Rows, true);

  return {
    summary: DEMO_GROUPS[0],
    state: {
      schema_version: '2.0.0',
      group_id: 'home-ultra',
      group_name: '主家庭组',
      state_version: 42,
      synced_at: nowIso,
      valid_until: validUntilIso,
      user_id: 'alice',
      status: overallStatus,
      advisory_markdown: advisory,
      members_online: [
        { user_id: 'alice', display_name: 'Alice', status: 'active', last_seen_at: nowIso, logs_flushed_until: nowIso },
        { user_id: 'bob', display_name: 'Bob', status: 'active', last_seen_at: nowIso, logs_flushed_until: nowIso },
        {
          user_id: 'carol',
          display_name: 'Carol',
          status: 'active',
          last_seen_at: scenario === 'squeezed' ? new Date(Date.now() - 4 * 3600_000).toISOString().slice(0, 19) + 'Z' : nowIso,
          logs_flushed_until: scenario === 'squeezed' ? new Date(Date.now() - 4 * 3600_000).toISOString().slice(0, 19) + 'Z' : nowIso,
        },
      ],
      pools: {
        gemini: { w5h: gRowsFinal[0].w5h, w7d: gRowsFinal[0].w7d, member_7d_exhausted: gRowsFinal[0].member_7d_exhausted },
        '3p': { w5h: p3RowsFinal[0].w5h, w7d: p3RowsFinal[0].w7d, member_7d_exhausted: false },
      },
    },
    memberRows: { gemini: gRowsFinal, '3p': p3RowsFinal },
    breakdown: {
      group_id: 'home-ultra',
      computed_at: nowIso,
      valid_until: validUntilIso,
      model_rates: DEFAULT_MODEL_RATES,
      items: [
        { user_id: 'alice', pool_id: 'gemini', client_app: 't3-code', model: 'gemini-4-carbon', step_count: 88, input_tokens: 7_600_000, cache_read_tokens: 96_400_000, cache_creation_tokens: 1_250_000, output_tokens: 2_660_000, api_usd: 108.0, quota_usd: 324.0, unpriced_count: 0 },
        { user_id: 'alice', pool_id: 'gemini', client_app: 'antigravity-cli', model: 'gemini-4-neon', step_count: 142, input_tokens: 11_400_000, cache_read_tokens: 132_000_000, cache_creation_tokens: 1_600_000, output_tokens: 3_810_000, api_usd: 116.0, quota_usd: 116.0, unpriced_count: 0 },
        { user_id: 'alice', pool_id: '3p', client_app: 't3-code', model: 'claude-opus-5-5', step_count: 26, input_tokens: 1_120_000, cache_read_tokens: 12_800_000, cache_creation_tokens: 320_000, output_tokens: 368_000, api_usd: 16.0, quota_usd: 16.0, unpriced_count: 0 },
        { user_id: 'bob', pool_id: 'gemini', client_app: 'antigravity-app', model: 'gemini-4-neon', step_count: 265, input_tokens: 29_200_000, cache_read_tokens: 310_000_000, cache_creation_tokens: 3_800_000, output_tokens: 8_980_000, api_usd: 280.0, quota_usd: 280.0, unpriced_count: 0 },
        { user_id: 'bob', pool_id: '3p', client_app: 'antigravity-ide', model: 'claude-sonnet-5-5', step_count: 54, input_tokens: 1_680_000, cache_read_tokens: 16_400_000, cache_creation_tokens: 410_000, output_tokens: 496_000, api_usd: 11.0, quota_usd: 11.0, unpriced_count: 0 },
        { user_id: 'carol', pool_id: 'gemini', client_app: 't3-code', model: 'gemini-4-hydrogen', step_count: 310, input_tokens: 34_800_000, cache_read_tokens: 412_000_000, cache_creation_tokens: 4_100_000, output_tokens: 10_520_000, api_usd: 168.0, quota_usd: 168.0, unpriced_count: 0 },
        { user_id: 'carol', pool_id: '3p', client_app: 'antigravity-cli', model: 'claude-sonnet-5-5', step_count: 19, input_tokens: 740_000, cache_read_tokens: 7_200_000, cache_creation_tokens: 180_000, output_tokens: 235_000, api_usd: 5.0, quota_usd: 5.0, unpriced_count: 0 },
      ],
    },
    admin: {
      members: [
        { user_id: 'alice', display_name: 'Alice', role: 'admin', status: 'active', share_weight: 0.3333, joined_at: '2026-12-01T00:00:00Z' },
        { user_id: 'bob', display_name: 'Bob', role: 'member', status: 'active', share_weight: 0.3333, joined_at: '2026-12-01T00:00:00Z' },
        { user_id: 'carol', display_name: 'Carol', role: 'member', status: 'active', share_weight: 0.3334, joined_at: '2026-12-01T00:00:00Z' },
      ],
      devices: [
        { device_id: 'alice-macbook-pro', user_id: 'alice', status: 'active', os: 'macos', agent_version: '0.1.0', enrolled_at: '2026-12-01T08:00:00Z', last_seen_at: nowIso, logs_flushed_until: nowIso, clock_skew_ms: 8 },
        { device_id: 'alice-ssh-dev', user_id: 'alice', status: 'active', os: 'linux', agent_version: '0.1.0', enrolled_at: '2026-12-02T10:00:00Z', last_seen_at: nowIso, logs_flushed_until: nowIso, clock_skew_ms: -4 },
        { device_id: 'bob-win11', user_id: 'bob', status: 'active', os: 'windows', agent_version: '0.1.0', enrolled_at: '2026-12-01T09:30:00Z', last_seen_at: nowIso, logs_flushed_until: nowIso, clock_skew_ms: 42 },
        { device_id: 'carol-air', user_id: 'carol', status: 'active', os: 'macos', agent_version: '0.1.0', enrolled_at: '2026-12-01T12:00:00Z', last_seen_at: nowIso, logs_flushed_until: nowIso, clock_skew_ms: -15 },
      ],
      windows: [
        { pool_id: 'gemini', window_type: '5h', cap_usd: 600, cap_source: 'auto_median', remaining_pct: 64.0, reset_at: reset5hIso, accounting_started_at: null, source: 't3_cache', observed_at: nowIso },
        { pool_id: 'gemini', window_type: '7d', cap_usd: 2400, cap_source: 'auto_median', remaining_pct: 62.0, reset_at: reset7dIso, accounting_started_at: null, source: 't3_cache', observed_at: nowIso },
        { pool_id: '3p', window_type: '5h', cap_usd: 50, cap_source: 'preset', remaining_pct: 76.0, reset_at: reset5hIso, accounting_started_at: null, source: 't3_cache', observed_at: nowIso },
        { pool_id: '3p', window_type: '7d', cap_usd: 100, cap_source: 'preset', remaining_pct: 68.0, reset_at: reset7dIso, accounting_started_at: null, source: 't3_cache', observed_at: nowIso },
      ],
      group_config: {
        schema_version: '2.0.0',
        group_name: '主家庭组（Ultra 20×）',
        group_timezone: 'Asia/Shanghai',
        plan_tier: 'ultra_20x',
        fairness: {
          tail_5h_minutes: 60,
          tail_7d_hours: 24,
          pool_low_pct: 20,
          warn_pct: 80,
          near_limit_pct: 95,
          overspend_step_pct: 3,
          overspend_repeat_minutes: 10,
          state_cache_seconds: 300,
        },
        calibration: {
          auto_median_samples: 3,
          min_drop_pct: 2.0,
          quiet_margin_seconds: 120,
          redrift_threshold_pct: 25.0,
        },
        retention_days: 30,
        notifiers: {
          wecom_webhook: { enabled: true, webhook_url_env: 'WECOM_WEBHOOK_URL' },
          feishu_webhook: { enabled: false, webhook_url_env: 'FEISHU_WEBHOOK_URL' },
          telegram_bot: { enabled: false, bot_token_env: 'TELEGRAM_BOT_TOKEN', chat_id: '' },
        },
      },
      model_rates: DEFAULT_MODEL_RATES,
    },
  };
}
