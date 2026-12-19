import { z } from 'zod';
import {
  EMAIL_RE,
  MAX_INGEST_EVENTS,
  MAX_TOKENS_PER_EVENT,
  POOL_LOW_THRESHOLD_MAX,
  POOL_LOW_THRESHOLD_MAX_COUNT,
  POOL_LOW_THRESHOLD_MIN,
} from './constants.js';

export const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const SCHEMA_VER_RE = /^2\.[0-9]+\.[0-9]+$/;
export const USER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const PERSON_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const OPERATOR_PERSON_ID = 'operator';
export const GROUP_OR_DEVICE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const EVENT_ID_RE = /^[0-9a-f]{64}$/;
export const BATCH_ID_RE = /^[a-zA-Z0-9._:-]+$/;
export const BACKFILL_ID_RE = /^bf_[A-Za-z0-9_-]{8,48}$/;

export function isValidUtcIso(val: unknown): val is string {
  if (typeof val !== 'string' || !UTC_ISO_RE.test(val)) return false;
  const ms = Date.parse(val);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') === val;
}

/**
 * Guard effort_suffix_regex against catastrophic ReDoS:
 * - Must be 1..256 chars and compile as a valid RegExp
 * - Rejects {n}/{n,m} repetition quantifiers
 * - Rejects nested quantifiers (e.g. (a+)+, ((a*)b)+)
 * - Rejects quantified alternations (e.g. (a|b)*, (a|aa)+, (?:x|y)?)
 * - Rejects numeric backreferences (\1..\9)
 */
