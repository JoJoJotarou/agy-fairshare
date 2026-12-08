import { Hono, type Context } from 'hono';
import {
  authenticateAny,
  authenticateDevice,
  authenticateWebSession,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  extractBearerToken,
  isAdminBearerToken,
  parseCookie,
  randomTokenHex,
  redeemEnrollCodeAtomic,
  SESSION_COOKIE_NAME,
  sha256Hex,
  verifyCsrf,
} from './auth.js';
import { calibrationKvKey, processAnchorForWindow } from './calibration.js';
import {
  BACKFILL_ID_RE,
  EVENT_ID_RE,
  GROUP_OR_DEVICE_ID_RE,
  isValidIanaTimezone,
  isValidUtcIso,
  normalizeGoogleEmail,
  parseUtcMs,
  POOLS,
  round2,
  round4,
  SCHEMA_VER_RE,
  TIER_PRESETS,
  toUtcIso,
  USER_ID_RE,
  validateGroupConfig,
  WINDOWS,
} from './defaults.js';
import {
  mergeNotifiersConfig,
  redactGroupConfigForClient,
  runInstantUserAlerts,
  sendTestNotifications,
  validateNotifierConfigForGroup,
  type AcceptedEventDelta,
} from './notify.js';
import { MAX_TOKENS_PER_EVENT, priceUsageEvent, validateModelRates } from './pricing.js';
import {
  buildBumpStateVersionStatements,
  buildInitGroupStatements,
  buildStateEtag,
  getGlobalModelRates,
  getGroupConfig,
  getModelRates,
  getOrComputeBreakdown,
  getOrComputeGroupState,
  projectUserState,
} from './state.js';
import type {
  AuthContext,
  BackfillRollbackResponse,
  ClientApp,
  DeviceOS,
  DeviceRecord,
  Env,
  ErrorCode,
  GroupConfig,
  GroupStatus,
  GroupSummary,
  IngestBatchResponse,
  IngestRejectedItem,
  MemberDbRow,
  MemberRecord,
  MemberRole,
  MemberStatus,
  ModelRates,
  PlanTier,
  PoolId,
  QuotaAnchorItem,
  QuotaWindowRecord,
  ShareMode,
  UsageEventInput,
  WindowType,
} from './types.js';

export interface AppOptions {
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

const MAX_INGEST_BYTES = 256 * 1024;
const MAX_INGEST_EVENTS = 200;
const INGEST_CHUNK_ROWS = 7; // 7 rows * 13 per-row cols + 8 shared params = 99 params <= D1 100-param limit (29 stmts max for 200 events)
const SESSION_TTL_SECONDS = 7 * 86400;
const ENROLL_TTL_SECONDS = 24 * 3600;
const MAX_FUTURE_WATERMARK_MS = 5 * 60_000; // 5 minutes
const MAX_CRON_D1_CALLS = 40; // Strictly under Cloudflare D1 Free 50-call invocation limit

const VALID_OS = new Set<DeviceOS>(['macos', 'windows', 'linux']);
const VALID_APPS = new Set<ClientApp>([
  'antigravity-app',
  'antigravity-ide',
  'antigravity-cli',
  't3-code',
  'acp-other',
]);
const VALID_POOLS = new Set<PoolId>(['gemini', '3p']);
const VALID_WINDOWS = new Set<WindowType>(['5h', '7d']);
const VALID_ROLES = new Set<MemberRole>(['admin', 'member']);
const VALID_STATUSES = new Set<MemberStatus>(['active', 'paused', 'removed']);
const VALID_TIERS = new Set<PlanTier>(['pro_1x', 'ultra_5x', 'ultra_20x', 'custom']);
const ALLOWED_EVENT_KEYS = new Set([
  'schema_version',
  'event_id',
  'os',
  'client_app',
  'model',
  'input_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'output_tokens',
  'event_ts',
]);

type HttpStatus = 200 | 201 | 204 | 304 | 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500;

function jsonError(c: Context<{ Bindings: Env }>, status: HttpStatus, error: ErrorCode, message: string) {
  return c.json({ error, message }, status as 400);
}

async function parseJsonBody(req: Request): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    const data = await req.json();
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

function validateUsageEventItem(item: unknown): { ok: true; event: UsageEventInput } | { ok: false; eventId: string | null; message: string } {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { ok: false, eventId: null, message: 'Event must be an object' };
  }
  const obj = item as Record<string, unknown>;
  const eventId = typeof obj.event_id === 'string' ? obj.event_id : null;

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_EVENT_KEYS.has(key)) {
      return { ok: false, eventId, message: `Unexpected field: ${key}` };
    }
  }
  if (typeof obj.schema_version !== 'string' || !SCHEMA_VER_RE.test(obj.schema_version)) {
    return { ok: false, eventId, message: 'Invalid schema_version' };
  }
  if (typeof obj.event_id !== 'string' || !EVENT_ID_RE.test(obj.event_id)) {
    return { ok: false, eventId, message: 'Invalid event_id (must be 64 lowercase hex chars)' };
  }
  if (!VALID_OS.has(obj.os as DeviceOS)) {
    return { ok: false, eventId, message: 'Invalid os' };
  }
  if (!VALID_APPS.has(obj.client_app as ClientApp)) {
    return { ok: false, eventId, message: 'Invalid client_app' };
  }
  if (typeof obj.model !== 'string' || obj.model.trim().length < 1 || obj.model.length > 128) {
    return { ok: false, eventId, message: 'Invalid model' };
  }
  for (const tokField of [
    'input_tokens',
    'cache_read_tokens',
    'cache_creation_tokens',
    'output_tokens',
  ] as const) {
    const v = obj[tokField];
    if (
      typeof v !== 'number' ||
      !Number.isSafeInteger(v) ||
      v < 0 ||
      v > MAX_TOKENS_PER_EVENT
    ) {
      return {
        ok: false,
        eventId,
        message: `Invalid ${tokField} (must be integer in [0, ${MAX_TOKENS_PER_EVENT}])`,
      };
    }
  }
  if (!isValidUtcIso(obj.event_ts)) {
    return { ok: false, eventId, message: 'Invalid event_ts (must be UTC ISO YYYY-MM-DDTHH:MM:SSZ)' };
  }

  return { ok: true, event: obj as unknown as UsageEventInput };
}

async function resolveTargetGroupId(
  db: D1Database,
  auth: AuthContext,
  requestedGroupId: string | null | undefined,
): Promise<{ ok: true; groupId: string } | { ok: false; status: 403 | 404; error: ErrorCode; message: string }> {
  const reqId = requestedGroupId?.trim() || null;

  if (auth.kind === 'device') {
    if (reqId && reqId !== auth.groupId) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden',
        message: 'Device token is strictly scoped to its enrolled group',
      };
    }
    return { ok: true, groupId: auth.groupId! };
  }

  if (auth.kind === 'web_session' && auth.authMethod !== 'admin_token') {
    if (reqId && reqId !== auth.groupId) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden',
        message: 'Member session is scoped to its assigned group',
      };
    }
    return { ok: true, groupId: auth.groupId! };
  }

  // AdminBearerAuth or admin_token web session
  const candidateId = reqId ?? auth.groupId;
  if (candidateId) {
    const row = await db
      .prepare(`SELECT group_id FROM groups WHERE group_id = ? AND status = 'active'`)
      .bind(candidateId)
      .first<{ group_id: string }>();
    if (!row) {
      return { ok: false, status: 404, error: 'not_found', message: `Active group '${candidateId}' not found` };
    }
    return { ok: true, groupId: row.group_id };
  }

  const firstGroup = await db
    .prepare(`SELECT group_id FROM groups WHERE status = 'active' ORDER BY created_at ASC, group_id ASC LIMIT 1`)
    .first<{ group_id: string }>();
  if (!firstGroup) {
    return { ok: false, status: 404, error: 'not_found', message: 'No active family group exists yet' };
  }
  return { ok: true, groupId: firstGroup.group_id };
}

async function requireAdmin(
  c: Context<{ Bindings: Env }>,
  nowIso: string,
  mutating: boolean,
): Promise<{ ok: true; auth: AuthContext } | { ok: false; response: Response }> {
  const auth = await authenticateAny(c.req.raw, c.env, nowIso);
  if (!auth) {
    return { ok: false, response: jsonError(c, 401, 'unauthorized', 'Authentication required') };
  }
  if (auth.kind === 'device' || auth.role !== 'admin') {
    return { ok: false, response: jsonError(c, 403, 'forbidden', 'Admin privileges required') };
  }
  if (mutating && auth.kind === 'web_session' && !verifyCsrf(c.req.raw)) {
    return {
      ok: false,
      response: jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed'),
    };
  }
  return { ok: true, auth };
}

/**
 * P1-1: Atomic SQL guard for cookie-authenticated admin mutations inside db.batch().
 */
function buildAdminSessionGuardClause(
  auth: AuthContext,
  nowIso: string,
): { sql: string; binds: unknown[] } {
  if (auth.kind !== 'web_session' || !auth.sessionHash) {
    return { sql: '', binds: [] };
  }
  return {
    sql: ` AND EXISTS (
      SELECT 1 FROM web_sessions s
      LEFT JOIN members m ON m.group_id = s.group_id AND m.user_id = s.user_id
      LEFT JOIN groups g ON g.group_id = s.group_id
      WHERE s.session_hash = ?
        AND s.expires_at > ?
        AND (
          s.auth_method = 'admin_token'
          OR (
            m.status IS NOT NULL AND m.status != 'removed'
            AND g.status = 'active'
            AND m.role = 'admin'
            AND m.web_token_hash IS NOT NULL
            AND s.credential_hash = m.web_token_hash
          )
        )
    )`,
    binds: [auth.sessionHash, nowIso],
  };
}

function buildAdminSessionVerifyStmt(
  db: D1Database,
  auth: AuthContext,
  nowIso: string,
): D1PreparedStatement | null {
  if (auth.kind !== 'web_session' || !auth.sessionHash) {
    return null;
  }
  return db
    .prepare(
      `UPDATE web_sessions
       SET expires_at = expires_at
       WHERE session_hash = ?
         AND expires_at > ?
         AND (
           auth_method = 'admin_token'
           OR EXISTS (
             SELECT 1 FROM members m
             JOIN groups g ON g.group_id = m.group_id
             WHERE m.group_id = web_sessions.group_id
               AND m.user_id = web_sessions.user_id
               AND m.status != 'removed'
               AND g.status = 'active'
               AND m.role = 'admin'
               AND m.web_token_hash IS NOT NULL
               AND web_sessions.credential_hash = m.web_token_hash
           )
         )`,
    )
    .bind(auth.sessionHash, nowIso);
}

async function rejectRevokedAdminSession(
  c: Context<{ Bindings: Env }>,
  nowIso: string,
): Promise<Response> {
  const cookieToken = parseCookie(c.req.header('cookie') ?? null, SESSION_COOKIE_NAME);
  if (cookieToken) {
    const stillValid = await authenticateWebSession(c.env.DB, cookieToken, nowIso, c.env);
    if (stillValid && stillValid.role !== 'admin') {
      return jsonError(c, 403, 'forbidden', 'Admin privileges revoked');
    }
  }
  return jsonError(c, 401, 'unauthorized', 'Session expired, rotated, or member removed');
}

function toMemberRecord(row: MemberDbRow, activeWeightSum = 0): MemberRecord {
  const effectiveSharePct =
    row.status === 'active' && row.share_weight > 0 && activeWeightSum > 0
      ? round2((row.share_weight / activeWeightSum) * 100)
      : 0;
  return {
    user_id: row.user_id,
    display_name: row.display_name,
    google_email: row.google_email ?? null,
    role: row.role,
    status: row.status,
    share_weight: row.share_weight,
    effective_share_pct: effectiveSharePct,
    has_web_link: Boolean(row.web_token_hash),
    joined_at: row.joined_at,
  };
}

function toMemberRecordsWithNormalizedShares(rows: MemberDbRow[]): MemberRecord[] {
  let total = 0;
  for (const r of rows) {
    if (r.status === 'active' && r.share_weight > 0) {
      total += r.share_weight;
    }
  }
  return rows.map((r) => toMemberRecord(r, total));
}

function generateGroupId(): string {
  return `grp_${randomTokenHex(5)}`;
}

function generateUserId(): string {
  return `usr_${randomTokenHex(4)}`;
}

async function assertAtLeastOneActiveWeightedMember(
  db: D1Database,
  groupId: string,
  overrideUser: { user_id: string; status: MemberStatus; share_weight: number },
): Promise<boolean> {
  const res = await db
    .prepare(`SELECT user_id, status, share_weight FROM members WHERE group_id = ?`)
    .bind(groupId)
    .all<{ user_id: string; status: MemberStatus; share_weight: number }>();

  const rows = new Map<string, { status: MemberStatus; share_weight: number }>();
  for (const r of res.results ?? []) {
    rows.set(r.user_id, { status: r.status, share_weight: r.share_weight });
  }
  rows.set(overrideUser.user_id, {
    status: overrideUser.status,
    share_weight: overrideUser.share_weight,
  });

  for (const m of rows.values()) {
    if (m.status === 'active' && m.share_weight > 0) {
      return true;
    }
  }
  return false;
}

function buildPresetCapSyncStatements(
  db: D1Database,
  groupId: string,
  planTier: PlanTier,
  nowIso: string,
  guardSql = '',
  guardBinds: unknown[] = [],
): D1PreparedStatement[] {
  const preset = TIER_PRESETS[planTier] ?? TIER_PRESETS.ultra_5x;
  const stmts: D1PreparedStatement[] = [];
  for (const pool of POOLS) {
    for (const win of WINDOWS) {
      stmts.push(
        db
          .prepare(
            `UPDATE quota_windows
             SET cap_usd = ?, updated_at = ?
             WHERE group_id = ? AND pool_id = ? AND window_type = ? AND cap_source = 'preset'${guardSql}`,
          )
          .bind(preset[pool][win], nowIso, groupId, pool, win, ...guardBinds),
      );
    }
  }
  return stmts;
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('UNIQUE') || msg.includes('PRIMARY KEY');
}

function isForeignKeyConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('FOREIGN KEY');
}

