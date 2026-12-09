import { IngestBatchRequestSchema, UsageEventInputSchema } from '@agy-fairshare/shared';
import { MAX_INGEST_EVENTS } from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { authenticateDevice, extractBearerToken } from '../auth.js';
import {
  DEVICE_ACTIVE_GUARD_SQL,
  DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL,
  SQL_BACKFILL_DELETE_DEVICE,
} from '../db/queries.js';
import { BACKFILL_ID_RE, parseUtcMs, toUtcIso } from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  jsonError,
  MAX_FUTURE_WATERMARK_MS,
  rejectRevokedAdminSession,
  requireAdmin,
  resolveTargetGroupId,
  type RouteDeps,
} from '../middleware.js';
import { runInstantUserAlerts, runPoolLowAlerts, type AcceptedEventDelta } from '../notify.js';
import { priceUsageEvent } from '../pricing.js';
import { buildBumpStateVersionStatements, getGroupConfig, getModelRates } from '../state.js';
import type {
  BackfillRollbackResponse,
  ClientApp,
  Env,
  IngestBatchResponse,
  IngestRejectedItem,
  PoolId,
} from '../types.js';

export const MAX_INGEST_BYTES = 256 * 1024;
export { MAX_INGEST_EVENTS };
const INGEST_CHUNK_ROWS = 7; // 7 rows * 13 per-row cols + 8 shared params = 99 params <= D1 100-param limit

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