export function isSafeEffortSuffixRegex(pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length < 1 || pattern.length > 256) {
    return false;
  }

  let inCharClass = false;
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      if (!inCharClass && next >= '1' && next <= '9') {
        return false;
      }
      i += 1;
      continue;
    }

    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      continue;
    }

    if (ch === '{') {
      // Reject repetition quantifiers {n}, {n,}, {n,m}
      if (/^\{\d+(?:,\d*)?\}/.test(pattern.slice(i))) {
        return false;
      }
      continue;
    }

    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      // Skip non-capturing/lookaround/named group marker after '(?' so '?' is not treated as quantifier
      if (pattern[i + 1] === '?') {
        i += 1;
        if (pattern[i + 1] === ':' || pattern[i + 1] === '=' || pattern[i + 1] === '!') {
          i += 1;
        } else if (pattern[i + 1] === '<') {
          i += 1;
          if (pattern[i + 1] === '=' || pattern[i + 1] === '!') {
            i += 1;
          } else {
            const close = pattern.indexOf('>', i + 1);
            if (close !== -1) i = close;
          }
        }
      }
      continue;
    }

    if (ch === '|') {
      if (stack.length > 0) {
        stack[stack.length - 1].hasAlternation = true;
      }
      continue;
    }

    if (ch === ')') {
      const frame = stack.pop();
      if (!frame) return false;
      const next = pattern[i + 1];
      const isQuantified = next === '*' || next === '+' || next === '?' || next === '{';
      if (isQuantified && (frame.hasQuantifier || frame.hasAlternation)) {
        return false;
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (frame.hasQuantifier || isQuantified) parent.hasQuantifier = true;
        if (frame.hasAlternation) parent.hasAlternation = true;
      }
      continue;
    }

    if (ch === '*' || ch === '+' || ch === '?') {
      if (stack.length > 0) {
        stack[stack.length - 1].hasQuantifier = true;
      }
    }
  }

  if (inCharClass || stack.length !== 0) {
    return false;
  }

  try {
    return Boolean(new RegExp(pattern));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Primitive & Enum Schemas
// ---------------------------------------------------------------------------

export const UtcIsoSchema = z
  .string()
  .refine(isValidUtcIso, 'Must be a valid UTC ISO-8601 timestamp (YYYY-MM-DDTHH:MM:SSZ)');

export const SchemaVersionSchema = z.string().regex(SCHEMA_VER_RE, 'Must match 2.x.y');

export const MAX_BREAKDOWN_HISTORY_CYCLES = 12;
export const BreakdownCycleSchema = z.number().int().min(-MAX_BREAKDOWN_HISTORY_CYCLES).max(0);
export const BreakdownModeSchema = z.enum(['cycle', 'calendar']);

export const ThemePreferenceSchema = z.enum(['system', 'light', 'dark']);
export const LocalePreferenceSchema = z.enum(['zh-CN', 'en']);

export const UserPreferencesPatchSchema = z.strictObject({
  locale: LocalePreferenceSchema.nullable().optional(),
  theme: ThemePreferenceSchema.nullable().optional(),
});

export const UpdateMeProfileInputSchema = z.strictObject({
  display_name: z.string().trim().min(1).max(32).optional(),
  group_id: z.string().regex(GROUP_OR_DEVICE_ID_RE).optional(),
  preferences: UserPreferencesPatchSchema.optional(),
});

export const PoolIdSchema = z.enum(['gemini', '3p']);
export const WindowTypeSchema = z.enum(['5h', '7d']);
export const PlanTierSchema = z.enum(['pro_1x', 'ultra_5x', 'ultra_20x']);
export const ShareModeSchema = z.enum(['equal', 'custom']);
export const GroupStatusSchema = z.enum(['active', 'archived']);
export const MemberRoleSchema = z.enum(['admin', 'member']);
export const MemberStatusSchema = z.enum(['active', 'paused', 'removed']);
export const DeviceStatusSchema = z.enum(['active', 'revoked']);
export const DeviceOSSchema = z.enum(['macos', 'windows', 'linux']);
export const ClientAppSchema = z.enum([
  'antigravity-app',
  'antigravity-ide',
  'antigravity-cli',
  't3-code',
  'acp-other',
]);
export const CapSourceSchema = z.enum(['preset', 'auto_median', 'admin_override']);
export const WindowSourceSchema = z.enum(['t3_cache', 'agy_cli', 'admin_override']);
export const AlertStatusSchema = z.enum([
  'OK',
  'WARN_80',
  'WARN_95',
  'OVER_100',
  'OVER_REPEAT',
  'N_A',
]);
export const RemainingReasonSchema = z.enum([
  'normal',
  'personal_7d_exhausted',
  'pool_squeezed',
  'tail_borrow',
  'paused_or_zero_weight',
]);
export const NotificationSeveritySchema = z.enum(['info', 'warning', 'urgent']);
export const NotificationCategorySchema = z.enum([
  'member_warn_80',
  'member_warn_95',
  'member_over_100',
  'member_over_repeat',
  'pool_low',
  'weekly_summary',
]);
export const IngestRejectCodeSchema = z.enum([
  'invalid_schema',
  'future_timestamp',
  'too_old',
  'ignored_byom',
]);
export const ErrorCodeSchema = z.enum([
  'bad_request',
  'unauthorized',
  'forbidden',
  'csrf_rejected',
  'not_found',
  'conflict',
  'family_seat_limit_reached',
  'protected_admin_removal',
  'ingest_conflict_retry',
  'service_unavailable',
  'payload_too_large',
  'internal_error',
]);

/**
 * Trim and lowercase a raw Google email input, returning null for blank/empty values
 * or an error when the value is not a valid email address.
 */
export function normalizeGoogleEmail(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, message: 'google_email must be a string' };
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return { ok: true, value: null };
  if (trimmed.length > 254 || !EMAIL_RE.test(trimmed)) {
    return { ok: false, message: 'Invalid google_email format' };
  }
  return { ok: true, value: trimmed };
}

// ---------------------------------------------------------------------------
// Core Data Contract Schemas
// ---------------------------------------------------------------------------

export const ModelPriceSourceSchema = z.enum(['upstream', 'custom']);

export const ModelRateEntrySchema = z.strictObject({
  pool_id: PoolIdSchema,
  input_per_1m_usd: z.number().min(0),
  cache_read_per_1m_usd: z.number().min(0),
  cache_creation_per_1m_usd: z.number().min(0),
  output_per_1m_usd: z.number().min(0),
  quota_multiplier: z.number().gt(0).max(20),
  price_source: ModelPriceSourceSchema.optional(),
});

export const UpstreamProviderIdSchema = z.enum(['google', 'anthropic']);

export const UpstreamScheduledOverrideSchema = z.strictObject({
  effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD'),
  input_per_1m_usd: z.number().min(0).optional(),
  cache_read_per_1m_usd: z.number().min(0).optional(),
  cache_creation_per_1m_usd: z.number().min(0).optional(),
  output_per_1m_usd: z.number().min(0).optional(),
});