export function createApp(options: AppOptions = {}) {
  const getNow = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl ?? fetch;

  const app = new Hono<{ Bindings: Env }>();

  // Security headers across all responses + strict no-store on sensitive endpoints
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    const p = c.req.path;
    if (
      p.startsWith('/v1/admin/') ||
      p.startsWith('/v1/auth/') ||
      p.startsWith('/v1/me/') ||
      p === '/v1/groups'
    ) {
      c.header('Cache-Control', 'no-store');
    }
  });

  app.onError((err, c) => {
    console.error('Unhandled hub error:', err);
    return jsonError(c, 500, 'internal_error', 'Internal server error');
  });

  // -------------------------------------------------------------------------
  // GET /v1/health
  // -------------------------------------------------------------------------
  app.get('/v1/health', (c) => {
    return c.json({
      ok: true,
      service: 'agy-fairshare-hub',
      version: '2.1.0',
      server_time_utc: toUtcIso(getNow()),
    });
  });

  // -------------------------------------------------------------------------
  // POST /v1/enroll (atomic single-use enroll code -> scoped device_token)
  // -------------------------------------------------------------------------
  app.post('/v1/enroll', async (c) => {
    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;
    const allowed = new Set(['group_id', 'enroll_code', 'device_id', 'os', 'agent_version']);
    for (const k of Object.keys(body)) {
      if (!allowed.has(k)) {
        return jsonError(c, 400, 'bad_request', `Unexpected field: ${k}`);
      }
    }

    if (typeof body.enroll_code !== 'string' || body.enroll_code.length < 16) {
      return jsonError(c, 400, 'bad_request', 'enroll_code must be a string of at least 16 chars');
    }
    if (typeof body.device_id !== 'string' || !GROUP_OR_DEVICE_ID_RE.test(body.device_id)) {
      return jsonError(c, 400, 'bad_request', 'Invalid device_id format');
    }
    if (!VALID_OS.has(body.os as DeviceOS)) {
      return jsonError(c, 400, 'bad_request', 'Invalid os');
    }
    if (
      typeof body.agent_version !== 'string' ||
      body.agent_version.length < 1 ||
      body.agent_version.length > 32
    ) {
      return jsonError(c, 400, 'bad_request', 'agent_version must be 1..32 chars');
    }
    if (body.group_id !== undefined) {
      if (typeof body.group_id !== 'string' || !GROUP_OR_DEVICE_ID_RE.test(body.group_id)) {
        return jsonError(c, 400, 'bad_request', 'Invalid group_id format');
      }
    }

    const nowIso = toUtcIso(getNow());
    const result = await redeemEnrollCodeAtomic(c.env.DB, {
      enrollCode: body.enroll_code,
      requestedGroupId: body.group_id as string | undefined,
      deviceId: body.device_id,
      os: body.os as DeviceOS,
      agentVersion: body.agent_version,
      nowIso,
    });

    if (!result.ok) {
      return jsonError(c, result.status, result.error, result.message);
    }

    return c.json({
      group_id: result.group_id,
      group_name: result.group_name,
      user_id: result.user_id,
      google_email: result.google_email,
      device_id: result.device_id,
      device_token: result.device_token,
      enrolled_at: result.enrolled_at,
    });
  });

  // -------------------------------------------------------------------------
  // POST /v1/ingest
  // -------------------------------------------------------------------------
  app.post('/v1/ingest', async (c) => {
    const bearer = extractBearerToken(c.req.raw);
    if (!bearer) {
      return jsonError(c, 401, 'unauthorized', 'Device Bearer token required');
    }
    const auth = await authenticateDevice(c.env.DB, bearer);
    if (!auth || !auth.groupId || !auth.userId || !auth.deviceId) {
      return jsonError(c, 401, 'unauthorized', 'Invalid/revoked device token or removed member');
    }

    // Enforce 256KB payload cap BEFORE parsing JSON
    const contentLength = c.req.header('content-length');
    if (contentLength && Number(contentLength) > MAX_INGEST_BYTES) {
      return jsonError(c, 413, 'payload_too_large', 'Request body exceeds 256KB limit');
    }
    const rawBuf = await c.req.raw.arrayBuffer();
    if (rawBuf.byteLength > MAX_INGEST_BYTES) {
      return jsonError(c, 413, 'payload_too_large', 'Request body exceeds 256KB limit');
    }

    let bodyObj: Record<string, unknown>;
    try {
      const text = new TextDecoder().decode(rawBuf);
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonError(c, 400, 'bad_request', 'Batch envelope must be a JSON object');
      }
      bodyObj = parsed as Record<string, unknown>;
    } catch {
      return jsonError(c, 400, 'bad_request', 'Malformed JSON payload');
    }

    const allowedEnvelope = new Set([
      'schema_version',
      'client_sent_at',
      'logs_flushed_until',
      'agent_version',
      'is_backfill',
      'backfill_id',
      'events',
    ]);
    for (const k of Object.keys(bodyObj)) {
      if (!allowedEnvelope.has(k)) {
        return jsonError(c, 400, 'bad_request', `Unexpected envelope field: ${k}`);
      }
    }
    if (typeof bodyObj.schema_version !== 'string' || !SCHEMA_VER_RE.test(bodyObj.schema_version)) {
      return jsonError(c, 400, 'bad_request', 'Invalid envelope schema_version');
    }
    if (!isValidUtcIso(bodyObj.client_sent_at)) {
      return jsonError(c, 400, 'bad_request', 'Invalid client_sent_at');
    }
    if (!isValidUtcIso(bodyObj.logs_flushed_until)) {
      return jsonError(c, 400, 'bad_request', 'Invalid logs_flushed_until');
    }
    if (
      typeof bodyObj.agent_version !== 'string' ||
      bodyObj.agent_version.length < 1 ||
      bodyObj.agent_version.length > 32
    ) {
      return jsonError(c, 400, 'bad_request', 'Invalid agent_version');
    }
    if (typeof bodyObj.is_backfill !== 'boolean') {
      return jsonError(c, 400, 'bad_request', 'is_backfill must be a boolean');
    }
    let backfillId: string | null = null;
    if (bodyObj.backfill_id !== undefined && bodyObj.backfill_id !== null) {
      if (!bodyObj.is_backfill) {
        return jsonError(c, 400, 'bad_request', 'backfill_id is only allowed when is_backfill is true');
      }
      if (typeof bodyObj.backfill_id !== 'string' || !BACKFILL_ID_RE.test(bodyObj.backfill_id)) {
        return jsonError(
          c,
          400,
          'bad_request',
          'Invalid backfill_id (must match ^bf_[A-Za-z0-9_-]{8,48}$)',
        );
      }
      backfillId = bodyObj.backfill_id;
    }
    if (!Array.isArray(bodyObj.events)) {
      return jsonError(c, 400, 'bad_request', 'events must be an array');
    }
    if (bodyObj.events.length > MAX_INGEST_EVENTS) {
      return jsonError(
        c,
        413,
        'payload_too_large',
        `Batch exceeds max ${MAX_INGEST_EVENTS} events`,
      );
    }
    if (bodyObj.events.length < 1) {
      return jsonError(c, 400, 'bad_request', 'events array must contain at least 1 item');
    }

    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    if (parseUtcMs(bodyObj.logs_flushed_until) > nowMs + MAX_FUTURE_WATERMARK_MS) {
      return jsonError(c, 400, 'bad_request', 'logs_flushed_until exceeds server_now + 5m');
    }
    const clockSkewMs = Math.round(parseUtcMs(bodyObj.client_sent_at) - nowMs);

    const [groupConfig, modelRates] = await Promise.all([
      getGroupConfig(c.env.DB, auth.groupId),
      getModelRates(c.env.DB, auth.groupId),
    ]);

    const maxFutureMs = nowMs + 120_000;
    const minRetainedMs = nowMs - groupConfig.retention_days * 86400 * 1000;

    const rejected: IngestRejectedItem[] = [];
    let ignoredCount = 0;

    interface PreparedRow {
      event_id: string;
      client_app: ClientApp;
      model: string;
      pool_id: PoolId;
      input_tokens: number;
      cache_read_tokens: number;
      cache_creation_tokens: number;
      output_tokens: number;
      api_usd: number;
      quota_multiplier: number;
      quota_usd: number;
      is_unpriced: 0 | 1;
      event_ts: string;
    }

    const validRows: PreparedRow[] = [];
    const touchedPools = new Set<PoolId>();

    for (let idx = 0; idx < bodyObj.events.length; idx++) {
      const check = validateUsageEventItem(bodyObj.events[idx]);
      if (!check.ok) {
        rejected.push({
          index: idx,
          event_id: check.eventId,
          error_code: 'invalid_schema',
          message: check.message,
        });
        continue;
      }

      const ev = check.event;
      const evMs = parseUtcMs(ev.event_ts);
      if (evMs > maxFutureMs) {
        rejected.push({
          index: idx,
          event_id: ev.event_id,
          error_code: 'future_timestamp',
          message: 'event_ts exceeds server_now + 120s',
        });
        continue;
      }
      if (evMs < minRetainedMs) {
        rejected.push({
          index: idx,
          event_id: ev.event_id,
          error_code: 'too_old',
          message: `event_ts is older than retention_days (${groupConfig.retention_days}d)`,
        });
        continue;
      }

      const priced = priceUsageEvent(
        ev.model,
        {
          input_tokens: ev.input_tokens,
          cache_read_tokens: ev.cache_read_tokens,
          cache_creation_tokens: ev.cache_creation_tokens,
          output_tokens: ev.output_tokens,
        },
        modelRates,
      );

      if (priced.ignored) {
        ignoredCount += 1;
        continue;
      }

      if (
        !Number.isFinite(priced.api_usd) ||
        priced.api_usd < 0 ||
        !Number.isFinite(priced.quota_usd) ||
        priced.quota_usd < 0 ||
        !Number.isFinite(priced.quota_multiplier) ||
        priced.quota_multiplier <= 0
      ) {
        rejected.push({
          index: idx,
          event_id: ev.event_id,
          error_code: 'invalid_schema',
          message: 'Computed USD cost is not a finite non-negative number',
        });
        continue;
      }

      touchedPools.add(priced.pool_id);
      validRows.push({
        event_id: ev.event_id,
        client_app: ev.client_app,
        model: priced.canonical_model,
        pool_id: priced.pool_id,
        input_tokens: ev.input_tokens,
        cache_read_tokens: ev.cache_read_tokens,
        cache_creation_tokens: ev.cache_creation_tokens,
        output_tokens: ev.output_tokens,
        api_usd: priced.api_usd,
        quota_multiplier: priced.quota_multiplier,
        quota_usd: priced.quota_usd,
        is_unpriced: priced.is_unpriced,
        event_ts: ev.event_ts,
      });
    }

    const deviceActiveGuardSql = ` AND EXISTS (
      SELECT 1 FROM devices d
      JOIN members m ON m.group_id = d.group_id AND m.user_id = d.user_id
      JOIN groups g ON g.group_id = d.group_id
      WHERE d.group_id = ? AND d.device_id = ? AND d.token_hash = ?
        AND d.status = 'active' AND m.status != 'removed' AND g.status = 'active'
    )`;
    const deviceGuardBinds = [auth.groupId, auth.deviceId, auth.tokenHash!];

    // P1-1 + P1-5: Statement 0 atomically verifies active device/member/group AND updates heartbeat
    // (never advancing logs_flushed_until when is_backfill === true; monotonic otherwise).
    const batchStmts: D1PreparedStatement[] = [
      bodyObj.is_backfill
        ? c.env.DB.prepare(
            `UPDATE devices
             SET last_seen_at = ?,
                 agent_version = ?,
                 clock_skew_ms = ?
             WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'
               AND EXISTS (
                 SELECT 1 FROM members m
                 JOIN groups g ON g.group_id = m.group_id
                 WHERE m.group_id = devices.group_id AND m.user_id = devices.user_id
                   AND m.status != 'removed' AND g.status = 'active'
               )`,
          ).bind(
            nowIso,
            bodyObj.agent_version,
            clockSkewMs,
            auth.groupId,
            auth.deviceId,
            auth.tokenHash!,
          )
        : c.env.DB.prepare(
            `UPDATE devices
             SET last_seen_at = ?,
                 logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END,
                 agent_version = ?,
                 clock_skew_ms = ?
             WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'
               AND EXISTS (
                 SELECT 1 FROM members m
                 JOIN groups g ON g.group_id = m.group_id
                 WHERE m.group_id = devices.group_id AND m.user_id = devices.user_id
                   AND m.status != 'removed' AND g.status = 'active'
               )`,
          ).bind(
            nowIso,
            bodyObj.logs_flushed_until,
            bodyObj.logs_flushed_until,
            bodyObj.agent_version,
            clockSkewMs,
            auth.groupId,
            auth.deviceId,
            auth.tokenHash!,
          ),
    ];

    // P1-8 + P1-1: Chunked INSERT ... ON CONFLICT(group_id, event_id) DO NOTHING RETURNING
    // guarded by active device/member/group (5 rows * 13 cols + 7 shared = 72 params <= 100)
    const insertStmtCount = Math.ceil(validRows.length / INGEST_CHUNK_ROWS);

    for (let i = 0; i < validRows.length; i += INGEST_CHUNK_ROWS) {
      const chunk = validRows.slice(i, i + INGEST_CHUNK_ROWS);
      const placeholders = chunk
        .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .join(', ');
      const bindings: unknown[] = [];
      for (const r of chunk) {
        bindings.push(
          r.event_id,
          r.client_app,
          r.model,
          r.pool_id,
          r.input_tokens,
          r.cache_read_tokens,
          r.cache_creation_tokens,
          r.output_tokens,
          r.api_usd,
          r.quota_multiplier,
          r.quota_usd,
          r.is_unpriced,
          r.event_ts,
        );
      }
      batchStmts.push(
        c.env.DB.prepare(
          `WITH vals(
             event_id, client_app, model, pool_id,
             input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
             api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts
           ) AS (VALUES ${placeholders})
           INSERT INTO usage_events (
             group_id, event_id, user_id, device_id, client_app, model, pool_id,
             input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
             api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts, ingested_at, backfill_id
           )
           SELECT ?, event_id, ?, ?, client_app, model, pool_id,
                  input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
                  api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts, ?, ?
           FROM vals
           WHERE 1 = 1${deviceActiveGuardSql}
           ON CONFLICT(group_id, event_id) DO NOTHING
           RETURNING pool_id, event_ts, quota_usd`,
        ).bind(
          ...bindings,
          auth.groupId,
          auth.userId,
          auth.deviceId,
          nowIso,
          backfillId,
          ...deviceGuardBinds,
        ),
      );
    }

    // Advance state_version atomically inside the same batch when valid rows were processed
    if (validRows.length > 0) {
      batchStmts.push(
        ...buildBumpStateVersionStatements(
          c.env.DB,
          auth.groupId,
          nowIso,
          false,
          deviceActiveGuardSql,
          deviceGuardBinds,
        ),
      );
    }

    const batchResults = await c.env.DB.batch(batchStmts);

    // P1-1: If device/member/group became inactive concurrently, zero rows were written -> 401!
    if ((batchResults[0]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 401, 'unauthorized', 'Device revoked, member removed, or group archived');
    }

    const acceptedEvents: AcceptedEventDelta[] = [];
    const acceptedPools = new Set<PoolId>();
    let acceptedCount = 0;
    for (let i = 1; i <= insertStmtCount; i++) {
      const res = batchResults[i];
      const rows = (res?.results ?? []) as AcceptedEventDelta[];
      for (const r of rows) {
        acceptedPools.add(r.pool_id);
        acceptedEvents.push({
          pool_id: r.pool_id,
          event_ts: r.event_ts,
          quota_usd: Number(r.quota_usd ?? 0),
        });
      }
      acceptedCount += rows.length > 0 ? rows.length : (res?.meta?.changes ?? 0);
    }
    const duplicateCount = validRows.length - acceptedCount;
    const alertPools = acceptedPools.size > 0 ? Array.from(acceptedPools) : Array.from(touchedPools);

    // Bust group caches immediately after manual backfill batches so Web Dashboard updates right away
    if (bodyObj.is_backfill && acceptedCount > 0) {
      await c.env.DB.batch(
        buildBumpStateVersionStatements(
          c.env.DB,
          auth.groupId,
          nowIso,
          true,
          deviceActiveGuardSql,
          deviceGuardBinds,
        ),
      );
    }

    // Instant per-user strict alert evaluation via Q3 (async via waitUntil on Workers; awaited in tests without ExecutionContext)
    if (acceptedCount > 0 && alertPools.length > 0) {
      const alertTask = runInstantUserAlerts(
        c.env.DB,
        c.env,
        auth.groupId,
        auth.userId,
        alertPools,
        groupConfig,
        nowMs,
        bodyObj.is_backfill,
        fetchImpl,
        acceptedEvents,
      ).catch((err) => {
        console.error('runInstantUserAlerts error:', err);
      });
      let scheduledInBg = false;
      try {
        if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
          c.executionCtx.waitUntil(alertTask);
          scheduledInBg = true;
        }
      } catch {
        scheduledInBg = false;
      }
      if (!scheduledInBg) {
        await alertTask;
      }
    }

    const resp: IngestBatchResponse = {
      accepted_count: acceptedCount,
      duplicate_count: duplicateCount,
      ignored_count: ignoredCount,
      rejected,
      server_time_utc: nowIso,
      clock_skew_ms: clockSkewMs,
      ...(backfillId ? { backfill_id: backfillId } : {}),
    };
    return c.json(resp);
  });

  // -------------------------------------------------------------------------
  // DELETE /v1/backfill/:backfill_id (Device-scoped backfill rollback)
  // -------------------------------------------------------------------------
  app.delete('/v1/backfill/:backfill_id', async (c) => {
    const bearer = extractBearerToken(c.req.raw);
    if (!bearer) {
      return jsonError(c, 401, 'unauthorized', 'Device Bearer token required');
    }
    const auth = await authenticateDevice(c.env.DB, bearer);
    if (!auth || !auth.groupId || !auth.userId || !auth.deviceId) {
      return jsonError(c, 401, 'unauthorized', 'Invalid/revoked device token or removed member');
    }

    const backfillId = c.req.param('backfill_id');
    if (!BACKFILL_ID_RE.test(backfillId)) {
      return jsonError(
        c,
        400,
        'bad_request',
        'Invalid backfill_id (must match ^bf_[A-Za-z0-9_-]{8,48}$)',
      );
    }

    const nowIso = toUtcIso(getNow());
    const deviceActiveGuardSql = ` AND EXISTS (
      SELECT 1 FROM devices d
      JOIN members m ON m.group_id = d.group_id AND m.user_id = d.user_id
      JOIN groups g ON g.group_id = d.group_id
      WHERE d.group_id = ? AND d.device_id = ? AND d.token_hash = ?
        AND d.status = 'active' AND m.status != 'removed' AND g.status = 'active'
    )`;
    const deviceGuardBinds = [auth.groupId, auth.deviceId, auth.tokenHash!];

    const batchRes = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE devices
         SET last_seen_at = ?
         WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'
           AND EXISTS (
             SELECT 1 FROM members m
             JOIN groups g ON g.group_id = m.group_id
             WHERE m.group_id = devices.group_id AND m.user_id = devices.user_id
               AND m.status != 'removed' AND g.status = 'active'
           )`,
      ).bind(nowIso, auth.groupId, auth.deviceId, auth.tokenHash!),
      c.env.DB.prepare(
        `DELETE FROM usage_events
         WHERE group_id = ? AND backfill_id = ? AND user_id = ? AND device_id = ?${deviceActiveGuardSql}`,
      ).bind(auth.groupId, backfillId, auth.userId, auth.deviceId, ...deviceGuardBinds),
    ]);

    if ((batchRes[0]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 401, 'unauthorized', 'Device revoked, member removed, or group archived');
    }

    const deletedCount = batchRes[1]?.meta?.changes ?? 0;
    if (deletedCount > 0) {
      const alertPrefix = `alert:${auth.userId}:`;
      const alertPrefixUpper = `alert:${auth.userId};`;
      await c.env.DB.batch([
        c.env.DB.prepare(
          `DELETE FROM config_kv
           WHERE group_id = ? AND key >= ? AND key < ?${deviceActiveGuardSql}`,
        ).bind(auth.groupId, alertPrefix, alertPrefixUpper, ...deviceGuardBinds),
        ...buildBumpStateVersionStatements(
          c.env.DB,
          auth.groupId,
          nowIso,
          true,
          deviceActiveGuardSql,
          deviceGuardBinds,
        ),
      ]);
    }

    const resp: BackfillRollbackResponse = {
      backfill_id: backfillId,
      deleted_count: deletedCount,
      server_time_utc: nowIso,
    };
    return c.json(resp);
  });

  // -------------------------------------------------------------------------
  // POST /v1/anchor
  // -------------------------------------------------------------------------
  app.post('/v1/anchor', async (c) => {
    const bearer = extractBearerToken(c.req.raw);
    if (!bearer) {
      return jsonError(c, 401, 'unauthorized', 'Device Bearer token required');
    }
    const auth = await authenticateDevice(c.env.DB, bearer);
    if (!auth || !auth.groupId || !auth.deviceId) {
      return jsonError(c, 401, 'unauthorized', 'Invalid/revoked device token or removed member');
    }

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;
    const allowedTop = new Set(['schema_version', 'logs_flushed_until', 'anchors']);
    for (const k of Object.keys(body)) {
      if (!allowedTop.has(k)) {
        return jsonError(c, 400, 'bad_request', `Unexpected field: ${k}`);
      }
    }

    if (typeof body.schema_version !== 'string' || !SCHEMA_VER_RE.test(body.schema_version)) {
      return jsonError(c, 400, 'bad_request', 'Invalid schema_version');
    }
    if (!isValidUtcIso(body.logs_flushed_until)) {
      return jsonError(c, 400, 'bad_request', 'Invalid logs_flushed_until');
    }
    if (!Array.isArray(body.anchors) || body.anchors.length < 1 || body.anchors.length > 4) {
      return jsonError(c, 400, 'bad_request', 'anchors must contain 1..4 items');
    }

    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    if (parseUtcMs(body.logs_flushed_until) > nowMs + MAX_FUTURE_WATERMARK_MS) {
      return jsonError(c, 400, 'bad_request', 'logs_flushed_until exceeds server_now + 5m');
    }

    const seenPairs = new Set<string>();
    const validatedAnchors: QuotaAnchorItem[] = [];
    const allowedItem = new Set([
      'pool_id',
      'window_type',
      'remaining_pct',
      'reset_at',
      'observed_at',
      'source',
      'account_verified',
    ]);

    for (const rawItem of body.anchors) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        return jsonError(c, 400, 'bad_request', 'Each anchor must be an object');
      }
      const item = rawItem as Record<string, unknown>;
      for (const k of Object.keys(item)) {
        if (!allowedItem.has(k)) {
          return jsonError(c, 400, 'bad_request', `Unexpected anchor field: ${k}`);
        }
      }
      if (!VALID_POOLS.has(item.pool_id as PoolId)) {
        return jsonError(c, 400, 'bad_request', 'Invalid pool_id');
      }
      if (!VALID_WINDOWS.has(item.window_type as WindowType)) {
        return jsonError(c, 400, 'bad_request', 'Invalid window_type');
      }
      const pairKey = `${item.pool_id}:${item.window_type}`;
      if (seenPairs.has(pairKey)) {
        return jsonError(c, 400, 'bad_request', `Duplicate (pool_id, window_type): ${pairKey}`);
      }
      seenPairs.add(pairKey);

      if (item.account_verified !== true) {
        return jsonError(c, 400, 'bad_request', 'account_verified must be strictly true');
      }
      if (
        typeof item.remaining_pct !== 'number' ||
        !Number.isFinite(item.remaining_pct) ||
        item.remaining_pct < 0 ||
        item.remaining_pct > 100
      ) {
        return jsonError(c, 400, 'bad_request', 'remaining_pct must be a number in [0, 100]');
      }
      if (item.reset_at !== null && !isValidUtcIso(item.reset_at)) {
        return jsonError(c, 400, 'bad_request', 'reset_at must be null or valid UTC ISO');
      }
      if (!isValidUtcIso(item.observed_at)) {
        return jsonError(c, 400, 'bad_request', 'observed_at must be valid UTC ISO');
      }
      if (item.source !== 't3_cache' && item.source !== 'agy_cli') {
        return jsonError(c, 400, 'bad_request', "source must be 't3_cache' or 'agy_cli'");
      }

      // P1-5: Reject future observed_at (> now + 5m) and implausible reset_at
      const obsMs = parseUtcMs(item.observed_at);
      if (obsMs > nowMs + MAX_FUTURE_WATERMARK_MS) {
        return jsonError(c, 400, 'bad_request', 'anchor.observed_at exceeds server_now + 5m');
      }
      if (item.reset_at !== null) {
        const resetMs = parseUtcMs(item.reset_at);
        if (resetMs < obsMs - 3600_000) {
          return jsonError(c, 400, 'bad_request', 'anchor.reset_at is more than 1h before observed_at');
        }
        const maxFutureResetMs =
          item.window_type === '5h' ? 6 * 3600_000 : 8 * 86400_000;
        if (resetMs > obsMs + maxFutureResetMs) {
          return jsonError(
            c,
            400,
            'bad_request',
            `anchor.reset_at exceeds plausible ${item.window_type} horizon from observed_at`,
          );
        }
      }

      validatedAnchors.push(item as unknown as QuotaAnchorItem);
    }

    // P1-1: Atomically verify active device/member/group while recording logs_flushed_until watermark
    const devUpdate = await c.env.DB.prepare(
      `UPDATE devices
       SET last_seen_at = ?,
           logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END
       WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'
         AND EXISTS (
           SELECT 1 FROM members m
           JOIN groups g ON g.group_id = m.group_id
           WHERE m.group_id = devices.group_id AND m.user_id = devices.user_id
             AND m.status != 'removed' AND g.status = 'active'
         )`,
    )
      .bind(
        nowIso,
        body.logs_flushed_until,
        body.logs_flushed_until,
        auth.groupId,
        auth.deviceId,
        auth.tokenHash!,
      )
      .run();
    if ((devUpdate.meta?.changes ?? 0) === 0) {
      return jsonError(c, 401, 'unauthorized', 'Device revoked, member removed, or group archived');
    }

    const groupConfig = await getGroupConfig(c.env.DB, auth.groupId);

    let updatedWindows = 0;
    let ignoredOutOfOrder = 0;
    let authFailed = false;

    for (const anchor of validatedAnchors) {
      const res = await processAnchorForWindow(
        c.env.DB,
        auth.groupId,
        anchor,
        groupConfig.calibration,
        nowMs,
        { deviceId: auth.deviceId, tokenHash: auth.tokenHash! },
      );
      if (res.authFailed) {
        authFailed = true;
        break;
      }
      if (res.updated) updatedWindows += 1;
      if (res.ignoredOutOfOrder) ignoredOutOfOrder += 1;
    }

    if (updatedWindows > 0) {
      await c.env.DB.batch(buildBumpStateVersionStatements(c.env.DB, auth.groupId, nowIso, true));
    }

    if (authFailed) {
      return jsonError(c, 401, 'unauthorized', 'Device revoked, member removed, or group archived');
    }

    return c.json({
      updated_windows: updatedWindows,
      ignored_out_of_order: ignoredOutOfOrder,
      server_time_utc: nowIso,
    });
  });

  // -------------------------------------------------------------------------
  // GET /v1/groups
  // -------------------------------------------------------------------------
  app.get('/v1/groups', async (c) => {
    const nowIso = toUtcIso(getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groups: GroupSummary[] = [];
    const includeArchived = c.req.query('include_archived') === '1';
    const isOperator =
      auth.kind === 'admin_bearer' || (auth.kind === 'web_session' && auth.authMethod === 'admin_token');

    if (isOperator) {
      const statusClause = includeArchived ? '' : `WHERE g.status = 'active'`;
      const res = await c.env.DB.prepare(
        `SELECT g.group_id, g.name AS group_name, g.plan_tier, g.status,
                COUNT(DISTINCT CASE WHEN m.status != 'removed' THEN m.user_id END) AS member_count,
                COUNT(DISTINCT CASE WHEN d.status = 'active' THEN d.device_id END) AS device_count,
                kv.value_json AS group_config_json
         FROM groups g
         LEFT JOIN members m ON m.group_id = g.group_id
         LEFT JOIN devices d ON d.group_id = g.group_id
         LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config'
         ${statusClause}
         GROUP BY g.group_id, g.name, g.plan_tier, g.status, kv.value_json
         ORDER BY g.created_at ASC, g.group_id ASC`,
      ).all<{
        group_id: string;
        group_name: string;
        plan_tier: PlanTier;
        status: GroupStatus;
        member_count: number;
        device_count: number;
        group_config_json: string | null;
      }>();

      for (const r of res.results ?? []) {
        let groupTimezone = 'Asia/Shanghai';
        let shareMode: ShareMode = 'equal';
        if (r.group_config_json) {
          try {
            const parsedCfg = JSON.parse(r.group_config_json) as Partial<GroupConfig>;
            if (parsedCfg.group_timezone) groupTimezone = parsedCfg.group_timezone;
            if (parsedCfg.share_mode === 'custom' || parsedCfg.share_mode === 'equal') {
              shareMode = parsedCfg.share_mode;
            }
          } catch {
            // ignore malformed JSON
          }
        }
        groups.push({
          group_id: r.group_id,
          group_name: r.group_name,
          plan_tier: r.plan_tier,
          status: r.status,
          group_timezone: groupTimezone,
          share_mode: shareMode,
          member_count: Number(r.member_count ?? 0),
          device_count: Number(r.device_count ?? 0),
          role: 'admin',
        });
      }
    } else if (auth.groupId) {
      const row = await c.env.DB.prepare(
        `SELECT g.group_id, g.name AS group_name, g.plan_tier, g.status,
                COUNT(DISTINCT CASE WHEN m.status != 'removed' THEN m.user_id END) AS member_count,
                COUNT(DISTINCT CASE WHEN d.status = 'active' THEN d.device_id END) AS device_count
         FROM groups g
         LEFT JOIN members m ON m.group_id = g.group_id
         LEFT JOIN devices d ON d.group_id = g.group_id
         WHERE g.group_id = ? AND g.status = 'active'
         GROUP BY g.group_id, g.name, g.plan_tier, g.status`,
      )
        .bind(auth.groupId)
        .first<{
          group_id: string;
          group_name: string;
          plan_tier: PlanTier;
          status: GroupStatus;
          member_count: number;
          device_count: number;
        }>();

      if (row) {
        groups.push({
          group_id: row.group_id,
          group_name: row.group_name,
          plan_tier: row.plan_tier,
          status: row.status,
          member_count: Number(row.member_count ?? 0),
          device_count: Number(row.device_count ?? 0),
          role: auth.role,
        });
      }
    }

    let me: {
      user_id: string | null;
      display_name: string | null;
      google_email: string | null;
      group_id: string | null;
      role: MemberRole;
      is_operator: boolean;
    } = {
      user_id: auth.userId,
      display_name: isOperator ? '管理员' : null,
      google_email: null,
      group_id: auth.groupId,
      role: isOperator ? 'admin' : auth.role,
      is_operator: isOperator,
    };

    if (!isOperator && auth.groupId && auth.userId) {
      const memberInfo = await c.env.DB.prepare(
        `SELECT display_name, google_email, role FROM members WHERE group_id = ? AND user_id = ?`,
      )
        .bind(auth.groupId, auth.userId)
        .first<{ display_name: string; google_email: string | null; role: MemberRole }>();
      if (memberInfo) {
        me = {
          user_id: auth.userId,
          display_name: memberInfo.display_name,
          google_email: memberInfo.google_email ?? null,
          group_id: auth.groupId,
          role: memberInfo.role,
          is_operator: false,
        };
      }
    }

    return c.json({ groups, is_operator: isOperator, me });
  });

  // -------------------------------------------------------------------------
  // GET /v1/state (boundary-aware ETag + 304, group cache, admin ?user_id / ?group_id)
  // -------------------------------------------------------------------------
  app.get('/v1/state', async (c) => {
    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const requestedUserId = c.req.query('user_id')?.trim() || null;
    if (requestedUserId && auth.role !== 'admin' && requestedUserId !== auth.userId) {
      return jsonError(c, 403, 'forbidden', 'Non-admin cannot query another user_id');
    }

    const cached = await getOrComputeGroupState(c.env.DB, groupId, nowMs);
    if (!cached) {
      return jsonError(c, 404, 'not_found', `Active group '${groupId}' not found`);
    }

    let targetUserId = requestedUserId ?? auth.userId;
    if (!targetUserId || !cached.per_user[targetUserId]) {
      if (auth.role === 'admin' && !requestedUserId) {
        // Default admin bearer / cross-group admin session to first active member in group
        const firstActive =
          cached.members_online.find((m) => m.status === 'active') ?? cached.members_online[0];
        targetUserId = firstActive?.user_id ?? null;
      }
    }

    if (!targetUserId || !cached.per_user[targetUserId]) {
      return jsonError(
        c,
        404,
        'not_found',
        requestedUserId
          ? `Member '${requestedUserId}' not found in group '${groupId}'`
          : `No members found in group '${groupId}'`,
      );
    }

    let memberEmail = cached.member_emails?.[targetUserId] ?? null;
    if (cached.member_emails === undefined) {
      const memberEmailRow = await c.env.DB.prepare(
        `SELECT google_email FROM members WHERE group_id = ? AND user_id = ?`,
      )
        .bind(groupId, targetUserId)
        .first<{ google_email: string | null }>();
      memberEmail = memberEmailRow?.google_email ?? null;
    }
    if (memberEmail) {
      c.header('X-Fairshare-Member-Email', memberEmail);
    }

    const etag = buildStateEtag(targetUserId, cached);
    c.header('ETag', etag);
    c.header('Cache-Control', 'private, no-cache');
    c.header('Vary', 'Authorization, Cookie');

    const ifNoneMatch = c.req.header('if-none-match')?.trim();
    if (ifNoneMatch && ifNoneMatch === etag) {
      return c.body(null, 304);
    }

    const payload = projectUserState(cached, targetUserId)!;
    return c.json(payload);
  });

  // -------------------------------------------------------------------------
  // GET /v1/dashboard (Web Dashboard view: state + all family member rows from same cache)
  // -------------------------------------------------------------------------
  app.get('/v1/dashboard', async (c) => {
    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const cached = await getOrComputeGroupState(c.env.DB, groupId, nowMs);
    if (!cached) {
      return jsonError(c, 404, 'not_found', `Active group '${groupId}' not found`);
    }

    let targetUserId = auth.userId;
    if (!targetUserId || !cached.per_user[targetUserId]) {
      const firstActive =
        cached.members_online.find((m) => m.status === 'active') ?? cached.members_online[0];
      targetUserId = firstActive?.user_id ?? null;
    }
    if (!targetUserId || !cached.per_user[targetUserId]) {
      return c.json({
        empty_members: true,
        group_id: cached.group_id,
        group_name: cached.group_name,
        state: null,
        member_rows: { gemini: [], '3p': [] },
      });
    }

    const etag = `W/"dash-${cached.group_id}-${targetUserId}-v${cached.state_version}-${cached.computed_at}-${cached.valid_until}"`;
    c.header('ETag', etag);
    c.header('Cache-Control', 'private, no-cache');
    c.header('Vary', 'Authorization, Cookie');

    const ifNoneMatch = c.req.header('if-none-match')?.trim();
    if (ifNoneMatch && ifNoneMatch === etag) {
      return c.body(null, 304);
    }

    const state = projectUserState(cached, targetUserId)!;
    const memberRows: Record<
      PoolId,
      Array<{
        user_id: string;
        display_name: string;
        member_status: MemberStatus;
        w5h: ReturnType<typeof projectUserState> extends infer S
          ? S extends { pools: { gemini: { w5h: infer W } } }
            ? W
            : never
          : never;
        w7d: ReturnType<typeof projectUserState> extends infer S
          ? S extends { pools: { gemini: { w7d: infer W } } }
            ? W
            : never
          : never;
        member_7d_exhausted: boolean;
      }>
    > = { gemini: [], '3p': [] };

    for (const poolId of ['gemini', '3p'] as const) {
      for (const m of cached.members_online) {
        const entry = cached.per_user[m.user_id];
        if (!entry) continue;
        const p = entry.pools[poolId];
        if (m.status === 'removed' && p.w5h.user_quota_usd <= 0 && p.w7d.user_quota_usd <= 0) {
          continue;
        }
        memberRows[poolId].push({
          user_id: m.user_id,
          display_name: m.display_name,
          member_status: m.status,
          w5h: p.w5h,
          w7d: p.w7d,
          member_7d_exhausted: p.member_7d_exhausted,
        });
      }
    }

    return c.json({ state, member_rows: memberRows });
  });

  // -------------------------------------------------------------------------
  // GET /v1/breakdown (visible to ALL authenticated members!)
  // -------------------------------------------------------------------------
  app.get('/v1/breakdown', async (c) => {
    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    const breakdown = await getOrComputeBreakdown(c.env.DB, groupRes.groupId, nowMs);
    if (!breakdown) {
      return jsonError(c, 404, 'not_found', `Active group '${groupRes.groupId}' not found`);
    }

    return c.json(breakdown);
  });

  // -------------------------------------------------------------------------
  // POST /v1/auth/session & DELETE /v1/auth/session
  // -------------------------------------------------------------------------
  app.post('/v1/auth/session', async (c) => {
    // P1-2: Login CSRF protection: require application/json AND same-origin CSRF check
    const contentType = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return jsonError(c, 415, 'bad_request', 'Content-Type must be application/json');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;
    if (typeof body.token !== 'string' || body.token.length < 16) {
      return jsonError(c, 400, 'bad_request', 'token must be a string of at least 16 chars');
    }

    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const expiresAt = toUtcIso(nowMs + SESSION_TTL_SECONDS * 1000);
    const requestedGroupId = typeof body.group_id === 'string' ? body.group_id.trim() : null;
    const credentialHash = await sha256Hex(body.token);

    let sessionGroupId: string | null;
    let sessionUserId: string | null;
    let sessionRole: MemberRole;
    let authMethod: 'admin_token' | 'member_link';

    if (await isAdminBearerToken(c.env, body.token)) {
      // Keep operator sessions Worker-wide (unbound) unless a specific group_id was explicitly requested,
      // so archiving any group or removing any member never revokes the operator's own session
      // and /v1/me/* never silently impersonates an arbitrary member.
      let boundGroupId: string | null = null;
      let boundUserId: string | null = null;
      if (requestedGroupId) {
        const adminMember = await c.env.DB.prepare(
          `SELECT m.group_id, m.user_id
           FROM members m
           JOIN groups g ON g.group_id = m.group_id
           WHERE m.group_id = ? AND g.status = 'active' AND m.status != 'removed'
           ORDER BY CASE WHEN m.role = 'admin' THEN 0 ELSE 1 END, m.joined_at ASC
           LIMIT 1`,
        )
          .bind(requestedGroupId)
          .first<{ group_id: string; user_id: string }>();
        boundGroupId = adminMember?.group_id ?? null;
        boundUserId = adminMember?.user_id ?? null;
      }

      sessionGroupId = boundGroupId;
      sessionUserId = boundUserId;
      sessionRole = 'admin';
      authMethod = 'admin_token';
    } else {
      const memberRow = await c.env.DB.prepare(
        `SELECT m.group_id, m.user_id, m.role
         FROM members m
         JOIN groups g ON g.group_id = m.group_id
         WHERE m.web_token_hash = ? AND m.status != 'removed' AND g.status = 'active'`,
      )
        .bind(credentialHash)
        .first<{ group_id: string; user_id: string; role: MemberRole }>();

      if (!memberRow) {
        return jsonError(c, 401, 'unauthorized', 'Invalid token or removed member');
      }
      sessionGroupId = memberRow.group_id;
      sessionUserId = memberRow.user_id;
      sessionRole = memberRow.role;
      authMethod = 'member_link';
    }

    const sessionToken = randomTokenHex(32);
    const sessionHash = await sha256Hex(sessionToken);

    await c.env.DB.prepare(
      `INSERT INTO web_sessions (session_hash, group_id, user_id, auth_method, credential_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(sessionHash, sessionGroupId, sessionUserId, authMethod, credentialHash, expiresAt, nowIso)
      .run();

    const isSecure = new URL(c.req.url).protocol === 'https:';
    c.header('Set-Cookie', buildSessionCookieHeader(sessionToken, SESSION_TTL_SECONDS, isSecure));

    return c.json({
      user_id: sessionUserId,
      role: sessionRole,
      expires_at: expiresAt,
    });
  });

  app.delete('/v1/auth/session', async (c) => {
    const cookieToken = parseCookie(c.req.header('cookie') ?? null, SESSION_COOKIE_NAME);
    if (!cookieToken) {
      return jsonError(c, 401, 'unauthorized', 'Active session cookie required');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }

    const nowIso = toUtcIso(getNow());
    const session = await authenticateWebSession(c.env.DB, cookieToken, nowIso, c.env);
    const sessionHash = await sha256Hex(cookieToken);
    await c.env.DB.prepare(`DELETE FROM web_sessions WHERE session_hash = ?`)
      .bind(sessionHash)
      .run();

    const isSecure = new URL(c.req.url).protocol === 'https:';
    c.header('Set-Cookie', buildClearSessionCookieHeader(isSecure));

    if (!session) {
      return jsonError(c, 401, 'unauthorized', 'Session expired or invalid');
    }
    return c.body(null, 204);
  });

  // -------------------------------------------------------------------------
  // GET /v1/admin/overview
  // -------------------------------------------------------------------------
  app.get('/v1/admin/overview', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, false);
    if (!guard.ok) return guard.response;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const [membersRes, devicesRes, windowsRes, groupConfig, modelRates] = await Promise.all([
      c.env.DB.prepare(
        `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
         FROM members
         WHERE group_id = ?
         ORDER BY joined_at ASC, user_id ASC`,
      )
        .bind(groupId)
        .all<MemberDbRow>(),
      c.env.DB.prepare(
        `SELECT device_id, device_name, user_id, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms
         FROM devices
         WHERE group_id = ?
         ORDER BY last_seen_at DESC`,
      )
        .bind(groupId)
        .all<DeviceRecord>(),
      c.env.DB.prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ?
         ORDER BY pool_id ASC, window_type ASC`,
      )
        .bind(groupId)
        .all<QuotaWindowRecord>(),
      getGroupConfig(c.env.DB, groupId),
      getModelRates(c.env.DB, groupId),
    ]);

    return c.json({
      members: toMemberRecordsWithNormalizedShares(membersRes.results ?? []),
      devices: devicesRes.results ?? [],
      windows: windowsRes.results ?? [],
      group_config: redactGroupConfigForClient(groupConfig),
      model_rates: modelRates,
    });
  });

  // -------------------------------------------------------------------------
  // POST /v1/admin/groups (create a new isolated family group; auto-generates group_id if omitted!)
  // -------------------------------------------------------------------------
  app.post('/v1/admin/groups', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    // P1-3: Creating top-level groups requires Worker-wide operator auth (NOT group-scoped member_link)
    const isWorkerOperator =
      guard.auth.kind === 'admin_bearer' ||
      (guard.auth.kind === 'web_session' && guard.auth.authMethod === 'admin_token');
    if (!isWorkerOperator) {
      return jsonError(
        c,
        403,
        'forbidden',
        'Worker-wide operator authentication required to create family groups',
      );
    }

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;

    let groupId: string;
    if (body.group_id === undefined || body.group_id === null || String(body.group_id).trim() === '') {
      groupId = generateGroupId();
    } else if (typeof body.group_id === 'string' && GROUP_OR_DEVICE_ID_RE.test(body.group_id)) {
      groupId = body.group_id;
    } else {
      return jsonError(c, 400, 'bad_request', 'Invalid group_id format');
    }

    const groupName =
      typeof body.name === 'string'
        ? body.name.trim()
        : typeof body.group_name === 'string'
          ? body.group_name.trim()
          : '';
    if (groupName.length < 1 || groupName.length > 64) {
      return jsonError(c, 400, 'bad_request', 'name must be 1..64 chars');
    }
    const planTier: PlanTier =
      body.plan_tier === undefined ? 'ultra_20x' : (body.plan_tier as PlanTier);
    if (!VALID_TIERS.has(planTier)) {
      return jsonError(c, 400, 'bad_request', 'Invalid plan_tier');
    }
    const groupTimezone =
      typeof body.group_timezone === 'string' && body.group_timezone.trim().length > 0
        ? body.group_timezone.trim()
        : 'Asia/Shanghai';
    if (!isValidIanaTimezone(groupTimezone)) {
      return jsonError(c, 400, 'bad_request', 'group_timezone must be a valid IANA timezone');
    }

    // Optional initial_member so admin can add themselves in one step
    let initMember: { user_id: string; display_name: string; google_email: string | null } | null = null;
    if (body.initial_member !== undefined && body.initial_member !== null) {
      if (typeof body.initial_member !== 'object' || Array.isArray(body.initial_member)) {
        return jsonError(c, 400, 'bad_request', 'initial_member must be an object');
      }
      const im = body.initial_member as Record<string, unknown>;
      const dn = typeof im.display_name === 'string' ? im.display_name.trim() : '';
      if (dn.length < 1 || dn.length > 32) {
        return jsonError(c, 400, 'bad_request', 'initial_member.display_name must be 1..32 chars');
      }
      const emailCheck = normalizeGoogleEmail(im.google_email);
      if (!emailCheck.ok) {
        return jsonError(c, 400, 'bad_request', emailCheck.message);
      }
      let uid = generateUserId();
      if (typeof im.user_id === 'string' && im.user_id.trim().length > 0) {
        if (!USER_ID_RE.test(im.user_id.trim())) {
          return jsonError(c, 400, 'bad_request', 'Invalid initial_member.user_id');
        }
        uid = im.user_id.trim();
      }
      initMember = { user_id: uid, display_name: dn, google_email: emailCheck.value };
    }

    const existing = await c.env.DB.prepare(`SELECT group_id FROM groups WHERE group_id = ?`)
      .bind(groupId)
      .first<{ group_id: string }>();
    if (existing) {
      return jsonError(c, 409, 'conflict', `Group '${groupId}' already exists`);
    }

    const globalRates = await getGlobalModelRates(c.env.DB);
    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    stmts.push(
      ...buildInitGroupStatements(
        c.env.DB,
        groupId,
        groupName,
        planTier,
        nowIso,
        groupTimezone,
        sessionGuard.sql,
        sessionGuard.binds,
        globalRates,
      ),
    );

    if (initMember) {
      const rawWebToken = `agy_web_${randomTokenHex(24)}`;
      const webTokenHash = await sha256Hex(rawWebToken);
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO members (
             group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
           )
           SELECT ?, ?, ?, ?, 'member', 'active', 1.0, ?, ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}`,
        ).bind(
          groupId,
          initMember.user_id,
          initMember.display_name,
          initMember.google_email,
          webTokenHash,
          nowIso,
          nowIso,
          ...sessionGuard.binds,
        ),
      );
    }

    let results: D1Result[];
    try {
      results = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return jsonError(c, 409, 'conflict', `Group '${groupId}' already exists`);
      }
      throw err;
    }
    if (sessionVerify && (results[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    return c.json(
      {
        group: {
          group_id: groupId,
          group_name: groupName,
          plan_tier: planTier,
          status: 'active',
          group_timezone: groupTimezone,
          share_mode: 'equal',
          member_count: initMember ? 1 : 0,
          device_count: 0,
          role: 'admin',
        } satisfies GroupSummary,
      },
      201,
    );
  });

  // -------------------------------------------------------------------------
  // PATCH /v1/admin/groups/:group_id (edit group metadata, plan, timezone, status, thresholds)
  // -------------------------------------------------------------------------
  app.patch('/v1/admin/groups/:group_id', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const groupId = c.req.param('group_id');
    const isWorkerOperator =
      guard.auth.kind === 'admin_bearer' ||
      (guard.auth.kind === 'web_session' && guard.auth.authMethod === 'admin_token');
    if (!isWorkerOperator && guard.auth.groupId !== groupId) {
      return jsonError(c, 403, 'forbidden', 'Cannot modify another family group');
    }

    const existingGroup = await c.env.DB.prepare(
      `SELECT group_id, name, plan_tier, status, created_at FROM groups WHERE group_id = ?`,
    )
      .bind(groupId)
      .first<{ group_id: string; name: string; plan_tier: PlanTier; status: GroupStatus; created_at: string }>();
    if (!existingGroup) {
      return jsonError(c, 404, 'not_found', `Group '${groupId}' not found`);
    }
    if (!isWorkerOperator && existingGroup.status !== 'active') {
      return jsonError(c, 403, 'forbidden', 'Only operator can modify an archived group');
    }

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;

    const nextName =
      body.name !== undefined
        ? String(body.name).trim()
        : body.group_name !== undefined
          ? String(body.group_name).trim()
          : existingGroup.name;
    if (nextName.length < 1 || nextName.length > 64) {
      return jsonError(c, 400, 'bad_request', 'name must be 1..64 chars');
    }

    const nextTier = (body.plan_tier !== undefined ? body.plan_tier : existingGroup.plan_tier) as PlanTier;
    if (!VALID_TIERS.has(nextTier)) {
      return jsonError(c, 400, 'bad_request', 'Invalid plan_tier');
    }

    const nextStatus = (body.status !== undefined ? body.status : existingGroup.status) as GroupStatus;
    if (nextStatus !== 'active' && nextStatus !== 'archived') {
      return jsonError(c, 400, 'bad_request', 'status must be active or archived');
    }
    if (!isWorkerOperator && nextStatus !== existingGroup.status) {
      return jsonError(c, 403, 'forbidden', 'Operator authentication required to archive or restore family groups');
    }

    const currentCfg = await getGroupConfig(c.env.DB, groupId, existingGroup);
    const mergedNotifiers =
      body.notifiers && typeof body.notifiers === 'object' && !Array.isArray(body.notifiers)
        ? mergeNotifiersConfig(currentCfg.notifiers, body.notifiers as GroupConfig['notifiers'])
        : currentCfg.notifiers;
    const nextCfg: GroupConfig = {
      ...currentCfg,
      group_name: nextName,
      plan_tier: nextTier,
      group_timezone:
        body.group_timezone !== undefined ? String(body.group_timezone).trim() : currentCfg.group_timezone,
      share_mode:
        body.share_mode === 'equal' || body.share_mode === 'custom'
          ? body.share_mode
          : (currentCfg.share_mode ?? 'equal'),
      retention_days:
        body.retention_days !== undefined ? Number(body.retention_days) : currentCfg.retention_days,
      fairness:
        body.fairness && typeof body.fairness === 'object' && !Array.isArray(body.fairness)
          ? { ...currentCfg.fairness, ...(body.fairness as Partial<GroupConfig['fairness']>) }
          : currentCfg.fairness,
      notifiers: mergedNotifiers,
    };

    const cfgCheck = validateGroupConfig(nextCfg);
    if (!cfgCheck.ok) {
      return jsonError(c, 400, 'bad_request', cfgCheck.message);
    }
    const notifierCheck = validateNotifierConfigForGroup(groupId, nextCfg.notifiers, c.env);
    if (!notifierCheck.ok) {
      return jsonError(c, notifierCheck.status, notifierCheck.error, notifierCheck.message);
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      c.env.DB.prepare(
        `UPDATE groups SET name = ?, plan_tier = ?, status = ? WHERE group_id = ?${sessionGuard.sql}`,
      ).bind(nextName, nextTier, nextStatus, groupId, ...sessionGuard.binds),
      c.env.DB.prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'group_config', ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${sessionGuard.sql}
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).bind(groupId, JSON.stringify(nextCfg), nowIso, ...sessionGuard.binds),
    );

    if (nextTier !== existingGroup.plan_tier) {
      stmts.push(
        ...buildPresetCapSyncStatements(
          c.env.DB,
          groupId,
          nextTier,
          nowIso,
          sessionGuard.sql,
          sessionGuard.binds,
        ),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        sessionGuard.sql,
        sessionGuard.binds,
      ),
    );

    if (nextStatus === 'archived') {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE web_sessions SET group_id = NULL, user_id = NULL
           WHERE group_id = ? AND auth_method = 'admin_token'${sessionGuard.sql}`,
        ).bind(groupId, ...sessionGuard.binds),
        c.env.DB.prepare(
          `DELETE FROM web_sessions
           WHERE group_id = ? AND auth_method = 'member_link'${sessionGuard.sql}`,
        ).bind(groupId, ...sessionGuard.binds),
      );
    }

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    return c.json({
      group: {
        group_id: groupId,
        group_name: nextName,
        plan_tier: nextTier,
        status: nextStatus,
        group_timezone: nextCfg.group_timezone,
        share_mode: nextCfg.share_mode ?? 'equal',
      },
      group_config: redactGroupConfigForClient(nextCfg),
    });
  });

  // -------------------------------------------------------------------------
  // DELETE /v1/admin/groups/:group_id (permanently delete a family group and all scoped rows)
  // -------------------------------------------------------------------------
  app.delete('/v1/admin/groups/:group_id', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const isWorkerOperator =
      guard.auth.kind === 'admin_bearer' ||
      (guard.auth.kind === 'web_session' && guard.auth.authMethod === 'admin_token');
    if (!isWorkerOperator) {
      return jsonError(c, 403, 'forbidden', 'Operator authentication required to delete family groups');
    }

    const groupId = c.req.param('group_id');
    const existingGroup = await c.env.DB.prepare(`SELECT group_id FROM groups WHERE group_id = ?`)
      .bind(groupId)
      .first<{ group_id: string }>();
    if (!existingGroup) {
      return jsonError(c, 404, 'not_found', `Group '${groupId}' not found`);
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    // Every statement MUST carry sessionGuard.sql so an expired/revoked session executes 0 writes!
    stmts.push(
      c.env.DB.prepare(
        `UPDATE web_sessions SET group_id = NULL, user_id = NULL
         WHERE group_id = ? AND auth_method = 'admin_token'${sessionGuard.sql}`,
      ).bind(groupId, ...sessionGuard.binds),
      c.env.DB.prepare(`DELETE FROM web_sessions WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM usage_events WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM devices WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM members WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM quota_windows WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM config_kv WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM groups WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    return c.body(null, 204);
  });

  // -------------------------------------------------------------------------
  // PUT /v1/admin/groups/:group_id/shares (atomic equal vs custom 100% share allocation)
  // -------------------------------------------------------------------------
  app.put('/v1/admin/groups/:group_id/shares', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const groupId = c.req.param('group_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, groupId);
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;
    const mode = body.mode;
    if (mode !== 'equal' && mode !== 'custom') {
      return jsonError(c, 400, 'bad_request', 'mode must be equal or custom');
    }

    const membersRes = await c.env.DB.prepare(
      `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ?
       ORDER BY joined_at ASC, user_id ASC`,
    )
      .bind(groupId)
      .all<MemberDbRow>();
    const allMembers = membersRes.results ?? [];
    const activeMembers = allMembers.filter((m) => m.status === 'active');

    const nextWeights = new Map<string, number>();

    if (mode === 'equal') {
      for (const m of allMembers) {
        nextWeights.set(m.user_id, m.status === 'active' ? 1.0 : 0.0);
      }
    } else {
      if (!Array.isArray(body.shares)) {
        return jsonError(c, 400, 'bad_request', 'shares array is required in custom mode');
      }
      const inputMap = new Map<string, number>();
      for (const item of body.shares) {
        if (!item || typeof item !== 'object') {
          return jsonError(c, 400, 'bad_request', 'Each share entry must be an object');
        }
        const entry = item as Record<string, unknown>;
        const uid = typeof entry.user_id === 'string' ? entry.user_id : '';
        const pct = Number(entry.percent);
        if (!uid || !Number.isFinite(pct) || pct < 0 || pct > 100) {
          return jsonError(c, 400, 'bad_request', 'Each share percent must be in [0, 100]');
        }
        inputMap.set(uid, pct);
      }

      if (activeMembers.length > 0) {
        let sumPct = 0;
        let positiveCount = 0;
        for (const m of activeMembers) {
          const pct = inputMap.get(m.user_id);
          if (pct === undefined) {
            return jsonError(c, 400, 'bad_request', `Missing share percent for active member '${m.user_id}'`);
          }
          sumPct += pct;
          if (pct > 0) positiveCount += 1;
        }
        if (positiveCount === 0) {
          return jsonError(c, 400, 'bad_request', 'At least one active member must have share > 0%');
        }
        if (Math.abs(sumPct - 100) > 0.15) {
          return jsonError(
            c,
            400,
            'bad_request',
            `Active member shares must sum to 100% (got ${round2(sumPct)}%)`,
          );
        }
        for (const m of allMembers) {
          if (m.status !== 'active') {
            nextWeights.set(m.user_id, 0);
          } else {
            const pct = inputMap.get(m.user_id) ?? 0;
            nextWeights.set(m.user_id, round4(pct / sumPct));
          }
        }
      }
    }

    const currentCfg = await getGroupConfig(c.env.DB, groupId);
    const nextCfg: GroupConfig = { ...currentCfg, share_mode: mode };

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'group_config', ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${sessionGuard.sql}
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).bind(groupId, JSON.stringify(nextCfg), nowIso, ...sessionGuard.binds),
    );

    for (const [uid, weight] of nextWeights.entries()) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE members SET share_weight = ? WHERE group_id = ? AND user_id = ?${sessionGuard.sql}`,
        ).bind(weight, groupId, uid, ...sessionGuard.binds),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        sessionGuard.sql,
        sessionGuard.binds,
      ),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    const updatedRes = await c.env.DB.prepare(
      `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ?
       ORDER BY joined_at ASC, user_id ASC`,
    )
      .bind(groupId)
      .all<MemberDbRow>();

    return c.json({
      share_mode: mode,
      members: toMemberRecordsWithNormalizedShares(updatedRes.results ?? []),
    });
  });

  // -------------------------------------------------------------------------
  // POST /v1/admin/members (upsert member + optional enroll_code / web_token)
  // -------------------------------------------------------------------------
  app.post('/v1/admin/members', async (c) => {
    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;

    const groupRes = await resolveTargetGroupId(
      c.env.DB,
      guard.auth,
      c.req.query('group_id') ?? (typeof body.group_id === 'string' ? body.group_id : null),
    );
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    let userId: string;
    if (body.user_id === undefined || body.user_id === null || String(body.user_id).trim() === '') {
      userId = generateUserId();
    } else if (typeof body.user_id === 'string' && USER_ID_RE.test(body.user_id)) {
      userId = body.user_id;
    } else {
      return jsonError(c, 400, 'bad_request', 'Invalid user_id');
    }

    if (
      typeof body.display_name !== 'string' ||
      body.display_name.trim().length < 1 ||
      body.display_name.trim().length > 32
    ) {
      return jsonError(c, 400, 'bad_request', 'display_name must be 1..32 chars');
    }
    const cleanDisplayName = body.display_name.trim();
    const emailCheck = normalizeGoogleEmail(body.google_email);
    if (!emailCheck.ok) {
      return jsonError(c, 400, 'bad_request', emailCheck.message);
    }
    const googleEmail = emailCheck.value;

    const role = (body.role === undefined ? 'member' : body.role) as MemberRole;
    if (!VALID_ROLES.has(role)) {
      return jsonError(c, 400, 'bad_request', 'Invalid role');
    }
    const status = (body.status === undefined ? 'active' : body.status) as MemberStatus;
    if (!VALID_STATUSES.has(status)) {
      return jsonError(c, 400, 'bad_request', 'Invalid status');
    }
    const shareWeight = body.share_weight === undefined ? (status === 'active' ? 1.0 : 0.0) : body.share_weight;
    if (
      typeof shareWeight !== 'number' ||
      !Number.isFinite(shareWeight) ||
      shareWeight < 0 ||
      shareWeight > 1
    ) {
      return jsonError(c, 400, 'bad_request', 'share_weight must be in [0, 1]');
    }

    const existing = await c.env.DB.prepare(
      `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<MemberDbRow>();

    const finalGoogleEmail = body.google_email !== undefined ? googleEmail : (existing?.google_email ?? null);

    if (finalGoogleEmail && status !== 'removed') {
      const dupEmail = await c.env.DB.prepare(
        `SELECT user_id FROM members WHERE group_id = ? AND google_email = ? AND user_id != ? AND status != 'removed'`,
      )
        .bind(groupId, finalGoogleEmail, userId)
        .first<{ user_id: string }>();
      if (dupEmail) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${finalGoogleEmail}' is already assigned to another member in this group`,
        );
      }
    }

    const validActiveInvariant = await assertAtLeastOneActiveWeightedMember(c.env.DB, groupId, {
      user_id: userId,
      status,
      share_weight: shareWeight,
    });
    if (!validActiveInvariant) {
      return jsonError(
        c,
        400,
        'bad_request',
        'Group must keep at least one active member with share_weight > 0',
      );
    }

    let webTokenHash = status === 'removed' ? null : (existing?.web_token_hash ?? null);
    let webLoginUrl: string | null = null;
    if (body.rotate_web_token === true && status !== 'removed') {
      const rawWebToken = `agy_web_${randomTokenHex(24)}`;
      webTokenHash = await sha256Hex(rawWebToken);
      const origin = new URL(c.req.url).origin;
      webLoginUrl = `${origin}/#token=${rawWebToken}`;
    }

    const needsOtherActive = status !== 'active' || shareWeight <= 0;
    const activeGuardSql = needsOtherActive
      ? ` AND EXISTS (
          SELECT 1 FROM members other
          WHERE other.group_id = ? AND other.user_id != ? AND other.status = 'active' AND other.share_weight > 0
        )`
      : '';
    const activeGuardBinds = needsOtherActive ? [groupId, userId] : [];

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const combinedGuardSql = `${sessionGuard.sql}${activeGuardSql}`;
    const combinedGuardBinds = [...sessionGuard.binds, ...activeGuardBinds];

    let enrollCode: string | null = null;
    let enrollCodeExpiresAt: string | null = null;
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    // Bump state_version + invalidate caches BEFORE mutating members (guarded by BOTH session & active-member invariant)
    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        combinedGuardSql,
        combinedGuardBinds,
      ),
    );

    if (body.issue_enroll_code === true && status !== 'removed') {
      enrollCode = `agy_enr_${randomTokenHex(20)}`;
      enrollCodeExpiresAt = toUtcIso(nowMs + ENROLL_TTL_SECONDS * 1000);
      const enrollHash = await sha256Hex(enrollCode);
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           SELECT ?, ?, ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${combinedGuardSql}`,
        ).bind(
          groupId,
          `enroll:${enrollHash}`,
          JSON.stringify({
            user_id: userId,
            expires_at: enrollCodeExpiresAt,
            created_at: nowIso,
          }),
          nowIso,
          ...combinedGuardBinds,
        ),
      );
    }

    const memberStmtIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO members (
           group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${combinedGuardSql}
         ON CONFLICT(group_id, user_id) DO UPDATE SET
           display_name = excluded.display_name,
           google_email = excluded.google_email,
           role = excluded.role,
           status = excluded.status,
           share_weight = excluded.share_weight,
           web_token_hash = excluded.web_token_hash`,
      ).bind(
        groupId,
        userId,
        cleanDisplayName,
        finalGoogleEmail,
        role,
        status,
        shareWeight,
        webTokenHash,
        existing?.joined_at ?? nowIso,
        existing?.created_at ?? nowIso,
        ...combinedGuardBinds,
      ),
    );

    if (status === 'removed') {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE devices SET status = 'revoked'
           WHERE group_id = ? AND user_id = ?
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
        ).bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
        c.env.DB.prepare(
          `UPDATE web_sessions SET group_id = NULL, user_id = NULL
           WHERE group_id = ? AND user_id = ? AND auth_method = 'admin_token'
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
        ).bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
        c.env.DB.prepare(
          `DELETE FROM web_sessions
           WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
        ).bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
      );
    }

    if (body.rotate_web_token === true && webTokenHash) {
      // P1-2: Delete prior member_link sessions when rotating web_token_hash
      stmts.push(
        c.env.DB.prepare(
          `DELETE FROM web_sessions
           WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link' AND credential_hash != ?
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND web_token_hash = ?)${sessionGuard.sql}`,
        ).bind(groupId, userId, webTokenHash, groupId, userId, webTokenHash, ...sessionGuard.binds),
      );
    }

    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${finalGoogleEmail ?? ''}' is already assigned to another member in this group`,
        );
      }
      throw err;
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[memberStmtIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(
        c,
        409,
        'conflict',
        'Group must keep at least one active member with share_weight > 0',
      );
    }

    const allAfterRes = await c.env.DB.prepare(
      `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ?`,
    )
      .bind(groupId)
      .all<MemberDbRow>();
    const normalizedAll = toMemberRecordsWithNormalizedShares(allAfterRes.results ?? []);
    const savedMember = normalizedAll.find((m) => m.user_id === userId)!;

    return c.json({
      member: savedMember,
      enroll_code: enrollCode,
      enroll_code_expires_at: enrollCodeExpiresAt,
      web_login_url: webLoginUrl,
    });
  });

  // -------------------------------------------------------------------------
  // PATCH /v1/admin/members/:user_id
  // -------------------------------------------------------------------------
  app.patch('/v1/admin/members/:user_id', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;

    const groupRes = await resolveTargetGroupId(
      c.env.DB,
      guard.auth,
      c.req.query('group_id') ?? (typeof body.group_id === 'string' ? body.group_id : null),
    );
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const existing = await c.env.DB.prepare(
      `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<MemberDbRow>();
    if (!existing) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }

    const displayName =
      body.display_name !== undefined ? String(body.display_name).trim() : existing.display_name;
    let googleEmail = existing.google_email ?? null;
    if (body.google_email !== undefined) {
      const emailCheck = normalizeGoogleEmail(body.google_email);
      if (!emailCheck.ok) {
        return jsonError(c, 400, 'bad_request', emailCheck.message);
      }
      googleEmail = emailCheck.value;
    }
    const role = (body.role !== undefined ? body.role : existing.role) as MemberRole;
    const status = (body.status !== undefined ? body.status : existing.status) as MemberStatus;
    let shareWeight =
      body.share_weight !== undefined ? Number(body.share_weight) : existing.share_weight;

    // When reactivating a paused/removed member in 'equal' share mode without an explicit share_weight,
    // restore share_weight to 1.0 so they aren't silently stranded at 0% quota!
    if (
      body.share_weight === undefined &&
      existing.status !== 'active' &&
      status === 'active' &&
      shareWeight <= 0
    ) {
      const cfg = await getGroupConfig(c.env.DB, groupId);
      if ((cfg.share_mode ?? 'equal') === 'equal') {
        shareWeight = 1.0;
      }
    }
    if (status === 'removed' && body.share_weight === undefined) {
      shareWeight = 0;
    }

    if (displayName.trim().length < 1 || displayName.length > 32) {
      return jsonError(c, 400, 'bad_request', 'display_name must be 1..32 chars');
    }
    if (!VALID_ROLES.has(role)) return jsonError(c, 400, 'bad_request', 'Invalid role');
    if (!VALID_STATUSES.has(status)) return jsonError(c, 400, 'bad_request', 'Invalid status');
    if (!Number.isFinite(shareWeight) || shareWeight < 0 || shareWeight > 1) {
      return jsonError(c, 400, 'bad_request', 'share_weight must be in [0, 1]');
    }

    if (googleEmail && status !== 'removed') {
      const dupEmail = await c.env.DB.prepare(
        `SELECT user_id FROM members WHERE group_id = ? AND google_email = ? AND user_id != ? AND status != 'removed'`,
      )
        .bind(groupId, googleEmail, userId)
        .first<{ user_id: string }>();
      if (dupEmail) {
        return jsonError(c, 409, 'conflict', `Google email '${googleEmail}' is already assigned to another member in this group`);
      }
    }

    const validActiveInvariant = await assertAtLeastOneActiveWeightedMember(c.env.DB, groupId, {
      user_id: userId,
      status,
      share_weight: shareWeight,
    });
    if (!validActiveInvariant) {
      return jsonError(
        c,
        400,
        'bad_request',
        'Group must keep at least one active member with share_weight > 0',
      );
    }

    const needsOtherActive = status !== 'active' || shareWeight <= 0;
    const activeGuardSql = needsOtherActive
      ? ` AND EXISTS (
          SELECT 1 FROM members other
          WHERE other.group_id = ? AND other.user_id != ? AND other.status = 'active' AND other.share_weight > 0
        )`
      : '';
    const activeGuardBinds = needsOtherActive ? [groupId, userId] : [];
    const targetExistsSql = ` AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ?)`;
    const targetExistsBinds = [groupId, userId];

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const combinedGuardSql = `${sessionGuard.sql}${activeGuardSql}${targetExistsSql}`;
    const combinedGuardBinds = [...sessionGuard.binds, ...activeGuardBinds, ...targetExistsBinds];

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        combinedGuardSql,
        combinedGuardBinds,
      ),
    );

    const updateStmtIdx = stmts.length;
    stmts.push(
      status === 'removed'
        ? c.env.DB.prepare(
            `UPDATE members
             SET display_name = ?, google_email = ?, role = ?, status = ?, share_weight = ?, web_token_hash = NULL
             WHERE group_id = ? AND user_id = ?${sessionGuard.sql}${activeGuardSql}`,
          ).bind(
            displayName,
            googleEmail,
            role,
            status,
            shareWeight,
            groupId,
            userId,
            ...sessionGuard.binds,
            ...activeGuardBinds,
          )
        : c.env.DB.prepare(
            `UPDATE members
             SET display_name = ?, google_email = ?, role = ?, status = ?, share_weight = ?
             WHERE group_id = ? AND user_id = ?${sessionGuard.sql}${activeGuardSql}`,
          ).bind(
            displayName,
            googleEmail,
            role,
            status,
            shareWeight,
            groupId,
            userId,
            ...sessionGuard.binds,
            ...activeGuardBinds,
          ),
    );

    if (status === 'removed') {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE devices SET status = 'revoked'
           WHERE group_id = ? AND user_id = ?
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
        ).bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
        c.env.DB.prepare(
          `UPDATE web_sessions SET group_id = NULL, user_id = NULL
           WHERE group_id = ? AND user_id = ? AND auth_method = 'admin_token'
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
        ).bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
        c.env.DB.prepare(
          `DELETE FROM web_sessions
           WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
        ).bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
      );
    }

    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${googleEmail ?? ''}' is already assigned to another member in this group`,
        );
      }
      throw err;
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[updateStmtIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(
        c,
        409,
        'conflict',
        'Group must keep at least one active member with share_weight > 0',
      );
    }

    const allAfterRes = await c.env.DB.prepare(
      `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ?`,
    )
      .bind(groupId)
      .all<MemberDbRow>();
    const savedMember = toMemberRecordsWithNormalizedShares(allAfterRes.results ?? []).find(
      (m) => m.user_id === userId,
    )!;

    return c.json({
      member: savedMember,
    });
  });

  // -------------------------------------------------------------------------
  // DELETE /v1/admin/members/:user_id (hard-delete if no usage history, else soft-remove & revoke)
  // -------------------------------------------------------------------------
  app.delete('/v1/admin/members/:user_id', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    if (
      guard.auth.kind === 'web_session' &&
      guard.auth.authMethod === 'member_link' &&
      guard.auth.groupId === groupId &&
      guard.auth.userId === userId
    ) {
      return jsonError(c, 400, 'bad_request', 'Cannot delete your own active member account');
    }

    const existing = await c.env.DB.prepare(
      `SELECT user_id FROM members WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{ user_id: string }>();
    if (!existing) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }

    const hasUsage = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM usage_events WHERE group_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(groupId, userId)
      .first<{ ok: number }>();

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const buildDeleteBatch = (softRemove: boolean) => {
      const s: D1PreparedStatement[] = [];
      if (sessionVerify) s.push(sessionVerify);
      // Mutate devices & members BEFORE deleting web_sessions so a group admin deleting themselves
      // does not invalidate their own sessionGuard mid-batch!
      const memberIdx = s.length + 1;
      if (softRemove) {
        s.push(
          c.env.DB.prepare(
            `UPDATE devices SET status = 'revoked' WHERE group_id = ? AND user_id = ?${sessionGuard.sql}`,
          ).bind(groupId, userId, ...sessionGuard.binds),
          c.env.DB.prepare(
            `UPDATE members SET status = 'removed', share_weight = 0, web_token_hash = NULL
             WHERE group_id = ? AND user_id = ?${sessionGuard.sql}`,
          ).bind(groupId, userId, ...sessionGuard.binds),
        );
      } else {
        // Hard-delete path: detach admin_token sessions & delete member_link sessions AFTER checking sessionGuard;
        // FK on web_sessions references (group_id, user_id), so remove target's web_sessions FIRST except caller's own session,
        // then delete devices & members, then delete caller's session if self-delete.
        s.push(
          c.env.DB.prepare(
            `UPDATE web_sessions SET group_id = NULL, user_id = NULL
             WHERE group_id = ? AND user_id = ? AND auth_method = 'admin_token'${sessionGuard.sql}`,
          ).bind(groupId, userId, ...sessionGuard.binds),
          c.env.DB.prepare(
            `DELETE FROM web_sessions
             WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
               AND (? = '' OR session_hash != ?)${sessionGuard.sql}`,
          ).bind(groupId, userId, guard.auth.sessionHash ?? '', guard.auth.sessionHash ?? '', ...sessionGuard.binds),
          c.env.DB.prepare(`DELETE FROM devices WHERE group_id = ? AND user_id = ?${sessionGuard.sql}`).bind(
            groupId,
            userId,
            ...sessionGuard.binds,
          ),
        );
      }
      if (!softRemove) {
        const hardMemberIdx = s.length;
        s.push(
          c.env.DB.prepare(`DELETE FROM members WHERE group_id = ? AND user_id = ?${sessionGuard.sql}`).bind(
            groupId,
            userId,
            ...sessionGuard.binds,
          ),
          ...buildBumpStateVersionStatements(
            c.env.DB,
            groupId,
            nowIso,
            true,
            sessionGuard.sql,
            sessionGuard.binds,
          ),
        );
        return { stmts: s, memberIdx: hardMemberIdx };
      }

      // Soft-remove finishes by cleaning up sessions & bumping state_version
      s.push(
        ...buildBumpStateVersionStatements(
          c.env.DB,
          groupId,
          nowIso,
          true,
          sessionGuard.sql,
          sessionGuard.binds,
        ),
        c.env.DB.prepare(
          `UPDATE web_sessions SET group_id = NULL, user_id = NULL
           WHERE group_id = ? AND user_id = ? AND auth_method = 'admin_token'${sessionGuard.sql}`,
        ).bind(groupId, userId, ...sessionGuard.binds),
        c.env.DB.prepare(
          `DELETE FROM web_sessions
           WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')`,
        ).bind(groupId, userId, groupId, userId),
      );
      return { stmts: s, memberIdx };
    };

    let usedSoftRemove = Boolean(hasUsage);
    let plan = buildDeleteBatch(usedSoftRemove);
    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(plan.stmts);
    } catch (err) {
      // TOCTOU: concurrent usage_events insert hit ON DELETE RESTRICT -> fall back cleanly to soft-remove!
      if (!usedSoftRemove && isForeignKeyConstraintError(err)) {
        usedSoftRemove = true;
        plan = buildDeleteBatch(true);
        batchRes = await c.env.DB.batch(plan.stmts);
      } else {
        throw err;
      }
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[plan.memberIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }

    return c.json({ deleted: !usedSoftRemove, status: usedSoftRemove ? 'removed' : 'deleted' });
  });

  // -------------------------------------------------------------------------
  // POST & DELETE /v1/admin/members/:user_id/web-link (rotate or revoke member login link)
  // -------------------------------------------------------------------------
  app.post('/v1/admin/members/:user_id/web-link', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const member = await c.env.DB.prepare(
      `SELECT user_id, status FROM members WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{ user_id: string; status: MemberStatus }>();
    if (!member) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }
    if (member.status === 'removed') {
      return jsonError(c, 400, 'bad_request', 'Cannot generate web link for a removed member');
    }

    const rawWebToken = `agy_web_${randomTokenHex(24)}`;
    const webTokenHash = await sha256Hex(rawWebToken);
    const origin = new URL(c.req.url).origin;
    const webLoginUrl = `${origin}/#token=${rawWebToken}`;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    stmts.push(
      c.env.DB.prepare(
        `UPDATE members SET web_token_hash = ? WHERE group_id = ? AND user_id = ?${sessionGuard.sql}`,
      ).bind(webTokenHash, groupId, userId, ...sessionGuard.binds),
      c.env.DB.prepare(
        `DELETE FROM web_sessions
         WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND web_token_hash = ?)`,
      ).bind(groupId, userId, groupId, userId, webTokenHash),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    return c.json({ user_id: userId, web_login_url: webLoginUrl });
  });

  app.delete('/v1/admin/members/:user_id/web-link', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    stmts.push(
      c.env.DB.prepare(
        `UPDATE members SET web_token_hash = NULL WHERE group_id = ? AND user_id = ?${sessionGuard.sql}`,
      ).bind(groupId, userId, ...sessionGuard.binds),
      c.env.DB.prepare(
        `DELETE FROM web_sessions
         WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND web_token_hash IS NULL)`,
      ).bind(groupId, userId, groupId, userId),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    return c.body(null, 204);
  });

  // -------------------------------------------------------------------------
  // POST /v1/admin/members/:user_id/enroll-code
  // -------------------------------------------------------------------------
  app.post('/v1/admin/members/:user_id/enroll-code', async (c) => {
    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const member = await c.env.DB.prepare(
      `SELECT user_id, google_email, status FROM members WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{ user_id: string; google_email: string | null; status: MemberStatus }>();
    if (!member) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }
    if (member.status === 'removed') {
      return jsonError(c, 400, 'bad_request', 'Cannot issue enroll code for a removed member');
    }

    let ttlSeconds = ENROLL_TTL_SECONDS;
    const rawBody = await parseJsonBody(c.req.raw);
    if (rawBody.ok && rawBody.data && typeof rawBody.data === 'object' && !Array.isArray(rawBody.data)) {
      const ttlMin = Number((rawBody.data as Record<string, unknown>).ttl_minutes);
      if (Number.isFinite(ttlMin) && ttlMin >= 1 && ttlMin <= 1440) {
        ttlSeconds = Math.round(ttlMin * 60);
      }
    }

    const enrollCode = `agy_enr_${randomTokenHex(20)}`;
    const enrollCodeExpiresAt = toUtcIso(nowMs + ttlSeconds * 1000);
    const enrollHash = await sha256Hex(enrollCode);

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    const insertIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, ?, ?, ?
         FROM (SELECT 1)
         WHERE EXISTS (
           SELECT 1 FROM members m
           JOIN groups g ON g.group_id = m.group_id
           WHERE m.group_id = ? AND m.user_id = ? AND m.status != 'removed' AND g.status = 'active'
         )${sessionGuard.sql}`,
      ).bind(
        groupId,
        `enroll:${enrollHash}`,
        JSON.stringify({
          user_id: userId,
          expires_at: enrollCodeExpiresAt,
          created_at: nowIso,
        }),
        nowIso,
        groupId,
        userId,
        ...sessionGuard.binds,
      ),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[insertIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 400, 'bad_request', 'Cannot issue enroll code for a removed member');
    }

    return c.json({
      group_id: groupId,
      user_id: userId,
      google_email: member.google_email ?? null,
      enroll_code: enrollCode,
      enroll_code_expires_at: enrollCodeExpiresAt,
    });
  });

  // -------------------------------------------------------------------------
  // Member self-service device endpoints (/v1/me/devices, /v1/me/enroll-code)
  // -------------------------------------------------------------------------
  app.get('/v1/me/devices', async (c) => {
    const nowIso = toUtcIso(getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }
    if (!auth.groupId || !auth.userId) {
      return c.json({ devices: [], google_email: null });
    }

    const [devRes, memberRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT device_id, device_name, user_id, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms
         FROM devices
         WHERE group_id = ? AND user_id = ?
         ORDER BY last_seen_at DESC`,
      )
        .bind(auth.groupId, auth.userId)
        .all<DeviceRecord>(),
      c.env.DB.prepare(`SELECT google_email FROM members WHERE group_id = ? AND user_id = ?`)
        .bind(auth.groupId, auth.userId)
        .first<{ google_email: string | null }>(),
    ]);

    return c.json({
      devices: devRes.results ?? [],
      google_email: memberRow?.google_email ?? null,
    });
  });

  app.post('/v1/me/enroll-code', async (c) => {
    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }
    if (auth.kind !== 'web_session') {
      return jsonError(c, 403, 'forbidden', 'Web session required to mint self-service enroll codes');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }
    if (!auth.groupId || !auth.userId) {
      return jsonError(c, 400, 'bad_request', 'No member profile bound to current session');
    }

    const member = await c.env.DB.prepare(
      `SELECT m.user_id, m.google_email, m.status, g.status AS group_status
       FROM members m
       JOIN groups g ON g.group_id = m.group_id
       WHERE m.group_id = ? AND m.user_id = ?`,
    )
      .bind(auth.groupId, auth.userId)
      .first<{ user_id: string; google_email: string | null; status: MemberStatus; group_status: GroupStatus }>();

    if (!member || member.status === 'removed' || member.group_status !== 'active') {
      return jsonError(c, 403, 'forbidden', 'Member is inactive or group archived');
    }

    const enrollCode = `agy_enr_${randomTokenHex(20)}`;
    const enrollCodeExpiresAt = toUtcIso(nowMs + 10 * 60 * 1000); // 10 minutes single-use
    const enrollHash = await sha256Hex(enrollCode);

    await c.env.DB.prepare(
      `INSERT INTO config_kv (group_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)`,
    )
      .bind(
        auth.groupId,
        `enroll:${enrollHash}`,
        JSON.stringify({
          user_id: auth.userId,
          expires_at: enrollCodeExpiresAt,
          created_at: nowIso,
        }),
        nowIso,
      )
      .run();

    return c.json({
      group_id: auth.groupId,
      user_id: auth.userId,
      google_email: member.google_email ?? null,
      enroll_code: enrollCode,
      enroll_code_expires_at: enrollCodeExpiresAt,
    });
  });

  app.patch('/v1/me/devices/:device_id', async (c) => {
    const nowIso = toUtcIso(getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }
    if (auth.kind !== 'web_session') {
      return jsonError(c, 403, 'forbidden', 'Web session required to manage personal devices');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }
    if (!auth.groupId || !auth.userId) {
      return jsonError(c, 403, 'forbidden', 'No member profile bound to current session');
    }

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const deviceName = String((parsed.data as Record<string, unknown>).device_name ?? '').trim();
    if (deviceName.length < 1 || deviceName.length > 64) {
      return jsonError(c, 400, 'bad_request', 'device_name must be 1..64 chars');
    }

    const deviceId = c.req.param('device_id');
    const res = await c.env.DB.prepare(
      `UPDATE devices SET device_name = ? WHERE group_id = ? AND user_id = ? AND device_id = ?`,
    )
      .bind(deviceName, auth.groupId, auth.userId, deviceId)
      .run();

    if ((res.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Device '${deviceId}' not found`);
    }

    return c.json({ device_id: deviceId, device_name: deviceName });
  });

  app.delete('/v1/me/devices/:device_id', async (c) => {
    const nowIso = toUtcIso(getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }
    if (auth.kind !== 'web_session') {
      return jsonError(c, 403, 'forbidden', 'Web session required to revoke personal devices');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }
    if (!auth.groupId || !auth.userId) {
      return jsonError(c, 403, 'forbidden', 'No member profile bound to current session');
    }

    const deviceId = c.req.param('device_id');
    const devExistsSql = ` AND EXISTS (SELECT 1 FROM devices WHERE group_id = ? AND user_id = ? AND device_id = ?)`;
    const devExistsBinds = [auth.groupId, auth.userId, deviceId];
    const batchRes = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE devices SET status = 'revoked' WHERE group_id = ? AND user_id = ? AND device_id = ?`,
      ).bind(auth.groupId, auth.userId, deviceId),
      ...buildBumpStateVersionStatements(c.env.DB, auth.groupId, nowIso, true, devExistsSql, devExistsBinds),
    ]);

    if ((batchRes[0]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Device '${deviceId}' not found`);
    }

    return c.json({ device_id: deviceId, status: 'revoked', revoked_at: nowIso });
  });

  // -------------------------------------------------------------------------
  // POST /v1/admin/devices/:device_id/revoke AND DELETE /v1/admin/devices/:device_id
  // -------------------------------------------------------------------------
  async function handleRevokeDevice(c: Context<{ Bindings: Env }>) {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const deviceId = c.req.param('device_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const devExistsSql = ` AND EXISTS (SELECT 1 FROM devices WHERE group_id = ? AND device_id = ?)`;
    const devExistsBinds = [groupId, deviceId];

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    const revokeIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `UPDATE devices
         SET status = 'revoked'
         WHERE group_id = ? AND device_id = ?${sessionGuard.sql}`,
      ).bind(groupId, deviceId, ...sessionGuard.binds),
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        `${sessionGuard.sql}${devExistsSql}`,
        [...sessionGuard.binds, ...devExistsBinds],
      ),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[revokeIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Device '${deviceId}' not found`);
    }

    return c.json({
      device_id: deviceId,
      status: 'revoked',
      revoked_at: nowIso,
    });
  }

  app.patch('/v1/admin/devices/:device_id', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const deviceId = c.req.param('device_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const deviceName = String((parsed.data as Record<string, unknown>).device_name ?? '').trim();
    if (deviceName.length < 1 || deviceName.length > 64) {
      return jsonError(c, 400, 'bad_request', 'device_name must be 1..64 chars');
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    const updateIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `UPDATE devices SET device_name = ? WHERE group_id = ? AND device_id = ?${sessionGuard.sql}`,
      ).bind(deviceName, groupId, deviceId, ...sessionGuard.binds),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[updateIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Device '${deviceId}' not found`);
    }

    return c.json({ device_id: deviceId, device_name: deviceName });
  });

  app.post('/v1/admin/devices/:device_id/revoke', handleRevokeDevice);
  app.delete('/v1/admin/devices/:device_id', handleRevokeDevice);

  // -------------------------------------------------------------------------
  // DELETE /v1/admin/backfills/:backfill_id (Admin-scoped group backfill rollback)
  // -------------------------------------------------------------------------
  app.delete('/v1/admin/backfills/:backfill_id', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const backfillId = c.req.param('backfill_id');
    if (!BACKFILL_ID_RE.test(backfillId)) {
      return jsonError(
        c,
        400,
        'bad_request',
        'Invalid backfill_id (must match ^bf_[A-Za-z0-9_-]{8,48}$)',
      );
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const affectedRows = await c.env.DB.prepare(
      `SELECT DISTINCT user_id FROM usage_events WHERE group_id = ? AND backfill_id = ?`,
    )
      .bind(groupId, backfillId)
      .all<{ user_id: string }>();
    const affectedUsers = (affectedRows.results ?? []).map((r) => r.user_id).filter(Boolean);

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    const delIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `DELETE FROM usage_events WHERE group_id = ? AND backfill_id = ?${sessionGuard.sql}`,
      ).bind(groupId, backfillId, ...sessionGuard.binds),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    const deletedCount = batchRes[delIdx]?.meta?.changes ?? 0;
    if (deletedCount > 0) {
      const cleanupStmts: D1PreparedStatement[] = [];
      for (const uid of affectedUsers) {
        cleanupStmts.push(
          c.env.DB.prepare(
            `DELETE FROM config_kv WHERE group_id = ? AND key >= ? AND key < ?${sessionGuard.sql}`,
          ).bind(groupId, `alert:${uid}:`, `alert:${uid};`, ...sessionGuard.binds),
        );
      }
      cleanupStmts.push(
        ...buildBumpStateVersionStatements(
          c.env.DB,
          groupId,
          nowIso,
          true,
          sessionGuard.sql,
          sessionGuard.binds,
        ),
      );
      await c.env.DB.batch(cleanupStmts);
    }

    const resp: BackfillRollbackResponse = {
      backfill_id: backfillId,
      deleted_count: deletedCount,
      server_time_utc: nowIso,
    };
    return c.json(resp);
  });

  // -------------------------------------------------------------------------
  // PUT /v1/admin/config & PUT /v1/admin/rates
  // -------------------------------------------------------------------------
  app.put('/v1/admin/config', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;
    if (body.group_config === undefined && body.model_rates === undefined) {
      return jsonError(c, 400, 'bad_request', 'Provide group_config and/or model_rates');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    if (body.group_config !== undefined) {
      const check = validateGroupConfig(body.group_config);
      if (!check.ok) {
        return jsonError(c, 400, 'bad_request', check.message);
      }
      const existingGroup = await c.env.DB.prepare(
        `SELECT plan_tier, name FROM groups WHERE group_id = ?`,
      )
        .bind(groupId)
        .first<{ plan_tier: PlanTier; name: string }>();
      const currentCfg = await getGroupConfig(c.env.DB, groupId, existingGroup);
      const mergedNotifiers = mergeNotifiersConfig(currentCfg.notifiers, check.value.notifiers);
      const cfg: GroupConfig = {
        ...check.value,
        group_name: check.value.group_name.trim(),
        notifiers: mergedNotifiers,
      };
      // P0-1: Strictly enforce group-scoped notifier env bindings & Telegram allowed_chat_ids
      const notifierCheck = validateNotifierConfigForGroup(groupId, cfg.notifiers, c.env);
      if (!notifierCheck.ok) {
        return jsonError(c, notifierCheck.status, notifierCheck.error, notifierCheck.message);
      }
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           SELECT ?, 'group_config', ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}
           ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(groupId, JSON.stringify(cfg), nowIso, ...sessionGuard.binds),
        c.env.DB.prepare(
          `UPDATE groups SET name = ?, plan_tier = ? WHERE group_id = ?${sessionGuard.sql}`,
        ).bind(cfg.group_name, cfg.plan_tier, groupId, ...sessionGuard.binds),
      );
      if (existingGroup && cfg.plan_tier !== existingGroup.plan_tier) {
        stmts.push(
          ...buildPresetCapSyncStatements(
            c.env.DB,
            groupId,
            cfg.plan_tier,
            nowIso,
            sessionGuard.sql,
            sessionGuard.binds,
          ),
        );
      }
    }

    if (body.model_rates !== undefined) {
      const check = validateModelRates(body.model_rates);
      if (!check.ok) {
        return jsonError(c, 400, 'bad_request', check.message);
      }
      const rates: ModelRates = check.value;
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           SELECT ?, 'model_rates', ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}
           ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(groupId, JSON.stringify(rates), nowIso, ...sessionGuard.binds),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        sessionGuard.sql,
        sessionGuard.binds,
      ),
      c.env.DB.prepare(
        `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = ? AND key = 'state_version'`,
      ).bind(groupId),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    const verRow = (batchRes[batchRes.length - 1]?.results?.[0] as { v?: number } | undefined) ?? undefined;
    const stateVersion = Number(verRow?.v ?? 1);

    return c.json({
      updated_at: nowIso,
      state_version: stateVersion,
    });
  });

  app.get('/v1/admin/rates', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, false);
    if (!guard.ok) return guard.response;

    const requestedGroupId = c.req.query('group_id')?.trim();
    if (requestedGroupId) {
      const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, requestedGroupId);
      if (!groupRes.ok) {
        return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
      }
      const rates = await getModelRates(c.env.DB, groupRes.groupId);
      return c.json({ model_rates: rates });
    }

    const rates = await getGlobalModelRates(c.env.DB);
    return c.json({ model_rates: rates });
  });

  app.put('/v1/admin/rates', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const raw = parsed.data as Record<string, unknown>;
    const ratesCandidate = raw.model_rates !== undefined ? raw.model_rates : raw;
    const check = validateModelRates(ratesCandidate);
    if (!check.ok) {
      return jsonError(c, 400, 'bad_request', check.message);
    }

    const requestedGroupId = c.req.query('group_id')?.trim();
    const isWorkerOperator =
      guard.auth.kind === 'admin_bearer' ||
      (guard.auth.kind === 'web_session' && guard.auth.authMethod === 'admin_token');

    // Global Hub-wide model_rates mode when operator omits ?group_id=
    if (!requestedGroupId && isWorkerOperator) {
      const allGroupsRes = await c.env.DB.prepare(
        `SELECT group_id FROM groups WHERE status IN ('active', 'archived')`,
      ).all<{ group_id: string }>();
      const groupIds = (allGroupsRes.results ?? []).map((r) => r.group_id);

      const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
      const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
      const ratesJson = JSON.stringify({ ...check.value, updated_at: nowIso });

      // Write global_kv first + chunk per-group updates (<= 10 groups = <= 31 stmts per batch < D1 50-stmt limit)
      const headStmts: D1PreparedStatement[] = [];
      if (sessionVerify) headStmts.push(sessionVerify);
      headStmts.push(
        c.env.DB.prepare(
          `INSERT INTO global_kv (key, value_json, updated_at)
           SELECT 'model_rates', ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(ratesJson, nowIso, ...sessionGuard.binds),
      );
      const headRes = await c.env.DB.batch(headStmts);
      if (sessionVerify && (headRes[0]?.meta?.changes ?? 0) === 0) {
        return rejectRevokedAdminSession(c, nowIso);
      }

      const GROUPS_PER_BATCH = 10;
      for (let i = 0; i < groupIds.length; i += GROUPS_PER_BATCH) {
        const slice = groupIds.slice(i, i + GROUPS_PER_BATCH);
        const chunkStmts: D1PreparedStatement[] = [];
        for (const gid of slice) {
          chunkStmts.push(
            c.env.DB.prepare(
              `INSERT INTO config_kv (group_id, key, value_json, updated_at)
               SELECT ?, 'model_rates', ?, ?
               FROM (SELECT 1)
               WHERE 1 = 1${sessionGuard.sql}
               ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
            ).bind(gid, ratesJson, nowIso, ...sessionGuard.binds),
            ...buildBumpStateVersionStatements(
              c.env.DB,
              gid,
              nowIso,
              true,
              sessionGuard.sql,
              sessionGuard.binds,
            ),
          );
        }
        if (chunkStmts.length > 0) {
          await c.env.DB.batch(chunkStmts);
        }
      }

      return c.json({
        updated_at: nowIso,
        updated_groups: groupIds.length,
        state_version: 1,
      });
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, requestedGroupId);
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const ratesJson = JSON.stringify({ ...check.value, updated_at: nowIso });
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'model_rates', ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${sessionGuard.sql}
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).bind(groupId, ratesJson, nowIso, ...sessionGuard.binds),
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        sessionGuard.sql,
        sessionGuard.binds,
      ),
      c.env.DB.prepare(
        `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = ? AND key = 'state_version'`,
      ).bind(groupId),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    const verRow = (batchRes[batchRes.length - 1]?.results?.[0] as { v?: number } | undefined) ?? undefined;
    const stateVersion = Number(verRow?.v ?? 1);

    return c.json({
      updated_at: nowIso,
      state_version: stateVersion,
    });
  });

  // -------------------------------------------------------------------------
  // Window admin actions:
  //   POST /v1/admin/windows/override
  //   POST /v1/admin/windows/:pool/:win/reset
  //   POST /v1/admin/windows/:pool/:win/recalibrate
  // -------------------------------------------------------------------------
  async function applyWindowOverride(
    c: Context<{ Bindings: Env }>,
    auth: AuthContext,
    groupId: string,
    poolId: PoolId,
    windowType: WindowType,
    opts: {
      capUsd?: number;
      resetAccountingNow?: boolean;
      triggerAutoRecalibrate?: boolean;
    },
    nowIso: string,
  ) {
    // P1-6: Build minimal SET clause so /reset ONLY touches accounting_started_at + updated_at
    // and NEVER clobbers concurrent calibration's cap_usd/cap_source/remaining_pct!
    const setClauses: string[] = [];
    const setBinds: unknown[] = [];

    if (opts.capUsd !== undefined) {
      if (typeof opts.capUsd !== 'number' || !Number.isFinite(opts.capUsd) || opts.capUsd <= 0) {
        return jsonError(c, 400, 'bad_request', 'cap_usd must be > 0');
      }
      // Only update cap_usd & cap_source — preserve telemetry `source` ('t3_cache'/'agy_cli')!
      setClauses.push(`cap_usd = ?`, `cap_source = 'admin_override'`);
      setBinds.push(opts.capUsd);
    }

    if (opts.triggerAutoRecalibrate) {
      if (opts.capUsd === undefined) {
        const gRow = await c.env.DB.prepare(`SELECT plan_tier FROM groups WHERE group_id = ?`)
          .bind(groupId)
          .first<{ plan_tier: PlanTier }>();
        const presetCap = (TIER_PRESETS[gRow?.plan_tier ?? 'ultra_5x'] ?? TIER_PRESETS.ultra_5x)[poolId][windowType];
        setClauses.push(`cap_usd = ?`, `cap_source = 'preset'`);
        setBinds.push(presetCap);
      } else {
        // If both capUsd and triggerAutoRecalibrate are sent, recalibrate takes precedence on cap_source
        setClauses[setClauses.indexOf(`cap_source = 'admin_override'`)] = `cap_source = 'preset'`;
      }
    }

    if (opts.resetAccountingNow) {
      setClauses.push(`accounting_started_at = ?`);
      setBinds.push(nowIso);
    }

    setClauses.push(`updated_at = ?`);
    setBinds.push(nowIso);

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(auth, nowIso);
    const winExistsSql = ` AND EXISTS (SELECT 1 FROM quota_windows WHERE group_id = ? AND pool_id = ? AND window_type = ?)`;
    const winExistsBinds = [groupId, poolId, windowType];

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    const updateIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `UPDATE quota_windows
         SET ${setClauses.join(', ')}
         WHERE group_id = ? AND pool_id = ? AND window_type = ?${sessionGuard.sql}`,
      ).bind(...setBinds, groupId, poolId, windowType, ...sessionGuard.binds),
    );

    if (opts.triggerAutoRecalibrate) {
      stmts.push(
        c.env.DB.prepare(
          `DELETE FROM config_kv WHERE group_id = ? AND key = ?${sessionGuard.sql}${winExistsSql}`,
        ).bind(
          groupId,
          calibrationKvKey(poolId, windowType),
          ...sessionGuard.binds,
          ...winExistsBinds,
        ),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        `${sessionGuard.sql}${winExistsSql}`,
        [...sessionGuard.binds, ...winExistsBinds],
      ),
      c.env.DB.prepare(
        `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = ? AND key = 'state_version'`,
      ).bind(groupId),
      c.env.DB.prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ? AND pool_id = ? AND window_type = ?`,
      ).bind(groupId, poolId, windowType),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[updateIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Window ${poolId}/${windowType} not found`);
    }

    const verRow = (batchRes[batchRes.length - 2]?.results?.[0] as { v?: number } | undefined) ?? undefined;
    const updated = batchRes[batchRes.length - 1]?.results?.[0] as QuotaWindowRecord | undefined;

    return c.json({
      window: updated!,
      state_version: Number(verRow?.v ?? 1),
    });
  }

  app.post('/v1/admin/windows/override', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;
    if (!VALID_POOLS.has(body.pool_id as PoolId) || !VALID_WINDOWS.has(body.window_type as WindowType)) {
      return jsonError(c, 400, 'bad_request', 'Invalid pool_id or window_type');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    return applyWindowOverride(
      c,
      guard.auth,
      groupRes.groupId,
      body.pool_id as PoolId,
      body.window_type as WindowType,
      {
        capUsd: body.cap_usd as number | undefined,
        resetAccountingNow: body.reset_accounting_now === true,
        triggerAutoRecalibrate: body.trigger_auto_recalibrate === true,
      },
      nowIso,
    );
  });

  app.post('/v1/admin/windows/:pool/:win/reset', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const pool = c.req.param('pool') as PoolId;
    const win = c.req.param('win') as WindowType;
    if (!VALID_POOLS.has(pool) || !VALID_WINDOWS.has(win)) {
      return jsonError(c, 400, 'bad_request', 'Invalid pool or window');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    return applyWindowOverride(
      c,
      guard.auth,
      groupRes.groupId,
      pool,
      win,
      { resetAccountingNow: true },
      nowIso,
    );
  });

  app.post('/v1/admin/windows/:pool/:win/recalibrate', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const pool = c.req.param('pool') as PoolId;
    const win = c.req.param('win') as WindowType;
    if (!VALID_POOLS.has(pool) || !VALID_WINDOWS.has(win)) {
      return jsonError(c, 400, 'bad_request', 'Invalid pool or window');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    return applyWindowOverride(
      c,
      guard.auth,
      groupRes.groupId,
      pool,
      win,
      { triggerAutoRecalibrate: true },
      nowIso,
    );
  });

  // -------------------------------------------------------------------------
  // POST /v1/admin/notify-test AND POST /v1/admin/notify/test
  // -------------------------------------------------------------------------
  async function handleNotifyTest(c: Context<{ Bindings: Env }>) {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    const groupConfig = await getGroupConfig(c.env.DB, groupRes.groupId);
    const results = await sendTestNotifications(
      groupRes.groupId,
      groupConfig,
      c.env,
      nowIso,
      fetchImpl,
    );
    return c.json({ results });
  }

  app.post('/v1/admin/notify-test', handleNotifyTest);
  app.post('/v1/admin/notify/test', handleNotifyTest);

  // -------------------------------------------------------------------------
  // API 404 guard & Static Assets fallback for Web Dashboard
  // -------------------------------------------------------------------------
  app.all('/v1/*', (c) => {
    return jsonError(c, 404, 'not_found', `Route not found: ${c.req.method} ${c.req.path}`);
  });

  app.all('*', async (c) => {
    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.text('Not Found', 404);
  });

  return app;
}

