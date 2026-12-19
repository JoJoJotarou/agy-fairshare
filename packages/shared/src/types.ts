import type { z } from 'zod';
import type {
  AdminCalibrationResponseSchema,
  AlertStatusSchema,
  BreakdownModeSchema,
  Calibration5hDetailSchema,
  Calibration7dDetailSchema,
  CalibrationCycleRecordSchema,
  CalibrationDropAlertSchema,
  CalibrationGapsSchema,
  CalibrationPointSchema,
  CalibrationPriorSourceSchema,
  CalibrationQuietStatusSchema,
  CalibrationSampleSchema,
  CapSourceSchema,
  ClientAppSchema,
  CreateGroupInputSchema,
  CreateMemberInputSchema,
  CreatePersonInputSchema,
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
  LocalePreferenceSchema,
  MemberRoleSchema,
  MemberStatusSchema,
  ModelPriceSourceSchema,
  ModelRateEntrySchema,
  ModelRatesSchema,
  NotificationCategorySchema,
  NotificationEventSchema,
  NotificationSeveritySchema,
  NotifiersConfigSchema,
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
  ThemePreferenceSchema,
  UpdateGroupInputSchema,
  UpdateMemberInputSchema,
  UpdateMeProfileInputSchema,
  UpdatePersonInputSchema,
  UpdateSharesInputSchema,
  UpdateWindowCapInputSchema,
  UpstreamModelPriceEntrySchema,
  UpstreamPriceCatalogSchema,
  UpstreamProviderIdSchema,
  UpstreamProviderSyncMetaSchema,
  UpstreamResolvedPriceSchema,
  UpstreamScheduledOverrideSchema,
  UpstreamSyncStatusSchema,
  UsageEventInputSchema,
  UserPreferencesPatchSchema,
  WecomNotifierConfigSchema,
  WindowSourceSchema,
  WindowTypeSchema,
} from './schemas.js';

// ---------------------------------------------------------------------------
// Inferred Enum & Contract Types
// ---------------------------------------------------------------------------

export type PoolId = z.infer<typeof PoolIdSchema>;
export type WindowType = z.infer<typeof WindowTypeSchema>;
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
export type BreakdownMode = z.infer<typeof BreakdownModeSchema>;
export type RemainingReason = z.infer<typeof RemainingReasonSchema>;
export type NotificationSeverity = z.infer<typeof NotificationSeveritySchema>;
export type NotificationCategory = z.infer<typeof NotificationCategorySchema>;
export type IngestRejectCode = z.infer<typeof IngestRejectCodeSchema>;
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export type ModelPriceSource = z.infer<typeof ModelPriceSourceSchema>;
export type ModelRateEntry = z.infer<typeof ModelRateEntrySchema>;
export type ModelRates = z.infer<typeof ModelRatesSchema>;
export type UpstreamProviderId = z.infer<typeof UpstreamProviderIdSchema>;
export type UpstreamScheduledOverride = z.infer<typeof UpstreamScheduledOverrideSchema>;
export type UpstreamModelPriceEntry = z.infer<typeof UpstreamModelPriceEntrySchema>;
export type UpstreamResolvedPrice = z.infer<typeof UpstreamResolvedPriceSchema>;
export type UpstreamProviderSyncMeta = z.infer<typeof UpstreamProviderSyncMetaSchema>;
export type UpstreamPriceCatalog = z.infer<typeof UpstreamPriceCatalogSchema>;
export type UpstreamSyncStatus = z.infer<typeof UpstreamSyncStatusSchema>;
export type FairnessConfig = z.infer<typeof FairnessConfigSchema>;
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
export type CreatePersonInput = z.infer<typeof CreatePersonInputSchema>;
export type UpdatePersonInput = z.infer<typeof UpdatePersonInputSchema>;
export type ShareEntryInput = z.infer<typeof ShareEntryInputSchema>;
export type UpdateSharesInput = z.infer<typeof UpdateSharesInputSchema>;
export type IssueEnrollCodeInput = z.infer<typeof IssueEnrollCodeInputSchema>;
export type RecentEventItem = z.infer<typeof RecentEventItemSchema>;
export type RecentEventsResponse = z.infer<typeof RecentEventsResponseSchema>;
export type ThemePreference = z.infer<typeof ThemePreferenceSchema>;
export type LocalePreference = z.infer<typeof LocalePreferenceSchema>;
export type UserPreferencesPatch = z.infer<typeof UserPreferencesPatchSchema>;
export type UpdateMeProfileInput = z.infer<typeof UpdateMeProfileInputSchema>;

export type UpdateWindowCapInput = z.infer<typeof UpdateWindowCapInputSchema>;
export type CalibrationPriorSource = z.infer<typeof CalibrationPriorSourceSchema>;
export type CalibrationQuietStatus = z.infer<typeof CalibrationQuietStatusSchema>;
export type CalibrationSample = z.infer<typeof CalibrationSampleSchema>;
export type CalibrationDropAlert = z.infer<typeof CalibrationDropAlertSchema>;
export type CalibrationGaps = z.infer<typeof CalibrationGapsSchema>;
export type CalibrationPoint = z.infer<typeof CalibrationPointSchema>;
export type CalibrationCycleRecord = z.infer<typeof CalibrationCycleRecordSchema>;
export type Calibration7dDetail = z.infer<typeof Calibration7dDetailSchema>;
export type Calibration5hDetail = z.infer<typeof Calibration5hDetailSchema>;
export type AdminCalibrationResponse = z.infer<typeof AdminCalibrationResponseSchema>;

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