export const UpstreamModelPriceEntrySchema = z.strictObject({
  pool_id: PoolIdSchema,
  input_per_1m_usd: z.number().min(0),
  cache_read_per_1m_usd: z.number().min(0),
  cache_creation_per_1m_usd: z.number().min(0),
  output_per_1m_usd: z.number().min(0),
  deprecated: z.boolean().optional(),
  scheduled_overrides: z.array(UpstreamScheduledOverrideSchema).optional(),
});

export const UpstreamResolvedPriceSchema = z.strictObject({
  pool_id: PoolIdSchema,
  input_per_1m_usd: z.number().min(0),
  cache_read_per_1m_usd: z.number().min(0),
  cache_creation_per_1m_usd: z.number().min(0),
  output_per_1m_usd: z.number().min(0),
  deprecated: z.boolean().optional(),
});

export const UpstreamProviderSyncMetaSchema = z.strictObject({
  provider: UpstreamProviderIdSchema,
  pool_id: PoolIdSchema,
  etag: z.string().nullable(),
  fetched_at: UtcIsoSchema,
  model_count: z.number().int().min(0),
  status: z.enum(['ok', 'not_modified', 'error']),
  error: z.string().nullable().optional(),
});

export const UpstreamPriceCatalogSchema = z.strictObject({
  schema_version: z.literal('1.0.0'),
  parser_version: z.number().int().min(1).optional(),
  source: z.literal('models.dev/v2.0'),
  synced_at: UtcIsoSchema.nullable(),
  last_attempt_at: UtcIsoSchema,
  providers: z.partialRecord(UpstreamProviderIdSchema, UpstreamProviderSyncMetaSchema),
  models: z.record(z.string().min(1).max(128), UpstreamModelPriceEntrySchema),
});

export const UpstreamSyncStatusSchema = z.strictObject({
  source: z.literal('models.dev/v2.0'),
  synced_at: UtcIsoSchema.nullable(),
  last_attempt_at: UtcIsoSchema.nullable(),
  model_count: z.number().int().min(0),
  providers: z.array(UpstreamProviderSyncMetaSchema),
});

export const ModelRatesSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    updated_at: UtcIsoSchema,
    effort_suffix_regex: z
      .string()
      .min(1)
      .max(256)
      .refine(
        isSafeEffortSuffixRegex,
        'effort_suffix_regex must be a valid ReDoS-safe regex without nested quantifiers, quantified alternations, or {n} repetitions',
      ),
    ignored_patterns: z
      .array(
        z
          .string()
          .min(1)
          .max(128)
          .refine(
            (p) => p.replace(/\*+/g, '*').split('*').length - 1 <= 4,
            'Each ignored pattern may contain at most 4 wildcards',
          ),
      )
      .max(64),
    fallback_rate: ModelRateEntrySchema,
    aliases: z.record(z.string().min(1).max(128), z.string().min(1).max(128)),
    models: z
      .record(z.string().min(1).max(128), ModelRateEntrySchema)
      .refine((m) => Object.keys(m).length >= 1, 'models must contain at least one model'),
  })
  .superRefine((data, ctx) => {
    const normalizedModelKeys = new Set(
      Object.keys(data.models).map((k) => k.trim().toLowerCase()),
    );
    for (const [aliasKey, target] of Object.entries(data.aliases)) {
      const normTarget = target.trim().toLowerCase();
      if (!normalizedModelKeys.has(normTarget)) {
        ctx.addIssue({
          code: 'custom',
          path: ['aliases', aliasKey],
          message: `aliases[${aliasKey}] references unknown model '${normTarget}'`,
        });
      }
    }
  });

