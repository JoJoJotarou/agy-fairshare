export type PoolId = 'gemini' | '3p';
export type WindowType = '5h' | '7d';
export type PlanTier = 'pro_1x' | 'ultra_5x' | 'ultra_20x' | 'custom';
export type ShareMode = 'equal' | 'custom';
export type GroupStatus = 'active' | 'archived';
export type MemberStatus = 'active' | 'paused' | 'removed';
export type MemberRole = 'admin' | 'member';
export type AlertStatus = 'OK' | 'WARN_80' | 'WARN_95' | 'OVER_100' | 'OVER_REPEAT' | 'N_A';
export type CapSource = 'preset' | 'auto_median' | 'admin_override';
export type RemainingReason =
  | 'normal'
  | 'personal_7d_exhausted'
  | 'pool_squeezed'
  | 'tail_borrow'
  | 'paused_or_zero_weight';
export type ClientApp =
  | 'antigravity-app'
  | 'antigravity-ide'
  | 'antigravity-cli'
  | 't3-code'
  | 'acp-other';

export interface MeProfile {
  user_id: string | null;
  display_name: string | null;
  google_email: string | null;
  group_id: string | null;
  role: MemberRole;
  is_operator: boolean;
}

export interface MemberOnline {
  user_id: string;
  display_name: string;
  status: MemberStatus;
  last_seen_at: string | null;
  logs_flushed_until: string | null;
}

export interface TokenStats {
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
}

export interface WindowSnapshot {
  idle: boolean;
  cap_usd: number;
  cap_source: CapSource;
  official_remaining_pct: number | null;
  logged_group_used_pct: number;
  unexplained_pct: number | null;
  tail_borrow_open: boolean;
  shared_borrow_usd: number;
  reset_at: string | null;
  observed_at: string | null;
  user_api_usd: number;
  user_quota_usd: number;
  user_pool_pct: number;
  user_fair_share_pct: number;
  user_share_progress_pct: number | null;
  user_remaining_quota_usd: number;
  remaining_reason: RemainingReason;
  status: AlertStatus;
  tokens?: TokenStats;
}

export interface PoolSnapshot {
  w5h: WindowSnapshot;
  w7d: WindowSnapshot;
  member_7d_exhausted: boolean;
}

export interface GroupSummary {
  group_id: string;
  group_name: string;
  plan_tier: PlanTier;
  status?: GroupStatus;
  group_timezone?: string;
  share_mode?: ShareMode;
  member_count: number;
  device_count?: number;
  role: MemberRole;
}

export interface LocalStateCache {
  schema_version: string;
  group_id: string;
  group_name: string;
  state_version: number;
  synced_at: string;
  valid_until: string;
  user_id: string;
  status: AlertStatus;
  advisory_markdown: string;
  members_online: MemberOnline[];
  pools: Record<PoolId, PoolSnapshot>;
}

export interface FamilyMemberPoolRow {
  user_id: string;
  display_name: string;
  member_status: MemberStatus;
  w5h: WindowSnapshot;
  w7d: WindowSnapshot;
  member_7d_exhausted: boolean;
}

export interface BreakdownItem {
  user_id: string;
  pool_id: PoolId;
  client_app: ClientApp;
  model: string;
  step_count: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  api_usd: number;
  quota_usd: number;
  unpriced_count: number;
}

export interface DailyTrendItem {
  day: string;
  pool_id: PoolId;
  api_usd: number;
  quota_usd: number;
  total_tokens: number;
}

export interface BreakdownResponse {
  group_id?: string;
  computed_at: string;
  valid_until: string;
  items: BreakdownItem[];
  daily?: DailyTrendItem[];
  model_rates?: ModelRates;
}

export interface DashboardResponse {
  empty_members?: boolean;
  group_id?: string;
  group_name?: string;
  state: LocalStateCache | null;
  member_rows: Record<PoolId, FamilyMemberPoolRow[]>;
}

export interface MemberRecord {
  user_id: string;
  display_name: string;
  google_email?: string | null;
  role: MemberRole;
  status: MemberStatus;
  share_weight: number;
  effective_share_pct?: number;
  has_web_link?: boolean;
  joined_at: string;
}

export interface DeviceRecord {
  device_id: string;
  device_name?: string | null;
  user_id: string;
  status: 'active' | 'revoked';
  os: 'macos' | 'windows' | 'linux';
  agent_version: string;
  enrolled_at: string;
  last_seen_at: string;
  logs_flushed_until: string;
  clock_skew_ms: number;
}

export interface QuotaWindowRecord {
  pool_id: PoolId;
  window_type: WindowType;
  cap_usd: number;
  cap_source: CapSource;
  remaining_pct: number | null;
  reset_at: string | null;
  accounting_started_at: string | null;
  source: 't3_cache' | 'agy_cli' | 'admin_override' | null;
  observed_at: string | null;
}

export interface ModelRateEntry {
  pool_id: PoolId;
  input_per_1m_usd: number;
  cache_read_per_1m_usd: number;
  cache_creation_per_1m_usd: number;
  output_per_1m_usd: number;
  quota_multiplier: number;
}

export interface ModelRates {
  schema_version: string;
  updated_at: string;
  effort_suffix_regex: string;
  ignored_patterns: string[];
  fallback_rate: ModelRateEntry;
  aliases: Record<string, string>;
  models: Record<string, ModelRateEntry>;
}

export interface FairnessConfig {
  tail_7d_enabled: boolean;
  tail_7d_hours: number;
  pool_low_pct: number;
  warn_pct: number;
  near_limit_pct: number;
  overspend_step_pct: number;
  overspend_repeat_minutes: number;
  state_cache_seconds: number;
}

export interface NotifiersConfig {
  wecom_webhook?: {
    enabled: boolean;
    webhook_url?: string;
    webhook_url_env?: string;
    has_webhook_url?: boolean;
    clear_webhook_url?: boolean;
  };
  feishu_webhook?: {
    enabled: boolean;
    webhook_url?: string;
    signing_secret?: string | null;
    webhook_url_env?: string;
    signing_secret_env?: string | null;
    has_webhook_url?: boolean;
    has_signing_secret?: boolean;
    clear_webhook_url?: boolean;
    clear_signing_secret?: boolean;
  };
  telegram_bot?: {
    enabled: boolean;
    bot_token?: string;
    bot_token_env?: string;
    chat_id: string;
    has_bot_token?: boolean;
    clear_bot_token?: boolean;
  };
  generic_webhook?: {
    enabled: boolean;
    url?: string;
    url_env?: string;
    has_url?: boolean;
    clear_url?: boolean;
  };
}

export interface GroupConfig {
  schema_version: string;
  group_name: string;
  group_timezone: string;
  plan_tier: PlanTier;
  share_mode?: ShareMode;
  fairness: FairnessConfig;
  calibration: {
    auto_median_samples: 3;
    min_drop_pct: number;
    quiet_margin_seconds: number;
    redrift_threshold_pct: 25.0;
  };
  retention_days: number;
  notifiers: NotifiersConfig;
}

export interface AdminOverview {
  members: MemberRecord[];
  devices: DeviceRecord[];
  windows: QuotaWindowRecord[];
  group_config: GroupConfig;
  model_rates: ModelRates;
}