export function createIngestRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // POST /v1/ingest
  router.post('/v1/ingest', async (c) => {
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

    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(new TextDecoder().decode(rawBuf));
    } catch {
      return jsonError(c, 400, 'bad_request', 'Malformed JSON payload');
    }

    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      return jsonError(c, 400, 'bad_request', 'Batch envelope must be a JSON object');
    }
    const rawEvents = (rawParsed as Record<string, unknown>).events;
    if (Array.isArray(rawEvents) && rawEvents.length > MAX_INGEST_EVENTS) {
      return jsonError(
        c,
        413,
        'payload_too_large',
        `Batch exceeds max ${MAX_INGEST_EVENTS} events`,
      );
    }

    const envParsed = IngestBatchRequestSchema.safeParse(rawParsed);
    if (!envParsed.success) {
      const first = envParsed.error.issues[0];
      const path = first?.path?.length ? `${first.path.join('.')}: ` : '';
      return jsonError(
        c,
        400,
        'bad_request',
        first ? `${path}${first.message}` : 'Invalid ingest batch envelope',
      );
    }
    const body = envParsed.data;
    const backfillId = body.backfill_id ?? null;

    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    if (parseUtcMs(body.logs_flushed_until) > nowMs + MAX_FUTURE_WATERMARK_MS) {
      return jsonError(c, 400, 'bad_request', 'logs_flushed_until exceeds server_now + 5m');
    }
    const clockSkewMs = Math.round(parseUtcMs(body.client_sent_at) - nowMs);

    const [groupConfig, modelRates] = await Promise.all([
      getGroupConfig(c.env.DB, auth.groupId),
      getModelRates(c.env.DB, auth.groupId),
    ]);

    const maxFutureMs = nowMs + 120_000;
    const minRetainedMs = nowMs - groupConfig.retention_days * 86400 * 1000;

    const rejected: IngestRejectedItem[] = [];
    let ignoredCount = 0;
    const validRows: PreparedRow[] = [];
    const touchedPools = new Set<PoolId>();

    for (let idx = 0; idx < body.events.length; idx++) {
      const rawItem = body.events[idx];
      const itemParsed = UsageEventInputSchema.safeParse(rawItem);
      if (!itemParsed.success) {
        const eventId =
          rawItem &&
          typeof rawItem === 'object' &&
          !Array.isArray(rawItem) &&
          typeof (rawItem as Record<string, unknown>).event_id === 'string'
            ? ((rawItem as Record<string, unknown>).event_id as string)
            : null;
        const first = itemParsed.error.issues[0];
        const path = first?.path?.length ? `${first.path.join('.')}: ` : '';
        rejected.push({
          index: idx,
          event_id: eventId,
          error_code: 'invalid_schema',
          message: first ? `${path}${first.message}` : 'Invalid usage event schema',
        });
        continue;
      }

      const ev = itemParsed.data;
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

    const deviceGuardBinds = [auth.groupId, auth.deviceId, auth.tokenHash!];

    // Statement 0 atomically verifies active device/member/group AND updates heartbeat
    const batchStmts: D1PreparedStatement[] = [
      body.is_backfill
        ? c.env.DB.prepare(
            `UPDATE devices
             SET last_seen_at = ?,
                 agent_version = ?,
                 clock_skew_ms = ?
             WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
          ).bind(
            nowIso,
            body.agent_version,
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
             WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
          ).bind(
            nowIso,
            body.logs_flushed_until,
            body.logs_flushed_until,
            body.agent_version,
            clockSkewMs,
            auth.groupId,
            auth.deviceId,
            auth.tokenHash!,
          ),
    ];

    const insertStmtCount = Math.ceil(validRows.length / INGEST_CHUNK_ROWS);

    for (let i = 0; i < validRows.length; i += INGEST_CHUNK_ROWS) {
      const chunk = validRows.slice(i, i + INGEST_CHUNK_ROWS);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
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
           WHERE 1 = 1${DEVICE_ACTIVE_GUARD_SQL}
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

    if (validRows.length > 0) {
      batchStmts.push(
        ...buildBumpStateVersionStatements(
          c.env.DB,
          auth.groupId,
          nowIso,
          false,
          DEVICE_ACTIVE_GUARD_SQL,
          deviceGuardBinds,
        ),
      );
    }

    const batchResults = await c.env.DB.batch(batchStmts);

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
    const alertPools =
      acceptedPools.size > 0 ? Array.from(acceptedPools) : Array.from(touchedPools);

    // Bust group caches immediately after manual backfill batches so Web Dashboard updates right away
    if (body.is_backfill && acceptedCount > 0) {
      await c.env.DB.batch(
        buildBumpStateVersionStatements(
          c.env.DB,
          auth.groupId,
          nowIso,
          true,
          DEVICE_ACTIVE_GUARD_SQL,
          deviceGuardBinds,
        ),
      );
    }

    // Instant per-user strict alert evaluation via Q3 + group pool-low alerts (live batches)
    if (acceptedCount > 0 && alertPools.length > 0) {
      const alertTasks: Array<Promise<unknown>> = [
        runInstantUserAlerts(
          c.env.DB,
          c.env,
          auth.groupId,
          auth.userId,
          alertPools,
          groupConfig,
          nowMs,
          body.is_backfill,
          deps.fetchImpl,
          acceptedEvents,
        ).catch((err) => {
          console.error('runInstantUserAlerts error:', err);
        }),
      ];
      if (!body.is_backfill) {
        alertTasks.push(
          runPoolLowAlerts(
            c.env.DB,
            c.env,
            auth.groupId,
            alertPools,
            groupConfig,
            nowMs,
            deps.fetchImpl,
          ).catch((err) => {
            console.error('runPoolLowAlerts error:', err);
          }),
        );
      }
      const alertTask = Promise.all(alertTasks);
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

  // DELETE /v1/backfill/:backfill_id (Device-scoped backfill rollback; clears ONLY affected pools' alert baselines)
  router.delete('/v1/backfill/:backfill_id', async (c) => {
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

    const nowIso = toUtcIso(deps.getNow());
    const deviceGuardBinds = [auth.groupId, auth.deviceId, auth.tokenHash!];

    const batchRes = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE devices
         SET last_seen_at = ?
         WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
      ).bind(nowIso, auth.groupId, auth.deviceId, auth.tokenHash!),
      c.env.DB.prepare(SQL_BACKFILL_DELETE_DEVICE).bind(
        auth.groupId,
        backfillId,
        auth.userId,
        auth.deviceId,
        ...deviceGuardBinds,
      ),
    ]);

    if ((batchRes[0]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 401, 'unauthorized', 'Device revoked, member removed, or group archived');
    }

    const deletedRows = (batchRes[1]?.results ?? []) as Array<{ pool_id: PoolId }>;
    const deletedCount =
      deletedRows.length > 0 ? deletedRows.length : (batchRes[1]?.meta?.changes ?? 0);
    if (deletedCount > 0) {
      const affectedPools = new Set<PoolId>(deletedRows.map((r) => r.pool_id));
      const cleanupStmts: D1PreparedStatement[] = [];
      for (const poolId of affectedPools) {
        cleanupStmts.push(
          c.env.DB.prepare(
            `DELETE FROM config_kv
             WHERE group_id = ? AND key >= ? AND key < ?${DEVICE_ACTIVE_GUARD_SQL}`,
          ).bind(
            auth.groupId,
            `alert:${auth.userId}:${poolId}:`,
            `alert:${auth.userId}:${poolId};`,
            ...deviceGuardBinds,
          ),
        );
      }
      cleanupStmts.push(
        ...buildBumpStateVersionStatements(
          c.env.DB,
          auth.groupId,
          nowIso,
          true,
          DEVICE_ACTIVE_GUARD_SQL,
          deviceGuardBinds,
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

  // DELETE /v1/admin/backfills/:backfill_id (Admin-scoped group backfill rollback; clears ONLY affected (user, pool) alerts)
  router.delete('/v1/admin/backfills/:backfill_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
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

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    const delIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `DELETE FROM usage_events
         WHERE group_id = ? AND backfill_id = ?${sessionGuard.sql}
         RETURNING user_id, pool_id`,
      ).bind(groupId, backfillId, ...sessionGuard.binds),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    const deletedRows = (batchRes[delIdx]?.results ?? []) as Array<{
      user_id: string;
      pool_id: PoolId;
    }>;
    const deletedCount =
      deletedRows.length > 0 ? deletedRows.length : (batchRes[delIdx]?.meta?.changes ?? 0);
    if (deletedCount > 0) {
      const affectedPairs = new Set<string>();
      for (const r of deletedRows) {
        if (r.user_id && r.pool_id) {
          affectedPairs.add(`${r.user_id}:${r.pool_id}`);
        }
      }
      const cleanupStmts: D1PreparedStatement[] = [];
      for (const pair of affectedPairs) {
        cleanupStmts.push(
          c.env.DB.prepare(
            `DELETE FROM config_kv WHERE group_id = ? AND key >= ? AND key < ?${sessionGuard.sql}`,
          ).bind(groupId, `alert:${pair}:`, `alert:${pair};`, ...sessionGuard.binds),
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

  return router;
}