const FairnessConfigBaseSchema = z.object({
  tail_7d_enabled: z.boolean(),
  tail_7d_hours: z.number().int().min(1).max(72),
  pool_low_pct: z
    .number()
    .refine(
      (v) =>
        v === 0 ||
        (Number.isInteger(v) && v >= POOL_LOW_THRESHOLD_MIN && v <= POOL_LOW_THRESHOLD_MAX),
      {
        message: 'Must be 0 (disabled) or an integer between 1 and 80',
      },
    )
    .optional(),
  pool_low_thresholds_pct: z
    .array(z.number().int().min(POOL_LOW_THRESHOLD_MIN).max(POOL_LOW_THRESHOLD_MAX))
    .max(POOL_LOW_THRESHOLD_MAX_COUNT)
    .refine((arr) => new Set(arr).size === arr.length, {
      message: 'pool_low_thresholds_pct must not contain duplicate values',
    })
    .optional(),
  warn_pct: z.number().min(70).max(89),
  near_limit_pct: z.number().min(90).max(99),
  overspend_step_pct: z.number().min(1).max(5),
  overspend_repeat_minutes: z.number().int().min(5).max(15),
  state_cache_seconds: z.number().int().min(300).max(900),
});

export const FairnessConfigSchema = FairnessConfigBaseSchema.refine(
  (f) => f.warn_pct < f.near_limit_pct && f.near_limit_pct < 100,
  {
    message: 'Must satisfy warn_pct < near_limit_pct < 100',
    path: ['near_limit_pct'],
  },
);

export const WecomNotifierConfigSchema = z.strictObject({
  enabled: z.boolean(),
  webhook_url: z.string().optional(),
  webhook_url_env: z.string().optional(),
  has_webhook_url: z.boolean().optional(),
  clear_webhook_url: z.boolean().optional(),
});

export const FeishuNotifierConfigSchema = z.strictObject({
  enabled: z.boolean(),
  webhook_url: z.string().optional(),
  signing_secret: z.string().nullable().optional(),
  webhook_url_env: z.string().optional(),
  signing_secret_env: z.string().nullable().optional(),
  has_webhook_url: z.boolean().optional(),
  has_signing_secret: z.boolean().optional(),
  clear_webhook_url: z.boolean().optional(),
  clear_signing_secret: z.boolean().optional(),
});

export const TelegramNotifierConfigSchema = z.strictObject({
  enabled: z.boolean(),
  bot_token: z.string().optional(),
  bot_token_env: z.string().optional(),
  chat_id: z.string(),
  has_bot_token: z.boolean().optional(),
  clear_bot_token: z.boolean().optional(),
});

export const GenericWebhookNotifierConfigSchema = z.strictObject({
  enabled: z.boolean(),
  url: z.string().optional(),
  url_env: z.string().optional(),
  has_url: z.boolean().optional(),
  clear_url: z.boolean().optional(),
});

export const NotifiersConfigSchema = z.strictObject({
  wecom_webhook: WecomNotifierConfigSchema.optional(),
  feishu_webhook: FeishuNotifierConfigSchema.optional(),
  telegram_bot: TelegramNotifierConfigSchema.optional(),
  generic_webhook: GenericWebhookNotifierConfigSchema.optional(),
});

export const GroupConfigSchema = z.object({
  schema_version: SchemaVersionSchema,
  group_name: z
    .string()
    .max(64)
    .refine((s) => s.trim().length >= 1, 'group_name must be 1..64 non-blank characters'),
  plan_tier: PlanTierSchema,
  share_mode: ShareModeSchema.optional(),
  fairness: FairnessConfigSchema,
  retention_days: z.number().int().min(7).max(90),
  notifiers: NotifiersConfigSchema,
});

export const UsageEventInputSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  event_id: z.string().regex(EVENT_ID_RE, 'event_id must be a 64-char lowercase hex SHA-256'),
  os: DeviceOSSchema,
  client_app: ClientAppSchema,
  model: z
    .string()
    .min(1)
    .max(128)
    .refine((s) => s.trim().length > 0, 'model cannot be blank'),
  input_tokens: z.number().int().min(0).max(MAX_TOKENS_PER_EVENT),
  cache_read_tokens: z.number().int().min(0).max(MAX_TOKENS_PER_EVENT),
  cache_creation_tokens: z.number().int().min(0).max(MAX_TOKENS_PER_EVENT),
  output_tokens: z.number().int().min(0).max(MAX_TOKENS_PER_EVENT),
  event_ts: UtcIsoSchema,
});

