export type PoolId = 'gemini' | '3p';
export type WindowType = '5h' | '7d';
export type PlanTier = 'pro_1x' | 'ultra_5x' | 'ultra_20x' | 'custom';
export type ShareMode = 'equal' | 'custom';
export type GroupStatus = 'active' | 'archived';
export type MemberRole = 'admin' | 'member';
export type MemberStatus = 'active' | 'paused' | 'removed';
export type DeviceStatus = 'active' | 'revoked';
export type DeviceOS = 'macos' | 'windows' | 'linux';
export type ClientApp =
  | 'antigravity-app'
  | 'antigravity-ide'
  | 'antigravity-cli'
  | 't3-code'
  | 'acp-other';
export type CapSource = 'preset' | 'auto_median' | 'admin_override';
export type WindowSource = 't3_cache' | 'agy_cli' | 'admin_override';
export type AlertStatus = 'OK' | 'WARN_80' | 'WARN_95' | 'OVER_100' | 'OVER_REPEAT' | 'N_A';
export type RemainingReason =
  | 'normal'
  | 'personal_7d_exhausted'
  | 'pool_squeezed'
  | 'tail_borrow'
  | 'paused_or_zero_weight';

export type ErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'csrf_rejected'
  | 'not_found'
  | 'conflict'
  | 'payload_too_large'
  | 'internal_error';

export interface Env {
  DB: D1Database;
  ADMIN_TOKENS?: string;
  GROUP_NOTIFIER_BINDINGS?: string | Record<string, GroupNotifierBinding>;
  ASSETS?: Fetcher;
  [key: string]: unknown;
}

export interface GroupNotifierBinding {
  wecom_webhook?: { webhook_url?: string };
  feishu_webhook?: { webhook_url?: string; signing_secret?: string };
  telegram_bot?: { bot_token?: string; allowed_chat_ids?: string[] };
  generic_webhook?: { url?: string; webhook_url?: string };
}