export interface CronCleanupStats {
  pruned_events: number;
  pruned_sessions: number;
  pruned_enroll_codes: number;
  d1_calls: number;
}

/**
 * Daily Cron handler (`0 3 * * *`):
 * Strictly bounded within <= 40 D1 calls per invocation (under Cloudflare D1 Free 50-call limit):
 * 1. Q11: Indexed expired web_sessions cleanup (reserved budget, runs FIRST)
 * 2. Indexed expired enroll:* keys cleanup in config_kv (reserved budget, runs SECOND)
 * 3. Q10 + per-group indexed 500-row retention sweeps across ALL groups (active AND archived),
 *    stopping cleanly when the D1 call budget is reached so the next run continues safely.
 */
export async function runScheduledCleanup(
  db: D1Database,
  nowMs: number = Date.now(),
): Promise<CronCleanupStats> {
  const nowIso = toUtcIso(nowMs);
  let d1Calls = 0;

  // 1. Q11: Indexed cleanup of expired web_sessions (always runs first)
  const sessRes = await db
    .prepare(`DELETE FROM web_sessions WHERE expires_at <= ?`)
    .bind(nowIso)
    .run();
  d1Calls += 1;
  const prunedSessions = sessRes.meta?.changes ?? 0;

  // 2. Indexed cleanup of expired single-use enroll codes via idx_config_kv_key range scan (0 SCANs)
  const enrollRes = await db
    .prepare(
      `DELETE FROM config_kv
       WHERE key >= 'enroll:' AND key < 'enroll;'
         AND json_extract(value_json, '$.expires_at') <= ?`,
    )
    .bind(nowIso)
    .run();
  d1Calls += 1;
  const prunedEnrollCodes = enrollRes.meta?.changes ?? 0;

  // 3. Load retention_days across ALL groups (active AND archived) via idx_groups_status_created (0 SCANs)
  const groupConfigsRes = await db
    .prepare(
      `SELECT g.group_id, kv.value_json
       FROM groups g
       LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config'
       WHERE g.status IN ('active', 'archived')`,
    )
    .all<{ group_id: string; value_json: string | null }>();
  d1Calls += 1;

  const perGroupRetention: Array<{ groupId: string; days: number }> = [];
  let maxRetentionDays = 0;
  for (const row of groupConfigsRes.results ?? []) {
    let days = 30;
    if (row.value_json) {
      try {
        const parsed = JSON.parse(row.value_json) as Partial<GroupConfig>;
        if (typeof parsed.retention_days === 'number' && parsed.retention_days >= 7) {
          days = parsed.retention_days;
        }
      } catch {
        days = 30;
      }
    }
    perGroupRetention.push({ groupId: row.group_id, days });
    if (days > maxRetentionDays) maxRetentionDays = days;
  }
  if (maxRetentionDays === 0) maxRetentionDays = 30;

  // Prune stale alert:* keys older than maxRetentionDays via idx_config_kv_key (0 SCANs)
  if (d1Calls < MAX_CRON_D1_CALLS) {
    const alertCutoffIso = toUtcIso(nowMs - maxRetentionDays * 86400 * 1000);
    await db
      .prepare(
        `DELETE FROM config_kv
         WHERE key >= 'alert:' AND key < 'alert;' AND updated_at <= ?`,
      )
      .bind(alertCutoffIso)
      .run();
    d1Calls += 1;
  }

  let prunedEvents = 0;

  // 4. Q10: Global indexed 500-row loop using idx_events_ts (bounded by remaining D1 call budget)
  const globalCutoffIso = toUtcIso(nowMs - maxRetentionDays * 86400 * 1000);
  while (d1Calls < MAX_CRON_D1_CALLS) {
    const res = await db
      .prepare(
        `DELETE FROM usage_events
         WHERE rowid IN (
           SELECT rowid FROM usage_events
           WHERE event_ts < ?
           LIMIT 500
         )`,
      )
      .bind(globalCutoffIso)
      .run();
    d1Calls += 1;
    const changes = res.meta?.changes ?? 0;
    prunedEvents += changes;
    if (changes < 500) break;
  }

  // 5. Per-group indexed sweep via idx_events_group_ts for any active OR archived group with retention_days < maxRetentionDays
  for (const g of perGroupRetention) {
    if (d1Calls >= MAX_CRON_D1_CALLS) break;
    if (g.days >= maxRetentionDays) continue;
    const cutoffIso = toUtcIso(nowMs - g.days * 86400 * 1000);
    while (d1Calls < MAX_CRON_D1_CALLS) {
      const res = await db
        .prepare(
          `DELETE FROM usage_events
           WHERE rowid IN (
             SELECT rowid FROM usage_events
             WHERE group_id = ? AND event_ts < ?
             LIMIT 500
           )`,
        )
        .bind(g.groupId, cutoffIso)
        .run();
      d1Calls += 1;
      const changes = res.meta?.changes ?? 0;
      prunedEvents += changes;
      if (changes < 500) break;
    }
  }

  return {
    pruned_events: prunedEvents,
    pruned_sessions: prunedSessions,
    pruned_enroll_codes: prunedEnrollCodes,
    d1_calls: d1Calls,
  };
}