export const IngestBatchRequestSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    batch_id: z.string().min(8).max(96).regex(BATCH_ID_RE).optional(),
    client_sent_at: UtcIsoSchema,
    logs_flushed_until: UtcIsoSchema,
    agent_version: z.string().min(1).max(32),
    is_backfill: z.boolean(),
    backfill_id: z.string().regex(BACKFILL_ID_RE).nullish(),
    // Validated per-item against UsageEventInputSchema by Server so invalid items land in rejected[]
    // Empty array is allowed for live idle watermark heartbeats (is_backfill: false)
    events: z.array(z.unknown()).max(MAX_INGEST_EVENTS),
  })
  .refine((d) => !d.backfill_id || d.is_backfill, {
    message: 'backfill_id is only allowed when is_backfill is true',
    path: ['backfill_id'],
  })
  .refine((d) => !d.is_backfill || d.events.length >= 1, {
    message: 'events must contain at least 1 item when is_backfill is true',
    path: ['events'],
  });

export const QuotaAnchorItemSchema = z.strictObject({
  pool_id: PoolIdSchema,
  window_type: WindowTypeSchema,
  remaining_pct: z.number().min(0).max(100),
  reset_at: UtcIsoSchema.nullable(),
  observed_at: UtcIsoSchema,
  source: z.enum(['t3_cache', 'agy_cli']),
  account_verified: z.literal(true),
});

export const QuotaAnchorBatchRequestSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    logs_flushed_until: UtcIsoSchema,
    anchors: z.array(QuotaAnchorItemSchema).min(1).max(4),
  })
  .refine(
    (d) => {
      const seen = new Set<string>();
      for (const a of d.anchors) {
        const key = `${a.pool_id}:${a.window_type}`;
        if (seen.has(key)) return false;
        seen.add(key);
      }
      return true;
    },
    {
      message: 'Duplicate (pool_id, window_type) pair in anchors',
      path: ['anchors'],
    },
  );

export const NotificationEventSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  notif_id: z.string().min(8).max(64),
  dedupe_key: z.string().min(4).max(128),
  severity: NotificationSeveritySchema,
  category: NotificationCategorySchema,
  title: z.string().min(1).max(120),
  summary_markdown: z.string().min(1).max(2000),
  target_user_id: z.string().nullable(),
  pool_id: PoolIdSchema.nullable(),
  window_type: WindowTypeSchema.nullable(),
  created_at: UtcIsoSchema,
});

// ---------------------------------------------------------------------------
// Admin API Input Schemas
// ---------------------------------------------------------------------------

const OptionalGoogleEmailSchema = z
  .string()
  .refine((raw) => {
    const trimmed = raw.trim().toLowerCase();
    return trimmed === '' || (trimmed.length <= 254 && EMAIL_RE.test(trimmed));
  }, 'Invalid google_email format')
  .nullish();

export const MAX_FAMILY_MEMBERS = 6;
export const MAX_INVITED_MEMBERS = 5;

const RequiredGoogleEmailSchema = z.string().refine((raw) => {
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 && trimmed.length <= 254 && EMAIL_RE.test(trimmed);
}, 'Invalid google_email format');

export const CreatePersonInputSchema = z.strictObject({
  display_name: z.string().trim().min(1).max(32),
  emails: z.array(RequiredGoogleEmailSchema).max(20).optional(),
  issue_web_link: z.boolean().optional(),
});

export const UpdatePersonInputSchema = z.strictObject({
  display_name: z.string().trim().min(1).max(32).optional(),
  add_emails: z.array(RequiredGoogleEmailSchema).max(20).optional(),
  remove_emails: z.array(RequiredGoogleEmailSchema).max(20).optional(),
  rotate_web_token: z.boolean().optional(),
});

export const InitialMemberInputSchema = z.object({
  user_id: z.union([z.literal(''), z.string().trim().regex(USER_ID_RE)]).nullish(),
  person_id: z.union([z.literal(''), z.string().trim().regex(PERSON_ID_RE)]).nullish(),
  display_name: z.string().trim().min(1).max(32).optional(),
  google_email: OptionalGoogleEmailSchema,
  role: z.literal('admin').optional(),
  status: z.enum(['active', 'paused']).optional(),
});

export const CreateGroupInputSchema = z
  .object({
    group_id: z.union([z.literal(''), z.string().trim().regex(GROUP_OR_DEVICE_ID_RE)]).nullish(),
    name: z.string().trim().min(1).max(64).optional(),
    group_name: z.string().trim().min(1).max(64).optional(),
    plan_tier: PlanTierSchema.optional(),
    initial_member: InitialMemberInputSchema,
  })
  .refine((d) => Boolean(d.name || d.group_name), {
    message: 'name or group_name must be 1..64 non-blank characters',
    path: ['name'],
  });

