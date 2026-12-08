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
  EVENT_ID_RE,
  GROUP_OR_DEVICE_ID_RE,
  isValidUtcIso,
  parseUtcMs,
  SCHEMA_VER_RE,
  toUtcIso,
  USER_ID_RE,
  validateGroupConfig,
} from './defaults.js';
import { runInstantUserAlerts, sendTestNotifications } from './notify.js';
import { priceUsageEvent, validateModelRates } from './pricing.js';
import {
  buildInitGroupStatements,
  buildStateEtag,
  bumpStateVersion,
  getGroupConfig,
  getModelRates,
  getOrComputeBreakdown,
  getOrComputeGroupState,
  invalidateStateCache,
  projectUserState,
} from './state.js';
import type {
  AuthContext,
  ClientApp,
  DeviceOS,
  DeviceRecord,
  Env,
  ErrorCode,
  GroupConfig,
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
  UsageEventInput,
  WindowType,
} from './types.js';

export interface AppOptions {
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

const MAX_INGEST_BYTES = 256 * 1024;
const MAX_INGEST_EVENTS = 200;
const INGEST_CHUNK_ROWS = 5; // 5 rows * 17 columns = 85 params <= D1 100-param limit
const SESSION_TTL_SECONDS = 7 * 86400;
const ENROLL_TTL_SECONDS = 24 * 3600;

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

type HttpStatus = 200 | 201 | 204 | 304 | 400 | 401 | 403 | 404 | 409 | 413 | 500;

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
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      return { ok: false, eventId, message: `Invalid ${tokField}` };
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

function toMemberRecord(row: MemberDbRow): MemberRecord {
  return {
    user_id: row.user_id,
    display_name: row.display_name,
    role: row.role,
    status: row.status,
    share_weight: row.share_weight,
    joined_at: row.joined_at,
  };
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

export function createApp(options: AppOptions = {}) {
  const getNow = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl ?? fetch;

  const app = new Hono<{ Bindings: Env }>();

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
      user_id: result.user_id,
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

    // Build chunked INSERT OR IGNORE (<= 5 rows/stmt = 85 params <= 100 D1 param limit)
    const batchStmts: D1PreparedStatement[] = [];
    const insertStmtCount = Math.ceil(validRows.length / INGEST_CHUNK_ROWS);

    for (let i = 0; i < validRows.length; i += INGEST_CHUNK_ROWS) {
      const chunk = validRows.slice(i, i + INGEST_CHUNK_ROWS);
      const placeholders = chunk
        .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .join(', ');
      const bindings: unknown[] = [];
      for (const r of chunk) {
        bindings.push(
          auth.groupId,
          r.event_id,
          auth.userId,
          auth.deviceId,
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
          nowIso,
        );
      }
      batchStmts.push(
        c.env.DB.prepare(
          `INSERT OR IGNORE INTO usage_events (
             group_id, event_id, user_id, device_id, client_app, model, pool_id,
             input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
             api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts, ingested_at
           ) VALUES ${placeholders}`,
        ).bind(...bindings),
      );
    }

    // Update device heartbeat & logs_flushed_until watermark
    batchStmts.push(
      c.env.DB.prepare(
        `UPDATE devices
         SET last_seen_at = ?,
             logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END,
             agent_version = ?,
             clock_skew_ms = ?
         WHERE group_id = ? AND device_id = ?`,
      ).bind(
        nowIso,
        bodyObj.logs_flushed_until,
        bodyObj.logs_flushed_until,
        bodyObj.agent_version,
        clockSkewMs,
        auth.groupId,
        auth.deviceId,
      ),
    );

    // Advance state_version atomically when valid rows were processed
    if (validRows.length > 0) {
      batchStmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           VALUES (?, 'state_version', '1', ?)
           ON CONFLICT(group_id, key) DO UPDATE
           SET value_json = CAST(CAST(config_kv.value_json AS INTEGER) + 1 AS TEXT),
               updated_at = excluded.updated_at`,
        ).bind(auth.groupId, nowIso),
      );
    }

    const batchResults = await c.env.DB.batch(batchStmts);

    let acceptedCount = 0;
    for (let i = 0; i < insertStmtCount; i++) {
      acceptedCount += batchResults[i]?.meta?.changes ?? 0;
    }
    const duplicateCount = validRows.length - acceptedCount;

    // Instant per-user strict alert evaluation via Q3 (decoupled from 5-min group cache)
    if (acceptedCount > 0 && touchedPools.size > 0) {
      await runInstantUserAlerts(
        c.env.DB,
        c.env,
        auth.groupId,
        auth.userId,
        Array.from(touchedPools),
        groupConfig,
        nowMs,
        bodyObj.is_backfill,
        fetchImpl,
      );
    }

    const resp: IngestBatchResponse = {
      accepted_count: acceptedCount,
      duplicate_count: duplicateCount,
      ignored_count: ignoredCount,
      rejected,
      server_time_utc: nowIso,
      clock_skew_ms: clockSkewMs,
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

      validatedAnchors.push(item as unknown as QuotaAnchorItem);
    }

    const nowMs = getNow().getTime();
    const nowIso = toUtcIso(nowMs);

    // Record device logs_flushed_until watermark BEFORE calibration checks
    await c.env.DB.prepare(
      `UPDATE devices
       SET last_seen_at = ?,
           logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END
       WHERE group_id = ? AND device_id = ?`,
    )
      .bind(nowIso, body.logs_flushed_until, body.logs_flushed_until, auth.groupId, auth.deviceId)
      .run();

    const groupConfig = await getGroupConfig(c.env.DB, auth.groupId);

    let updatedWindows = 0;
    let ignoredOutOfOrder = 0;

    for (const anchor of validatedAnchors) {
      const res = await processAnchorForWindow(
        c.env.DB,
        auth.groupId,
        anchor,
        groupConfig.calibration,
        nowMs,
      );
      if (res.updated) updatedWindows += 1;
      if (res.ignoredOutOfOrder) ignoredOutOfOrder += 1;
    }

    if (updatedWindows > 0) {
      await invalidateStateCache(c.env.DB, auth.groupId);
      await bumpStateVersion(c.env.DB, auth.groupId, nowIso, false);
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

    if (auth.kind === 'admin_bearer' || (auth.kind === 'web_session' && auth.authMethod === 'admin_token')) {
      const res = await c.env.DB.prepare(
        `SELECT g.group_id, g.name AS group_name, g.plan_tier,
                COUNT(CASE WHEN m.status != 'removed' THEN 1 END) AS member_count
         FROM groups g
         LEFT JOIN members m ON m.group_id = g.group_id
         WHERE g.status = 'active'
         GROUP BY g.group_id, g.name, g.plan_tier
         ORDER BY g.created_at ASC, g.group_id ASC`,
      ).all<{
        group_id: string;
        group_name: string;
        plan_tier: PlanTier;
        member_count: number;
      }>();

      for (const r of res.results ?? []) {
        groups.push({
          group_id: r.group_id,
          group_name: r.group_name,
          plan_tier: r.plan_tier,
          member_count: Number(r.member_count ?? 0),
          role: 'admin',
        });
      }
    } else if (auth.groupId) {
      const row = await c.env.DB.prepare(
        `SELECT g.group_id, g.name AS group_name, g.plan_tier,
                COUNT(CASE WHEN m.status != 'removed' THEN 1 END) AS member_count
         FROM groups g
         LEFT JOIN members m ON m.group_id = g.group_id
         WHERE g.group_id = ? AND g.status = 'active'
         GROUP BY g.group_id, g.name, g.plan_tier`,
      )
        .bind(auth.groupId)
        .first<{
          group_id: string;
          group_name: string;
          plan_tier: PlanTier;
          member_count: number;
        }>();

      if (row) {
        groups.push({
          group_id: row.group_id,
          group_name: row.group_name,
          plan_tier: row.plan_tier,
          member_count: Number(row.member_count ?? 0),
          role: auth.role,
        });
      }
    }

    return c.json({ groups });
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
      return jsonError(c, 404, 'not_found', 'Target member not found in group');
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

    let sessionGroupId: string;
    let sessionUserId: string;
    let sessionRole: MemberRole;
    let authMethod: 'admin_token' | 'member_link';

    if (isAdminBearerToken(c.env, body.token)) {
      const adminMember = requestedGroupId
        ? await c.env.DB.prepare(
            `SELECT m.group_id, m.user_id
             FROM members m
             JOIN groups g ON g.group_id = m.group_id
             WHERE m.group_id = ? AND g.status = 'active' AND m.status != 'removed'
             ORDER BY CASE WHEN m.role = 'admin' THEN 0 ELSE 1 END, m.joined_at ASC
             LIMIT 1`,
          )
            .bind(requestedGroupId)
            .first<{ group_id: string; user_id: string }>()
        : await c.env.DB.prepare(
            `SELECT m.group_id, m.user_id
             FROM members m
             JOIN groups g ON g.group_id = m.group_id
             WHERE g.status = 'active' AND m.status != 'removed'
             ORDER BY CASE WHEN m.role = 'admin' THEN 0 ELSE 1 END, g.created_at ASC, m.joined_at ASC
             LIMIT 1`,
          ).first<{ group_id: string; user_id: string }>();

      if (!adminMember) {
        return jsonError(c, 401, 'unauthorized', 'No active group member available for admin session');
      }
      sessionGroupId = adminMember.group_id;
      sessionUserId = adminMember.user_id;
      sessionRole = 'admin';
      authMethod = 'admin_token';
    } else {
      const tokenHash = await sha256Hex(body.token);
      const memberRow = await c.env.DB.prepare(
        `SELECT m.group_id, m.user_id, m.role
         FROM members m
         JOIN groups g ON g.group_id = m.group_id
         WHERE m.web_token_hash = ? AND m.status != 'removed' AND g.status = 'active'`,
      )
        .bind(tokenHash)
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
      `INSERT INTO web_sessions (session_hash, group_id, user_id, auth_method, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(sessionHash, sessionGroupId, sessionUserId, authMethod, expiresAt, nowIso)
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
    const session = await authenticateWebSession(c.env.DB, cookieToken, nowIso);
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
        `SELECT group_id, user_id, display_name, role, status, share_weight, web_token_hash, joined_at, created_at
         FROM members
         WHERE group_id = ?
         ORDER BY joined_at ASC, user_id ASC`,
      )
        .bind(groupId)
        .all<MemberDbRow>(),
      c.env.DB.prepare(
        `SELECT device_id, user_id, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms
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
      members: (membersRes.results ?? []).map(toMemberRecord),
      devices: devicesRes.results ?? [],
      windows: windowsRes.results ?? [],
      group_config: groupConfig,
      model_rates: modelRates,
    });
  });

  // -------------------------------------------------------------------------
  // POST /v1/admin/groups (create a new isolated family group!)
  // -------------------------------------------------------------------------
  app.post('/v1/admin/groups', async (c) => {
    const nowIso = toUtcIso(getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c.req.raw);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return jsonError(c, 400, 'bad_request', 'Invalid JSON body');
    }
    const body = parsed.data as Record<string, unknown>;
    if (typeof body.group_id !== 'string' || !GROUP_OR_DEVICE_ID_RE.test(body.group_id)) {
      return jsonError(c, 400, 'bad_request', 'Invalid group_id format');
    }
    const groupName = typeof body.name === 'string' ? body.name.trim() : typeof body.group_name === 'string' ? body.group_name.trim() : '';
    if (groupName.length < 1 || groupName.length > 64) {
      return jsonError(c, 400, 'bad_request', 'name must be 1..64 chars');
    }
    const planTier: PlanTier =
      body.plan_tier === undefined ? 'ultra_5x' : (body.plan_tier as PlanTier);
    if (!VALID_TIERS.has(planTier)) {
      return jsonError(c, 400, 'bad_request', 'Invalid plan_tier');
    }
    const groupTimezone =
      typeof body.group_timezone === 'string' && body.group_timezone.trim().length > 0
        ? body.group_timezone.trim()
        : 'Asia/Shanghai';

    const existing = await c.env.DB.prepare(`SELECT group_id FROM groups WHERE group_id = ?`)
      .bind(body.group_id)
      .first<{ group_id: string }>();
    if (existing) {
      return jsonError(c, 409, 'conflict', `Group '${body.group_id}' already exists`);
    }

    const stmts = buildInitGroupStatements(
      c.env.DB,
      body.group_id,
      groupName,
      planTier,
      nowIso,
      groupTimezone,
    );

    await c.env.DB.batch(stmts);

    return c.json(
      {
        group: {
          group_id: body.group_id,
          group_name: groupName,
          plan_tier: planTier,
          member_count: 0,
          role: 'admin',
        } satisfies GroupSummary,
      },
      201,
    );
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

    if (typeof body.user_id !== 'string' || !USER_ID_RE.test(body.user_id)) {
      return jsonError(c, 400, 'bad_request', 'Invalid user_id');
    }
    if (
      typeof body.display_name !== 'string' ||
      body.display_name.trim().length < 1 ||
      body.display_name.length > 32
    ) {
      return jsonError(c, 400, 'bad_request', 'display_name must be 1..32 chars');
    }
    if (!VALID_ROLES.has(body.role as MemberRole)) {
      return jsonError(c, 400, 'bad_request', 'Invalid role');
    }
    if (!VALID_STATUSES.has(body.status as MemberStatus)) {
      return jsonError(c, 400, 'bad_request', 'Invalid status');
    }
    if (
      typeof body.share_weight !== 'number' ||
      !Number.isFinite(body.share_weight) ||
      body.share_weight < 0 ||
      body.share_weight > 1
    ) {
      return jsonError(c, 400, 'bad_request', 'share_weight must be in [0, 1]');
    }

    const userId = body.user_id;
    const role = body.role as MemberRole;
    const status = body.status as MemberStatus;
    const shareWeight = body.share_weight;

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

    const existing = await c.env.DB.prepare(
      `SELECT group_id, user_id, display_name, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<MemberDbRow>();

    let webTokenHash = existing?.web_token_hash ?? null;
    let webLoginUrl: string | null = null;
    if (body.rotate_web_token === true) {
      const rawWebToken = `agy_web_${randomTokenHex(24)}`;
      webTokenHash = await sha256Hex(rawWebToken);
      const origin = new URL(c.req.url).origin;
      webLoginUrl = `${origin}/#token=${rawWebToken}`;
    }

    let enrollCode: string | null = null;
    let enrollCodeExpiresAt: string | null = null;
    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO members (
           group_id, user_id, display_name, role, status, share_weight, web_token_hash, joined_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(group_id, user_id) DO UPDATE SET
           display_name = excluded.display_name,
           role = excluded.role,
           status = excluded.status,
           share_weight = excluded.share_weight,
           web_token_hash = excluded.web_token_hash`,
      ).bind(
        groupId,
        userId,
        body.display_name,
        role,
        status,
        shareWeight,
        webTokenHash,
        existing?.joined_at ?? nowIso,
        existing?.created_at ?? nowIso,
      ),
    ];

    if (body.issue_enroll_code === true && status !== 'removed') {
      enrollCode = `agy_enr_${randomTokenHex(20)}`;
      enrollCodeExpiresAt = toUtcIso(nowMs + ENROLL_TTL_SECONDS * 1000);
      const enrollHash = await sha256Hex(enrollCode);
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           VALUES (?, ?, ?, ?)`,
        ).bind(
          groupId,
          `enroll:${enrollHash}`,
          JSON.stringify({
            user_id: userId,
            expires_at: enrollCodeExpiresAt,
            created_at: nowIso,
          }),
          nowIso,
        ),
      );
    }

    if (status === 'removed') {
      stmts.push(
        c.env.DB.prepare(`DELETE FROM web_sessions WHERE group_id = ? AND user_id = ?`).bind(
          groupId,
          userId,
        ),
      );
    }

    await c.env.DB.batch(stmts);
    await bumpStateVersion(c.env.DB, groupId, nowIso, true);

    const saved = await c.env.DB.prepare(
      `SELECT group_id, user_id, display_name, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<MemberDbRow>();

    return c.json({
      member: toMemberRecord(saved!),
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
      `SELECT group_id, user_id, display_name, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<MemberDbRow>();
    if (!existing) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }

    const displayName =
      body.display_name !== undefined ? String(body.display_name) : existing.display_name;
    const role = (body.role !== undefined ? body.role : existing.role) as MemberRole;
    const status = (body.status !== undefined ? body.status : existing.status) as MemberStatus;
    const shareWeight =
      body.share_weight !== undefined ? Number(body.share_weight) : existing.share_weight;

    if (displayName.trim().length < 1 || displayName.length > 32) {
      return jsonError(c, 400, 'bad_request', 'display_name must be 1..32 chars');
    }
    if (!VALID_ROLES.has(role)) return jsonError(c, 400, 'bad_request', 'Invalid role');
    if (!VALID_STATUSES.has(status)) return jsonError(c, 400, 'bad_request', 'Invalid status');
    if (!Number.isFinite(shareWeight) || shareWeight < 0 || shareWeight > 1) {
      return jsonError(c, 400, 'bad_request', 'share_weight must be in [0, 1]');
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

    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE members
         SET display_name = ?, role = ?, status = ?, share_weight = ?
         WHERE group_id = ? AND user_id = ?`,
      ).bind(displayName, role, status, shareWeight, groupId, userId),
    ];
    if (status === 'removed') {
      stmts.push(
        c.env.DB.prepare(`DELETE FROM web_sessions WHERE group_id = ? AND user_id = ?`).bind(
          groupId,
          userId,
        ),
      );
    }
    await c.env.DB.batch(stmts);
    await bumpStateVersion(c.env.DB, groupId, nowIso, true);

    return c.json({
      member: {
        user_id: userId,
        display_name: displayName,
        role,
        status,
        share_weight: shareWeight,
        joined_at: existing.joined_at,
      } satisfies MemberRecord,
    });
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
      `SELECT user_id, status FROM members WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{ user_id: string; status: MemberStatus }>();
    if (!member) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }
    if (member.status === 'removed') {
      return jsonError(c, 400, 'bad_request', 'Cannot issue enroll code for a removed member');
    }

    const enrollCode = `agy_enr_${randomTokenHex(20)}`;
    const enrollCodeExpiresAt = toUtcIso(nowMs + ENROLL_TTL_SECONDS * 1000);
    const enrollHash = await sha256Hex(enrollCode);

    await c.env.DB.prepare(
      `INSERT INTO config_kv (group_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)`,
    )
      .bind(
        groupId,
        `enroll:${enrollHash}`,
        JSON.stringify({
          user_id: userId,
          expires_at: enrollCodeExpiresAt,
          created_at: nowIso,
        }),
        nowIso,
      )
      .run();

    return c.json({
      group_id: groupId,
      user_id: userId,
      enroll_code: enrollCode,
      enroll_code_expires_at: enrollCodeExpiresAt,
    });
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

    const res = await c.env.DB.prepare(
      `UPDATE devices SET status = 'revoked' WHERE group_id = ? AND device_id = ?`,
    )
      .bind(groupId, deviceId)
      .run();

    if ((res.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Device '${deviceId}' not found`);
    }

    await bumpStateVersion(c.env.DB, groupId, nowIso, true);
    return c.json({
      device_id: deviceId,
      status: 'revoked',
      revoked_at: nowIso,
    });
  }

  app.post('/v1/admin/devices/:device_id/revoke', handleRevokeDevice);
  app.delete('/v1/admin/devices/:device_id', handleRevokeDevice);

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

    const stmts: D1PreparedStatement[] = [];

    if (body.group_config !== undefined) {
      const check = validateGroupConfig(body.group_config);
      if (!check.ok) {
        return jsonError(c, 400, 'bad_request', check.message);
      }
      const cfg: GroupConfig = check.value;
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           VALUES (?, 'group_config', ?, ?)
           ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(groupId, JSON.stringify(cfg), nowIso),
        c.env.DB.prepare(`UPDATE groups SET name = ?, plan_tier = ? WHERE group_id = ?`).bind(
          cfg.group_name,
          cfg.plan_tier,
          groupId,
        ),
      );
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
           VALUES (?, 'model_rates', ?, ?)
           ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(groupId, JSON.stringify(rates), nowIso),
      );
    }

    await c.env.DB.batch(stmts);
    const stateVersion = await bumpStateVersion(c.env.DB, groupId, nowIso, true);

    return c.json({
      updated_at: nowIso,
      state_version: stateVersion,
    });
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

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    await c.env.DB.prepare(
      `INSERT INTO config_kv (group_id, key, value_json, updated_at)
       VALUES (?, 'model_rates', ?, ?)
       ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
      .bind(groupId, JSON.stringify(check.value), nowIso)
      .run();

    const stateVersion = await bumpStateVersion(c.env.DB, groupId, nowIso, true);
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
    const existing = await c.env.DB.prepare(
      `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
       FROM quota_windows
       WHERE group_id = ? AND pool_id = ? AND window_type = ?`,
    )
      .bind(groupId, poolId, windowType)
      .first<QuotaWindowRecord>();

    if (!existing) {
      return jsonError(c, 404, 'not_found', `Window ${poolId}/${windowType} not found`);
    }

    let nextCapUsd = existing.cap_usd;
    let nextCapSource = existing.cap_source;
    let nextAccountingStartedAt = existing.accounting_started_at;
    let nextSource = existing.source;

    const stmts: D1PreparedStatement[] = [];

    if (opts.capUsd !== undefined) {
      if (typeof opts.capUsd !== 'number' || !Number.isFinite(opts.capUsd) || opts.capUsd <= 0) {
        return jsonError(c, 400, 'bad_request', 'cap_usd must be > 0');
      }
      nextCapUsd = opts.capUsd;
      nextCapSource = 'admin_override';
      nextSource = 'admin_override';
    }

    if (opts.triggerAutoRecalibrate) {
      nextCapSource = 'preset';
      stmts.push(
        c.env.DB.prepare(`DELETE FROM config_kv WHERE group_id = ? AND key = ?`).bind(
          groupId,
          calibrationKvKey(poolId, windowType),
        ),
      );
    }

    if (opts.resetAccountingNow) {
      nextAccountingStartedAt = nowIso;
    }

    stmts.unshift(
      c.env.DB.prepare(
        `UPDATE quota_windows
         SET cap_usd = ?, cap_source = ?, accounting_started_at = ?, source = ?, updated_at = ?
         WHERE group_id = ? AND pool_id = ? AND window_type = ?`,
      ).bind(
        nextCapUsd,
        nextCapSource,
        nextAccountingStartedAt,
        nextSource,
        nowIso,
        groupId,
        poolId,
        windowType,
      ),
    );

    await c.env.DB.batch(stmts);
    const stateVersion = await bumpStateVersion(c.env.DB, groupId, nowIso, true);

    const updated = await c.env.DB.prepare(
      `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
       FROM quota_windows
       WHERE group_id = ? AND pool_id = ? AND window_type = ?`,
    )
      .bind(groupId, poolId, windowType)
      .first<QuotaWindowRecord>();

    return c.json({
      window: updated!,
      state_version: stateVersion,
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

    return applyWindowOverride(c, groupRes.groupId, pool, win, { resetAccountingNow: true }, nowIso);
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
}

/**
 * Daily Cron handler (`0 3 * * *`):
 * - Q10: 500-row indexed retention prune loop on usage_events (respecting per-group retention_days)
 * - Q11: Indexed expired web_sessions cleanup
 * - Expired enroll:* keys cleanup in config_kv
 */
export async function runScheduledCleanup(
  db: D1Database,
  nowMs: number = Date.now(),
): Promise<CronCleanupStats> {
  const nowIso = toUtcIso(nowMs);

  // Determine maximum retention_days across all active groups for global Q10 indexed sweep
  const groupConfigsRes = await db
    .prepare(
      `SELECT g.group_id, kv.value_json
       FROM groups g
       LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config'
       WHERE g.status = 'active'`,
    )
    .all<{ group_id: string; value_json: string | null }>();

  const perGroupRetention: Array<{ groupId: string; days: number }> = [];
  let maxRetentionDays = 30;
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

  let prunedEvents = 0;

  // Q10: Global indexed 500-row loop using idx_events_ts
  const globalCutoffIso = toUtcIso(nowMs - maxRetentionDays * 86400 * 1000);
  for (let iter = 0; iter < 100; iter++) {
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
    const changes = res.meta?.changes ?? 0;
    prunedEvents += changes;
    if (changes < 500) break;
  }

  // If any group configured a stricter retention_days < maxRetentionDays, prune its extra older rows too
  for (const g of perGroupRetention) {
    if (g.days >= maxRetentionDays) continue;
    const cutoffIso = toUtcIso(nowMs - g.days * 86400 * 1000);
    for (let iter = 0; iter < 40; iter++) {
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
      const changes = res.meta?.changes ?? 0;
      prunedEvents += changes;
      if (changes < 500) break;
    }
  }

  // Q11: Indexed cleanup of expired web_sessions
  const sessRes = await db
    .prepare(`DELETE FROM web_sessions WHERE expires_at <= ?`)
    .bind(nowIso)
    .run();
  const prunedSessions = sessRes.meta?.changes ?? 0;

  // Cleanup expired single-use enroll codes
  const enrollRes = await db
    .prepare(
      `DELETE FROM config_kv
       WHERE key LIKE 'enroll:%'
         AND json_extract(value_json, '$.expires_at') <= ?`,
    )
    .bind(nowIso)
    .run();
  const prunedEnrollCodes = enrollRes.meta?.changes ?? 0;

  return {
    pruned_events: prunedEvents,
    pruned_sessions: prunedSessions,
    pruned_enroll_codes: prunedEnrollCodes,
  };
}
