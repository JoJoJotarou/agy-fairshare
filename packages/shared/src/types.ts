import type { z } from 'zod';
import type {
  AlertStatusSchema,
  BreakdownRangeSchema,
  CalibrationConfigSchema,
  CapSourceSchema,
  ClientAppSchema,
  CreateGroupInputSchema,
  CreateMemberInputSchema,
  DeviceOSSchema,
  DeviceStatusSchema,
  ErrorCodeSchema,
  FairnessConfigSchema,
  FeishuNotifierConfigSchema,
  GenericWebhookNotifierConfigSchema,
  GroupConfigSchema,
  GroupStatusSchema,
  IngestBatchRequestSchema,
  IngestRejectCodeSchema,
  InitialMemberInputSchema,
  IssueEnrollCodeInputSchema,
  MemberRoleSchema,
  MemberStatusSchema,
  ModelRateEntrySchema,
  ModelRatesSchema,
  NotificationCategorySchema,
  NotificationEventSchema,
  NotificationSeveritySchema,
  NotifiersConfigSchema,
  OverrideWindowCapInputSchema,
  PlanTierSchema,
  PoolIdSchema,
  QuotaAnchorBatchRequestSchema,
  QuotaAnchorItemSchema,
  RecentEventItemSchema,
  RecentEventsResponseSchema,
  RemainingReasonSchema,
  ShareEntryInputSchema,
  ShareModeSchema,
  TelegramNotifierConfigSchema,
  UpdateGroupInputSchema,
  UpdateMemberInputSchema,
  UpdateSharesInputSchema,
  UsageEventInputSchema,
  WecomNotifierConfigSchema,
  WindowSourceSchema,
  WindowTypeSchema,
} from './schemas.js';

// ---------------------------------------------------------------------------
// Inferred Enum & Contract Types
// ---------------------------------------------------------------------------

export type PoolId = z.infer<typeof PoolIdSchema>;
export type WindowType = z.infer<typeof WindowTypeSchema>;
export type BreakdownRange = z.infer<typeof BreakdownRangeSchema>;
export type PlanTier = z.infer<typeof PlanTierSchema>;
export type ShareMode = z.infer<typeof ShareModeSchema>;
export type GroupStatus = z.infer<typeof GroupStatusSchema>;
export type MemberRole = z.infer<typeof MemberRoleSchema>;
export type MemberStatus = z.infer<typeof MemberStatusSchema>;
export type DeviceStatus = z.infer<typeof DeviceStatusSchema>;
export type DeviceOS = z.infer<typeof DeviceOSSchema>;
export type ClientApp = z.infer<typeof ClientAppSchema>;
export type CapSource = z.infer<typeof CapSourceSchema>;
export type WindowSource = z.infer<typeof WindowSourceSchema>;
export type AlertStatus = z.infer<typeof AlertStatusSchema>;
export type RemainingReason = z.infer<typeof RemainingReasonSchema>;
export type NotificationSeverity = z.infer<typeof NotificationSeveritySchema>;
export type NotificationCategory = z.infer<typeof NotificationCategorySchema>;
export type IngestRejectCode = z.infer<typeof IngestRejectCodeSchema>;
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export type ModelRateEntry = z.infer<typeof ModelRateEntrySchema>;
export type ModelRates = z.infer<typeof ModelRatesSchema>;
export type FairnessConfig = z.infer<typeof FairnessConfigSchema>;
export type CalibrationConfig = z.infer<typeof CalibrationConfigSchema>;
export type WecomNotifierConfig = z.infer<typeof WecomNotifierConfigSchema>;
export type FeishuNotifierConfig = z.infer<typeof FeishuNotifierConfigSchema>;
export type TelegramNotifierConfig = z.infer<typeof TelegramNotifierConfigSchema>;
export type GenericWebhookNotifierConfig = z.infer<typeof GenericWebhookNotifierConfigSchema>;
export type NotifiersConfig = z.infer<typeof NotifiersConfigSchema>;
export type GroupConfig = z.infer<typeof GroupConfigSchema>;

export type UsageEventInput = z.infer<typeof UsageEventInputSchema>;
export type IngestBatchRequest = z.infer<typeof IngestBatchRequestSchema>;
export type QuotaAnchorItem = z.infer<typeof QuotaAnchorItemSchema>;
export type QuotaAnchorBatchRequest = z.infer<typeof QuotaAnchorBatchRequestSchema>;
export type NotificationEvent = z.infer<typeof NotificationEventSchema>;

export type InitialMemberInput = z.infer<typeof InitialMemberInputSchema>;
export type CreateGroupInput = z.infer<typeof CreateGroupInputSchema>;
export type UpdateGroupInput = z.infer<typeof UpdateGroupInputSchema>;
export type CreateMemberInput = z.infer<typeof CreateMemberInputSchema>;
export type UpdateMemberInput = z.infer<typeof UpdateMemberInputSchema>;
export type ShareEntryInput = z.infer<typeof ShareEntryInputSchema>;
export type UpdateSharesInput = z.infer<typeof UpdateSharesInputSchema>;
export type OverrideWindowCapInput = z.infer<typeof OverrideWindowCapInputSchema>;
export type IssueEnrollCodeInput = z.infer<typeof IssueEnrollCodeInputSchema>;
export type RecentEventItem = z.infer<typeof RecentEventItemSchema>;
export type RecentEventsResponse = z.infer<typeof RecentEventsResponseSchema>;

// ---------------------------------------------------------------------------
// Response & Domain DTO Interfaces
// ---------------------------------------------------------------------------

export interface GroupNotifierBinding {
  wecom_webhook?: { webhook_url?: string };
  feishu_webhook?: { webhook_url?: string; signing_secret?: string };
  telegram_bot?: { bot_token?: string; allowed_chat_ids?: string[] };
  generic_webhook?: { url?: string; webhook_url?: string };
}

export interface GroupRow {
  group_id: string;
  name: string;
  plan_tier: PlanTier;
  status: GroupStatus;
  created_at: string;
}

export interface MeProfile {
  user_id: string | null;
  display_name: string | null;
  google_email: string | null;
  group_id: string | null;
  role: MemberRole;
  is_operator: boolean;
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

export interface GroupsListResponse {
  groups: GroupSummary[];
  is_operator: boolean;
  me: MeProfile;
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

export interface MemberOnline {
  user_id: string;
  display_name: string;
  status: MemberStatus;
  last_seen_at: string | null;
  logs_flushed_until: string | null;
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

export interface DashboardResponse {
  empty_members?: boolean;
  group_id?: string;
  group_name?: string;
  state: LocalStateCache | null;
  member_rows: Record<PoolId, FamilyMemberPoolRow[]>;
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
  range: BreakdownRange;
  state_version?: number;
  window_start: string;
  window_end: string;
  computed_at: string;
  valid_until: string;
  items: BreakdownItem[];
  daily: DailyTrendItem[];
  model_rates: ModelRates;
}

export interface AdminOverview {
  members: MemberRecord[];
  devices: DeviceRecord[];
  windows: QuotaWindowRecord[];
  group_config: GroupConfig;
  model_rates: ModelRates;
}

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
  has_more?: boolean;
  server_time_utc: string;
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
  deviceOs?: DeviceOS;
  lastSeenAt?: string;
  logsFlushedUntil?: string;
  clockSkewMs?: number;
  tokenHash?: string;
  sessionHash?: string;
  credentialHash?: string;
  authMethod?: 'admin_token' | 'member_link';
  memberStatus?: MemberStatus;
}