export const UpdateGroupInputSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  group_name: z.string().trim().min(1).max(64).optional(),
  plan_tier: PlanTierSchema.optional(),
  status: GroupStatusSchema.optional(),
  share_mode: ShareModeSchema.optional(),
  retention_days: z.number().int().min(7).max(90).optional(),
  fairness: FairnessConfigBaseSchema.partial().optional(),
  notifiers: NotifiersConfigSchema.optional(),
});

export const CreateMemberInputSchema = z
  .object({
    group_id: z.string().regex(GROUP_OR_DEVICE_ID_RE).optional(),
    user_id: z.union([z.literal(''), z.string().trim().regex(USER_ID_RE)]).nullish(),
    person_id: z.union([z.literal(''), z.string().trim().regex(PERSON_ID_RE)]).nullish(),
    display_name: z.string().trim().min(1).max(32).optional(),
    google_email: OptionalGoogleEmailSchema,
    role: MemberRoleSchema.optional(),
    status: MemberStatusSchema.optional(),
    share_weight: z.number().min(0).max(1).optional(),
    issue_enroll_code: z.boolean().optional(),
    rotate_web_token: z.boolean().optional(),
  })
  .refine((d) => Boolean(d.person_id?.trim() || d.display_name?.trim()), {
    message: 'Either person_id or display_name must be provided',
    path: ['display_name'],
  });

export const UpdateMemberInputSchema = z.object({
  group_id: z.string().regex(GROUP_OR_DEVICE_ID_RE).optional(),
  display_name: z.string().trim().min(1).max(32).optional(),
  google_email: OptionalGoogleEmailSchema,
  role: MemberRoleSchema.optional(),
  status: MemberStatusSchema.optional(),
  share_weight: z.number().min(0).max(1).optional(),
});

export const ShareEntryInputSchema = z.object({
  user_id: z.string().min(1),
  percent: z.number().min(0).max(100),
});

export const UpdateSharesInputSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('equal'),
    shares: z.array(ShareEntryInputSchema).optional(),
  }),
  z.object({
    mode: z.literal('custom'),
    shares: z.array(ShareEntryInputSchema),
  }),
]);

export const IssueEnrollCodeInputSchema = z.object({
  ttl_minutes: z.number().min(1).max(1440).optional(),
});

export const RecentEventItemSchema = z.object({
  event_id: z.string(),
  event_ts: UtcIsoSchema,
  user_id: z.string(),
  display_name: z.string(),
  model: z.string(),
  pool_id: PoolIdSchema,
  client_app: z.string(),
  os: z.string(),
  input_tokens: z.number().int().min(0),
  cache_read_tokens: z.number().int().min(0),
  cache_creation_tokens: z.number().int().min(0),
  output_tokens: z.number().int().min(0),
  api_usd: z.number().min(0),
  quota_usd: z.number().min(0),
  quota_multiplier: z.number().positive(),
});

export const RecentEventsResponseSchema = z.object({
  group_id: z.string(),
  mode: BreakdownModeSchema.optional(),
  cycle: BreakdownCycleSchema,
  window_start: UtcIsoSchema,
  window_end: UtcIsoSchema,
  events: z.array(RecentEventItemSchema),
  next_cursor: z.string().nullable(),
  has_more: z.boolean(),
});

// ---------------------------------------------------------------------------
// Calibration Admin API Schemas (7D Quiet-Median Milestones + 5H Ratio Link)
// ---------------------------------------------------------------------------

export const UpdateWindowCapInputSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('manual'),
    cap_usd: z.number().finite().positive().max(1_000_000),
  }),
  z.object({
    mode: z.literal('auto'),
  }),
]);

export const CalibrationPriorSourceSchema = z.enum(['prev_cycle', 'preset']);

export const CalibrationQuietStatusSchema = z.enum([
  'ready',
  'not_joined',
  'idle_window',
  'below_threshold',
  'active_usage',
  'waiting_samples',
  'waiting_rebound',
  'waiting_flush',
]);