export interface ErrorResponse {
  error: ErrorCode;
  message: string;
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

export interface CalibrationConfig {
  auto_median_samples: 3;
  min_drop_pct: number;
  quiet_margin_seconds: number;
  redrift_threshold_pct: 25.0;
}

export interface WecomNotifierConfig {
  enabled: boolean;
  webhook_url?: string;
  webhook_url_env?: string;
  has_webhook_url?: boolean;
  clear_webhook_url?: boolean;
}

export interface FeishuNotifierConfig {
  enabled: boolean;
  webhook_url?: string;
  signing_secret?: string | null;
  webhook_url_env?: string;
  signing_secret_env?: string | null;
  has_webhook_url?: boolean;
  has_signing_secret?: boolean;
  clear_webhook_url?: boolean;
  clear_signing_secret?: boolean;
}

export interface TelegramNotifierConfig {
  enabled: boolean;
  bot_token?: string;
  bot_token_env?: string;
  chat_id: string;
  has_bot_token?: boolean;
  clear_bot_token?: boolean;
}

export interface GenericWebhookNotifierConfig {
  enabled: boolean;
  url?: string;
  url_env?: string;
  has_url?: boolean;
  clear_url?: boolean;
}

export interface NotifiersConfig {
  wecom_webhook?: WecomNotifierConfig;
  feishu_webhook?: FeishuNotifierConfig;
  telegram_bot?: TelegramNotifierConfig;
  generic_webhook?: GenericWebhookNotifierConfig;
}

export interface GroupConfig {
  schema_version: string;
  group_name: string;
  group_timezone: string;
  plan_tier: PlanTier;
  share_mode?: ShareMode;
  fairness: FairnessConfig;
  calibration: CalibrationConfig;
  retention_days: number;
  notifiers: NotifiersConfig;
}

export interface GroupRow {
  group_id: string;
  name: string;
  plan_tier: PlanTier;
  status: GroupStatus;
  created_at: string;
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

export interface MemberDbRow extends MemberRecord {
  group_id: string;
  web_token_hash: string | null;
  created_at: string;
}

export interface DeviceRecord {
  device_id: string;
  device_name?: string | null;
  user_id: string;
  status: DeviceStatus;
  os: DeviceOS;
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
  source: WindowSource | null;
  observed_at: string | null;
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

export interface UsageEventInput {
  schema_version: string;
  event_id: string;
  os: DeviceOS;
  client_app: ClientApp;
  model: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  event_ts: string;
}

export interface IngestBatchRequest {
  schema_version: string;
  client_sent_at: string;
  logs_flushed_until: string;
  agent_version: string;
  is_backfill: boolean;
  backfill_id?: string;
  events: unknown[];
}

export type IngestRejectCode = 'invalid_schema' | 'future_timestamp' | 'too_old' | 'ignored_byom';

export interface IngestRejectedItem {
  index: number;
  event_id?: string | null;
  error_code: IngestRejectCode;
  message: string;
}

export interface IngestBatchResponse {
  accepted_count: number;
  duplicate_count: number;
  ignored_count: number;
  rejected: IngestRejectedItem[];
  server_time_utc: string;
  clock_skew_ms: number;
  backfill_id?: string;
}

export interface BackfillRollbackResponse {
  backfill_id: string;
  deleted_count: number;
  server_time_utc: string;
}

export interface QuotaAnchorItem {
  pool_id: PoolId;
  window_type: WindowType;
  remaining_pct: number;
  reset_at: string | null;
  observed_at: string;
  source: 't3_cache' | 'agy_cli';
  account_verified: true;
}

export interface QuotaAnchorBatchRequest {
  schema_version: string;
  logs_flushed_until: string;
  anchors: QuotaAnchorItem[];
}

export interface QuotaAnchorResponse {
  updated_windows: number;
  ignored_out_of_order: number;
  server_time_utc: string;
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

export interface MemberOnline {
  user_id: string;
  display_name: string;
  status: MemberStatus;
  last_seen_at: string | null;
  logs_flushed_until: string | null;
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
  group_id: string;
  computed_at: string;
  valid_until: string;
  items: BreakdownItem[];
  daily: DailyTrendItem[];
  model_rates: ModelRates;
}

export interface CalibrationAnchorPoint {
  observed_at: string;
  remaining_pct: number;
  reset_at: string | null;
}

export interface CalibrationState {
  version: number;
  start_anchor: CalibrationAnchorPoint | null;
  pending_end: CalibrationAnchorPoint | null;
  samples: number[];
  redrift_samples: number[];
  redrift_direction: 'up' | 'down' | null;
}

export interface AlertWindowState {
  window_key: string;
  last_level: AlertStatus;
  last_pct: number;
  last_notified_at: string | null;
  rev?: number;
}

export type AlertStateMap = Record<string, AlertWindowState>;

export type NotificationSeverity = 'info' | 'warning' | 'urgent';
export type NotificationCategory =
  | 'member_warn_80'
  | 'member_warn_95'
  | 'member_over_100'
  | 'member_over_repeat'
  | 'pool_low'
  | 'weekly_summary';

export interface NotificationEvent {
  schema_version: string;
  notif_id: string;
  dedupe_key: string;
  severity: NotificationSeverity;
  category: NotificationCategory;
  title: string;
  summary_markdown: string;
  target_user_id: string | null;
  pool_id: PoolId | null;
  window_type: WindowType | null;
  created_at: string;
}

export interface NotifyResult {
  channel: string;
  ok: boolean;
  error: string | null;
}

export type AuthKind = 'device' | 'web_session' | 'admin_bearer';

export interface AuthContext {
  kind: AuthKind;
  role: MemberRole;
  groupId: string | null;
  userId: string | null;
  deviceId?: string;
  tokenHash?: string;
  sessionHash?: string;
  credentialHash?: string;
  authMethod?: 'admin_token' | 'member_link';
  memberStatus?: MemberStatus;
}