export interface UserPreferences {
  locale: LocalePreference | null;
  theme: ThemePreference | null;
}

export interface MeProfile {
  person_id?: string | null;
  user_id: string | null;
  display_name: string | null;
  google_email: string | null;
  group_id: string | null;
  role: MemberRole;
  is_operator: boolean;
  operator_named?: boolean;
  status?: MemberStatus | null;
  share_pct?: number | null;
  joined_at?: string | null;
  preferences?: UserPreferences;
}

export interface PersonEmailRecord {
  email: string;
  active_group_id: string | null;
  active_group_name: string | null;
  active_user_id: string | null;
  active_member_status: MemberStatus | null;
}

export interface PersonMembershipSummary {
  group_id: string;
  group_name: string;
  group_status: GroupStatus;
  user_id: string;
  google_email: string | null;
  role: MemberRole;
  status: MemberStatus;
  share_pct: number;
}

export interface PersonRecord {
  person_id: string;
  display_name: string;
  is_operator: boolean;
  has_web_link: boolean;
  emails: PersonEmailRecord[];
  memberships: PersonMembershipSummary[];
  created_at: string;
  updated_at: string;
}

export interface PersonsListResponse {
  persons: PersonRecord[];
}

export interface GroupSummary {
  group_id: string;
  group_name: string;
  plan_tier: PlanTier;
  status?: GroupStatus;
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
  person_id?: string;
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
  person_id: string;
  web_token_hash?: string | null;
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
  cap_rel_sd?: number | null;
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

export interface RemainingSeriesPoint {
  at: string;
  pct: number;
}

export interface WindowSnapshot {
  idle: boolean;
  awaiting_new_cycle?: boolean;
  cap_usd: number;
  cap_source: CapSource;
  official_remaining_pct: number | null;
  recent_remaining_series?: RemainingSeriesPoint[];
  logged_group_used_pct: number;
  unexplained_pct: number | null;
  pre_trust_gap_pct?: number | null;
  syncing_pct?: number | null;
  not_joined_count?: number | null;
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

export interface CycleDayTrendItem {
  day_index: number; // 1..7 (each slot = 24h from pool's 7D cycle anchor start)
  slot_start: string; // UTC ISO
  slot_end: string; // UTC ISO
  pool_id: PoolId;
  user_id: string;
  api_usd: number;
  quota_usd: number;
  total_tokens: number;
}

export type CycleEndReason = 'active' | 'expired' | 'early_reset' | 'manual_reset' | 'synthetic';

export interface BreakdownPoolCycleMeta {
  cycle_start: string;
  cycle_end: string;
  scheduled_end: string;
  effective_start: string;
  elapsed_seconds: number;
  duration_seconds: number;
  end_reason: CycleEndReason;
  is_truncated: boolean;
  min_cycle: number;
  has_anchor: boolean;
}

export interface BreakdownComparison {
  cycle: number;
  mode: 'same_pace' | 'truncated_overlap' | 'full_cycle';
  window_start: string;
  window_end: string;
  compared_seconds: number;
  prev_duration_seconds: number;
  prev_truncated: boolean;
  items: BreakdownItem[];
  full_items?: BreakdownItem[];
  daily: CycleDayTrendItem[];
}

export interface BreakdownResponse {
  group_id: string;
  mode?: BreakdownMode;
  pool_id?: PoolId | null;
  cycle: number;
  min_cycle: number;
  retention_days: number;
  state_version: number;
  window_start: string;
  window_end: string;
  cycle_end: string;
  elapsed_seconds: number;
  duration_seconds: number;
  pools: Record<PoolId, BreakdownPoolCycleMeta>;
  computed_at: string;
  valid_until: string;
  items: BreakdownItem[];
  daily: CycleDayTrendItem[];
  comparison: BreakdownComparison | null;
  model_rates: ModelRates;
}

export interface AdminOverview {
  members: MemberRecord[];
  devices: DeviceRecord[];
  windows: QuotaWindowRecord[];
  group_config: GroupConfig;
  model_rates: ModelRates;
  upstream_sync?: UpstreamSyncStatus;
  upstream_prices?: Record<string, UpstreamResolvedPrice>;
  observed_models?: string[];
}

export interface AdminRatesResponse {
  model_rates: ModelRates;
  upstream_sync?: UpstreamSyncStatus;
  upstream_prices?: Record<string, UpstreamResolvedPrice>;
  observed_models?: string[];
}

export interface AdminRatesSyncResponse {
  synced_at: string | null;
  changed: boolean;
  repriced_events?: number;
  upstream_sync: UpstreamSyncStatus;
  upstream_prices: Record<string, UpstreamResolvedPrice>;
  model_rates: ModelRates;
  observed_models?: string[];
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

export interface MemberSessionBinding {
  groupId: string;
  userId: string;
  role: MemberRole;
  memberStatus: MemberStatus;
}

export interface AuthContext {
  kind: AuthKind;
  role: MemberRole;
  personId?: string | null;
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
  memberships?: MemberSessionBinding[];
}