export const CalibrationSampleSchema = z.object({
  measured_at: UtcIsoSchema,
  p_used_pct: z.number().min(0).max(100),
  u_usd: z.number().min(0),
  implied_cap_usd: z.number().positive(),
  milestone_pct: z.number().int().min(0).max(100),
  is_diff_mode: z.boolean(),
});

export const CalibrationDropAlertSchema = z.object({
  active: z.boolean(),
  measured_cap_usd: z.number().positive().nullable(),
  deviation_pct: z.number().nullable(),
  measured_at: UtcIsoSchema.nullable(),
  p_used_pct: z.number().min(0).max(100).nullable(),
  u_usd: z.number().min(0).nullable(),
});

export const CalibrationGapsSchema = z.object({
  pre_trust_gap_pct: z.number().min(0).max(100).nullable(),
  syncing_pct: z.number().min(0).max(100).nullable(),
  not_joined_count: z.number().int().min(0),
});

export const CalibrationPointSchema = z.object({
  point_at: UtcIsoSchema,
  cap_usd: z.number().positive(),
  p_used_pct: z.number().min(0).max(100),
  p_measured_pct: z.number().min(0).max(100),
  u_measured_usd: z.number().min(0),
  alert: z.boolean(),
  not_joined_count: z.number().int().min(0),
});

export const CalibrationCycleRecordSchema = z.object({
  cycle_start_at: UtcIsoSchema,
  cycle_end_at: UtcIsoSchema.nullable(),
  prior_cap_usd: z.number().positive(),
  prior_source: CalibrationPriorSourceSchema,
  cap_usd: z.number().positive(),
  u_measured_usd: z.number().min(0),
  p_measured_pct: z.number().min(0).max(100),
  deviation_pct: z.number().nullable(),
  finalized_at: UtcIsoSchema,
});

export const Calibration7dDetailSchema = z.object({
  pool_id: PoolIdSchema,
  cap_usd: z.number().positive(),
  cap_source: CapSourceSchema,
  manual_locked: z.boolean(),
  preset_cap_usd: z.number().positive(),
  prior_cap_usd: z.number().positive(),
  prior_source: CalibrationPriorSourceSchema,
  cycle_start_at: UtcIsoSchema.nullable(),
  cycle_end_at: UtcIsoSchema.nullable(),
  is_full_cycle: z.boolean(),
  trust_start_at: UtcIsoSchema.nullable(),
  p_now_pct: z.number().min(0).max(100).nullable(),
  u_total_usd: z.number().min(0),
  u_post_usd: z.number().min(0),
  p_delta_pct: z.number().min(0).max(100).nullable(),
  last_calibrated_step: z.number().int().min(0).max(6),
  next_milestone_pct: z.number().int().min(15).max(90).nullable(),
  quiet_status: CalibrationQuietStatusSchema,
  not_joined_count: z.number().int().min(0),
  device_readings_count: z.number().int().min(0),
  device_spread_pp: z.number().min(0).nullable(),
  device_spread_warning: z.boolean(),
  last_sample: CalibrationSampleSchema.nullable(),
  drop_alert: CalibrationDropAlertSchema,
  gaps: CalibrationGapsSchema,
  points: z.array(CalibrationPointSchema),
  cycles: z.array(CalibrationCycleRecordSchema),
});

export const Calibration5hDetailSchema = z.object({
  pool_id: PoolIdSchema,
  cap_usd: z.number().positive(),
  cap_source: CapSourceSchema,
  manual_locked: z.boolean(),
  linked_to_7d: z.boolean(),
  ratio_of_7d: z.number().positive(),
  derived_cap_usd: z.number().positive(),
  p_now_pct: z.number().min(0).max(100).nullable(),
  reset_at: UtcIsoSchema.nullable(),
  idle: z.boolean(),
  device_readings_count: z.number().int().min(0),
  device_spread_pp: z.number().min(0).nullable(),
});

export const AdminCalibrationResponseSchema = z.object({
  group_id: z.string(),
  server_time_utc: UtcIsoSchema,
  pools: z.object({
    gemini: z.object({
      w5h: Calibration5hDetailSchema,
      w7d: Calibration7dDetailSchema,
    }),
    '3p': z.object({
      w5h: Calibration5hDetailSchema,
      w7d: Calibration7dDetailSchema,
    }),
  }),
});
