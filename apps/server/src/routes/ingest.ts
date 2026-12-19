import {
  IngestBatchRequestSchema,
  MAX_INGEST_EVENTS,
  UsageEventInputSchema,
} from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { authenticateDevice, extractBearerToken, randomTokenHex, sha256Hex } from '../auth.js';
import {
  buildRollbackCleanupRollupsSql,
  buildRollbackDeleteSegmentsSql,
  DEVICE_ACTIVE_GUARD_SQL,
  DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL,
  GROUP_WRITE_TOKEN_GUARD_SQL,
  SQL_BACKFILL_SELECT_ADMIN,
  SQL_BACKFILL_SELECT_DEVICE,
  SQL_GROUP_USAGE_VERSION,
  sqlPlaceholders,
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
import {
  aggregateRollupsFromSegments,
  floorUtcHour,
  NANO_PER_USD,
  parseSegmentEvents,
  type RollupAggEntry,
  SEGMENT_PRE_READ_HOUR_CHUNK,
  type UsageSegmentEvent,
} from '../storage/usageStore.js';
import type {
  AuthContext,
  BackfillRollbackResponse,
  ClientApp,
  DeviceOS,
  Env,
  IngestBatchResponse,
  IngestRejectedItem,
  ModelRates,
  PoolId,
  UpstreamPriceCatalog,
  UsageEventInput,
} from '../types.js';
import {
  getUpstreamPriceCatalog,
  shouldTriggerOnDemandSync,
  syncUpstreamModelPrices,
} from '../upstreamPrices.js';

export const MAX_INGEST_BYTES = 256 * 1024;
export { MAX_INGEST_EVENTS };

const INGEST_SEGMENTS_PER_STMT = 5; // 6*5 + 10 = 40 params <= 95
const INGEST_ROLLUPS_PER_STMT = 6; // 13*6 + 8 = 86 params <= 95
const INGEST_MAX_STMTS_PER_TX = 36;
const INGEST_MAX_CAS_ROUNDS = 5;

const BACKFILL_MAX_SEGMENTS_PER_CHUNK = 40;
const ROLLBACK_SEG_DELETE_PER_STMT = 15; // 15*2 + 4 = 34 params <= 95
const ROLLBACK_ROLLUPS_PER_STMT = 5; // 13*5 + 5 = 70 params <= 90
const ROLLBACK_MAX_STMTS_PER_TX = 36;
const BACKFILL_MAX_CAS_ROUNDS = 5;

const MAX_D1_BATCH_STMTS = 45;
const MAX_D1_BOUND_PARAMS = 95;

function prepareChecked(db: D1Database, sql: string, binds: unknown[]): D1PreparedStatement {
  if (binds.length > MAX_D1_BOUND_PARAMS) {
    throw new Error(`D1 bound parameter budget exceeded: ${binds.length} > ${MAX_D1_BOUND_PARAMS}`);
  }
  return db.prepare(sql).bind(...binds);
}

function assertBatchBudget(stmts: D1PreparedStatement[], maxStmts = MAX_D1_BATCH_STMTS): void {
  if (stmts.length > maxStmts) {
    throw new Error(`D1 batch statement budget exceeded: ${stmts.length} > ${maxStmts}`);
  }
}

interface PreparedEvent {
  event_id: string;
  os: DeviceOS;
  client_app: ClientApp;
  model: string;
  pool_id: PoolId;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  api_nano_usd: number;
  quota_multiplier: number;
  quota_nano_usd: number;
  is_unpriced: 0 | 1;
  event_ts: string;
  bucket_hour: string;
}

interface SegmentWritePlan {
  bucket_hour: string;
  batch_id: string;
  os: DeviceOS;
  min_ts: string;
  max_ts: string;
  event_count: number;
  events_json: string;
  rollups: RollupAggEntry[];
  pools: PoolId[];
  deltas: AcceptedEventDelta[];
}

function buildGroupCasStmt(
  db: D1Database,
  groupId: string,
  expectedUsageVersion: number,
  txToken: string,
  authGuardSql: string,
  authGuardBinds: unknown[],
): D1PreparedStatement {
  return prepareChecked(
    db,
    `UPDATE groups
     SET usage_version = usage_version + 1,
         usage_write_token = ?
     WHERE group_id = ? AND usage_version = ?${authGuardSql}`,
    [txToken, groupId, expectedUsageVersion, ...authGuardBinds],
  );
}

function buildDeviceHeartbeatStmt(
  db: D1Database,
  groupId: string,
  deviceId: string,
  tokenHash: string,
  nowIso: string,
  advanceWatermark: boolean,
  logsFlushedUntil: string,
  agentVersion: string,
  clockSkewMs: number,
  guardSql = DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL,
  guardBinds: unknown[] = [],
): D1PreparedStatement {
  if (!advanceWatermark) {
    return prepareChecked(
      db,
      `UPDATE devices
       SET last_seen_at = ?,
           agent_version = ?,
           clock_skew_ms = ?
       WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${guardSql}`,
      [nowIso, agentVersion, clockSkewMs, groupId, deviceId, tokenHash, ...guardBinds],
    );
  }
  return prepareChecked(
    db,
    `UPDATE devices
     SET last_seen_at = ?,
         logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END,
         agent_version = ?,
         clock_skew_ms = ?
     WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${guardSql}`,
    [
      nowIso,
      logsFlushedUntil,
      logsFlushedUntil,
      agentVersion,
      clockSkewMs,
      groupId,
      deviceId,
      tokenHash,
      ...guardBinds,
    ],
  );
}

function buildSegmentInsertStmt(
  db: D1Database,
  groupId: string,
  userId: string,
  deviceId: string,
  os: DeviceOS,
  ingestedNonce: string,
  nowIso: string,
  backfillId: string | null,
  groupTokenGuardBinds: [string, number, string],
  chunk: SegmentWritePlan[],
): D1PreparedStatement {
  const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
  const bindings: unknown[] = [];
  for (const s of chunk) {
    bindings.push(s.bucket_hour, s.batch_id, s.min_ts, s.max_ts, s.event_count, s.events_json);
  }
  return prepareChecked(
    db,
    `WITH vals(bucket_hour, batch_id, min_ts, max_ts, event_count, events_json)
     AS (VALUES ${placeholders})
     INSERT INTO usage_segments (
       group_id, bucket_hour, batch_id, user_id, device_id, os,
       min_ts, max_ts, event_count, events_json, ingested_nonce, ingested_at, backfill_id
     )
     SELECT ?, vals.bucket_hour, vals.batch_id, ?, ?, ?,
            vals.min_ts, vals.max_ts, vals.event_count, vals.events_json, ?, ?, ?
     FROM vals
     WHERE 1 = 1${GROUP_WRITE_TOKEN_GUARD_SQL}
     ON CONFLICT(group_id, bucket_hour, batch_id) DO NOTHING
     RETURNING bucket_hour, batch_id`,
    [
      ...bindings,
      groupId,
      userId,
      deviceId,
      os,
      ingestedNonce,
      nowIso,
      backfillId,
      ...groupTokenGuardBinds,
    ],
  );
}

function buildRollupUpsertStmt(
  db: D1Database,
  groupId: string,
  userId: string,
  ingestedNonce: string,
  nowIso: string,
  groupTokenGuardBinds: [string, number, string],
  chunk: Array<{ batch_id: string; rollup: RollupAggEntry }>,
): D1PreparedStatement {
  const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
  const bindings: unknown[] = [];
  for (const item of chunk) {
    const r = item.rollup;
    bindings.push(
      r.pool_id,
      r.bucket_hour,
      item.batch_id,
      r.client_app,
      r.model,
      r.input_tokens,
      r.cache_read_tokens,
      r.cache_creation_tokens,
      r.output_tokens,
      r.api_nano_usd,
      r.quota_nano_usd,
      r.step_count,
      r.unpriced_count,
    );
  }
  return prepareChecked(
    db,
    `WITH vals(pool_id, bucket_hour, batch_id, client_app, model, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_nano_usd, quota_nano_usd, step_count, unpriced_count)
     AS (VALUES ${placeholders})
     INSERT INTO usage_rollups (
       group_id, pool_id, bucket_hour, user_id, client_app, model,
       input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
       api_nano_usd, quota_nano_usd, step_count, unpriced_count, updated_at
     )
     SELECT ?, vals.pool_id, vals.bucket_hour, ?, vals.client_app, vals.model,
            vals.input_tokens, vals.cache_read_tokens, vals.cache_creation_tokens, vals.output_tokens,
            vals.api_nano_usd, vals.quota_nano_usd, vals.step_count, vals.unpriced_count, ?
     FROM vals
     JOIN usage_segments s
       ON s.group_id = ? AND s.bucket_hour = vals.bucket_hour AND s.batch_id = vals.batch_id AND s.ingested_nonce = ?
     WHERE 1 = 1${GROUP_WRITE_TOKEN_GUARD_SQL}
     ON CONFLICT(group_id, pool_id, bucket_hour, user_id, client_app, model) DO UPDATE SET
       input_tokens = usage_rollups.input_tokens + excluded.input_tokens,
       cache_read_tokens = usage_rollups.cache_read_tokens + excluded.cache_read_tokens,
       cache_creation_tokens = usage_rollups.cache_creation_tokens + excluded.cache_creation_tokens,
       output_tokens = usage_rollups.output_tokens + excluded.output_tokens,
       api_nano_usd = usage_rollups.api_nano_usd + excluded.api_nano_usd,
       quota_nano_usd = usage_rollups.quota_nano_usd + excluded.quota_nano_usd,
       step_count = usage_rollups.step_count + excluded.step_count,
       unpriced_count = usage_rollups.unpriced_count + excluded.unpriced_count,
       updated_at = excluded.updated_at`,
    [...bindings, groupId, userId, nowIso, groupId, ingestedNonce, ...groupTokenGuardBinds],
  );
}

interface BackfillSegmentRow {
  bucket_hour: string;
  batch_id: string;
  user_id: string;
  device_id: string;
  event_count: number;
  events_json: string;
}

type RollbackExecutionResult =
  | { ok: false; status: 401 | 503; message: string; adminSessionRevoked?: boolean }
  | {
      ok: true;
      deletedCount: number;
      hasMore: boolean;
      affectedPools: Set<PoolId>;
      affectedPairs: Set<string>;
    };

function buildRollbackDeltaUpsertStmt(
  db: D1Database,
  groupId: string,
  nowIso: string,
  groupTokenGuardBinds: [string, number, string],
  chunk: RollupAggEntry[],
): D1PreparedStatement {
  const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
  const rBinds: unknown[] = [];
  for (const r of chunk) {
    rBinds.push(
      r.pool_id,
      r.bucket_hour,
      r.user_id,
      r.client_app,
      r.model,
      r.input_tokens,
      r.cache_read_tokens,
      r.cache_creation_tokens,
      r.output_tokens,
      r.api_nano_usd,
      r.quota_nano_usd,
      r.step_count,
      r.unpriced_count,
    );
  }
  return prepareChecked(
    db,
    `WITH vals(pool_id, bucket_hour, user_id, client_app, model, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_nano_usd, quota_nano_usd, step_count, unpriced_count)
     AS (VALUES ${placeholders})
     INSERT INTO usage_rollups (
       group_id, pool_id, bucket_hour, user_id, client_app, model,
       input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
       api_nano_usd, quota_nano_usd, step_count, unpriced_count, updated_at
     )
     SELECT ?, vals.pool_id, vals.bucket_hour, vals.user_id, vals.client_app, vals.model,
            vals.input_tokens, vals.cache_read_tokens, vals.cache_creation_tokens, vals.output_tokens,
            vals.api_nano_usd, vals.quota_nano_usd, vals.step_count, vals.unpriced_count, ?
     FROM vals
     WHERE 1 = 1${GROUP_WRITE_TOKEN_GUARD_SQL}
     ON CONFLICT(group_id, pool_id, bucket_hour, user_id, client_app, model) DO UPDATE SET
       input_tokens = usage_rollups.input_tokens + excluded.input_tokens,
       cache_read_tokens = usage_rollups.cache_read_tokens + excluded.cache_read_tokens,
       cache_creation_tokens = usage_rollups.cache_creation_tokens + excluded.cache_creation_tokens,
       output_tokens = usage_rollups.output_tokens + excluded.output_tokens,
       api_nano_usd = usage_rollups.api_nano_usd + excluded.api_nano_usd,
       quota_nano_usd = usage_rollups.quota_nano_usd + excluded.quota_nano_usd,
       step_count = usage_rollups.step_count + excluded.step_count,
       unpriced_count = usage_rollups.unpriced_count + excluded.unpriced_count,
       updated_at = excluded.updated_at`,
    [...rBinds, groupId, nowIso, ...groupTokenGuardBinds],
  );
}

async function executeBackfillRollbackChunk(opts: {
  db: D1Database;
  groupId: string;
  backfillId: string;
  nowIso: string;
  deviceScope?: { userId: string; deviceId: string; tokenHash: string };
  adminAuth?: AuthContext;
}): Promise<RollbackExecutionResult> {
  const { db, groupId, backfillId, nowIso, deviceScope, adminAuth } = opts;
  const affectedPools = new Set<PoolId>();
  const affectedPairs = new Set<string>();

  for (let attempt = 0; attempt < BACKFILL_MAX_CAS_ROUNDS; attempt++) {
    const [verRes, matchingRes] = await db.batch([
      prepareChecked(db, SQL_GROUP_USAGE_VERSION, [groupId]),
      deviceScope
        ? prepareChecked(db, SQL_BACKFILL_SELECT_DEVICE, [
            groupId,
            backfillId,
            deviceScope.userId,
            deviceScope.deviceId,
          ])
        : prepareChecked(db, SQL_BACKFILL_SELECT_ADMIN, [groupId, backfillId]),
    ]);

    const verRow = verRes?.results?.[0] as { usage_version?: number } | undefined;
    const allMatching = (matchingRes?.results ?? []) as BackfillSegmentRow[];

    if (!verRow) {
      if (deviceScope) {
        return {
          ok: false,
          status: 401,
          message: 'Device revoked, member removed, or group archived',
        };
      }
      return {
        ok: true,
        deletedCount: 0,
        hasMore: false,
        affectedPools,
        affectedPairs,
      };
    }

    const expectedUsageVersion = Number(verRow.usage_version ?? 0);

    if (allMatching.length === 0) {
      if (deviceScope) {
        const hb = await prepareChecked(
          db,
          `UPDATE devices
           SET last_seen_at = ?
           WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
          [nowIso, groupId, deviceScope.deviceId, deviceScope.tokenHash],
        ).run();
        if ((hb.meta?.changes ?? 0) === 0) {
          return {
            ok: false,
            status: 401,
            message: 'Device revoked, member removed, or group archived',
          };
        }
      } else if (adminAuth) {
        const sessionVerify = buildAdminSessionVerifyStmt(db, adminAuth, nowIso);
        if (sessionVerify) {
          const verVerify = await sessionVerify.run();
          if ((verVerify.meta?.changes ?? 0) === 0) {
            return {
              ok: false,
              status: 401,
              message: 'Session revoked',
              adminSessionRevoked: true,
            };
          }
        }
      }
      return {
        ok: true,
        deletedCount: 0,
        hasMore: false,
        affectedPools,
        affectedPairs,
      };
    }

    let hasMore = allMatching.length > BACKFILL_MAX_SEGMENTS_PER_CHUNK;
    const candidateSegments = allMatching.slice(0, BACKFILL_MAX_SEGMENTS_PER_CHUNK);

    const selectedSegments: BackfillSegmentRow[] = [];
    const deltaMap = new Map<string, RollupAggEntry>();
    const touchedHourSet = new Set<string>();
    const baseStmts =
      1 /* group CAS */ +
      (deviceScope ? 1 : 0) /* device last_seen_at */ +
      1 /* rollup zero-row cleanup */ +
      2; /* state_version + cache invalidation */

    for (const seg of candidateSegments) {
      const segEvents = parseSegmentEvents(seg.events_json);
      const segMap = new Map<string, RollupAggEntry>();
      const segRollupKeys: Array<{ key: string; delta: RollupAggEntry }> = [];
      for (const ev of segEvents) {
        const key = `${ev.p}\0${seg.bucket_hour}\0${seg.user_id}\0${ev.app}\0${ev.m}`;
        let entry = segMap.get(key);
        if (!entry) {
          entry = {
            pool_id: ev.p,
            bucket_hour: seg.bucket_hour,
            user_id: seg.user_id,
            client_app: ev.app,
            model: ev.m,
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 0,
            api_nano_usd: 0,
            quota_nano_usd: 0,
            step_count: 0,
            unpriced_count: 0,
          };
          segMap.set(key, entry);
          segRollupKeys.push({ key, delta: entry });
        }
        entry.input_tokens -= ev.in;
        entry.cache_read_tokens -= ev.cr;
        entry.cache_creation_tokens -= ev.cc;
        entry.output_tokens -= ev.out;
        entry.api_nano_usd -= ev.an;
        entry.quota_nano_usd -= ev.qn;
        entry.step_count -= 1;
        if (ev.u === 1) entry.unpriced_count -= 1;
      }

      let newDistinctKeys = deltaMap.size;
      for (const item of segRollupKeys) {
        if (!deltaMap.has(item.key)) newDistinctKeys += 1;
      }

      const nextSegCount = selectedSegments.length + 1;
      const estimatedStmts =
        baseStmts +
        Math.ceil(nextSegCount / ROLLBACK_SEG_DELETE_PER_STMT) +
        Math.ceil(newDistinctKeys / ROLLBACK_ROLLUPS_PER_STMT);

      if (selectedSegments.length > 0 && estimatedStmts > ROLLBACK_MAX_STMTS_PER_TX) {
        hasMore = true;
        break;
      }

      selectedSegments.push(seg);
      touchedHourSet.add(seg.bucket_hour);
      for (const item of segRollupKeys) {
        const existing = deltaMap.get(item.key);
        if (!existing) {
          deltaMap.set(item.key, item.delta);
        } else {
          existing.input_tokens += item.delta.input_tokens;
          existing.cache_read_tokens += item.delta.cache_read_tokens;
          existing.cache_creation_tokens += item.delta.cache_creation_tokens;
          existing.output_tokens += item.delta.output_tokens;
          existing.api_nano_usd += item.delta.api_nano_usd;
          existing.quota_nano_usd += item.delta.quota_nano_usd;
          existing.step_count += item.delta.step_count;
          existing.unpriced_count += item.delta.unpriced_count;
        }
      }
    }
    if (selectedSegments.length < candidateSegments.length) {
      hasMore = true;
    }

    const touchedHours = Array.from(touchedHourSet).sort();
    const rollupDeltas = Array.from(deltaMap.values());
    const rollupsPerStmt = rollupDeltas.length > 150 ? 6 : ROLLBACK_ROLLUPS_PER_STMT;

    const txToken = randomTokenHex(16);
    const nextUsageVersion = expectedUsageVersion + 1;
    const groupTokenGuardBinds: [string, number, string] = [groupId, nextUsageVersion, txToken];

    const sessionGuard = adminAuth
      ? buildAdminSessionGuardClause(adminAuth, nowIso)
      : { sql: '', binds: [] };
    const authGuardSql = deviceScope ? DEVICE_ACTIVE_GUARD_SQL : sessionGuard.sql;
    const authGuardBinds = deviceScope
      ? [groupId, deviceScope.deviceId, deviceScope.tokenHash]
      : sessionGuard.binds;

    const stmts: D1PreparedStatement[] = [
      buildGroupCasStmt(db, groupId, expectedUsageVersion, txToken, authGuardSql, authGuardBinds),
    ];

    if (deviceScope) {
      stmts.push(
        prepareChecked(
          db,
          `UPDATE devices
           SET last_seen_at = ?
           WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${GROUP_WRITE_TOKEN_GUARD_SQL}`,
          [nowIso, groupId, deviceScope.deviceId, deviceScope.tokenHash, ...groupTokenGuardBinds],
        ),
      );
    }

    const delSegIndices: number[] = [];
    for (let i = 0; i < selectedSegments.length; i += ROLLBACK_SEG_DELETE_PER_STMT) {
      const segChunk = selectedSegments.slice(i, i + ROLLBACK_SEG_DELETE_PER_STMT);
      const segPairsBinds: unknown[] = [];
      for (const s of segChunk) {
        segPairsBinds.push(s.bucket_hour, s.batch_id);
      }
      delSegIndices.push(stmts.length);
      stmts.push(
        prepareChecked(
          db,
          buildRollbackDeleteSegmentsSql(segChunk.length, GROUP_WRITE_TOKEN_GUARD_SQL),
          [groupId, ...segPairsBinds, ...groupTokenGuardBinds],
        ),
      );
    }

    for (let i = 0; i < rollupDeltas.length; i += rollupsPerStmt) {
      const chunk = rollupDeltas.slice(i, i + rollupsPerStmt);
      stmts.push(buildRollbackDeltaUpsertStmt(db, groupId, nowIso, groupTokenGuardBinds, chunk));
    }

    if (touchedHours.length > 0) {
      stmts.push(
        prepareChecked(
          db,
          buildRollbackCleanupRollupsSql(touchedHours.length, GROUP_WRITE_TOKEN_GUARD_SQL),
          [groupId, ...touchedHours, ...groupTokenGuardBinds],
        ),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        db,
        groupId,
        nowIso,
        true,
        GROUP_WRITE_TOKEN_GUARD_SQL,
        groupTokenGuardBinds,
      ),
    );

    assertBatchBudget(stmts, MAX_D1_BATCH_STMTS);
    const batchRes = await db.batch(stmts);

    if ((batchRes[0]?.meta?.changes ?? 0) === 0) {
      if (deviceScope) {
        const activeRow = await prepareChecked(
          db,
          `SELECT 1 AS ok
           FROM devices
           WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
          [groupId, deviceScope.deviceId, deviceScope.tokenHash],
        ).first<{ ok: number }>();
        if (!activeRow) {
          return {
            ok: false,
            status: 401,
            message: 'Device revoked, member removed, or group archived',
          };
        }
      } else if (adminAuth) {
        const sessionVerify = buildAdminSessionVerifyStmt(db, adminAuth, nowIso);
        if (sessionVerify) {
          const verVerify = await sessionVerify.run();
          if ((verVerify.meta?.changes ?? 0) === 0) {
            return {
              ok: false,
              status: 401,
              message: 'Session revoked',
              adminSessionRevoked: true,
            };
          }
        }
      }
      // Concurrent CAS conflict on groups.usage_version; retry from fresh snapshot
      continue;
    }

    let deletedCount = 0;
    for (const delIdx of delSegIndices) {
      const deletedRows = (batchRes[delIdx]?.results ?? []) as Array<{
        user_id: string;
        event_count: number;
        events_json: string;
      }>;
      for (const r of deletedRows) {
        deletedCount += Number(r.event_count ?? 0);
        for (const ev of parseSegmentEvents(r.events_json)) {
          affectedPools.add(ev.p);
          affectedPairs.add(`${r.user_id}:${ev.p}`);
        }
      }
    }

    return {
      ok: true,
      deletedCount,
      hasMore,
      affectedPools,
      affectedPairs,
    };
  }

  return {
    ok: false,
    status: 503,
    message: 'Concurrent write conflict; retry rollback',
  };
}

interface ValidatedIngestEvent {
  index: number;
  event: UsageEventInput;
}

function priceValidatedEvents(
  validEvents: ValidatedIngestEvent[],
  modelRates: ModelRates,
  upstreamCatalog: UpstreamPriceCatalog | null,
): {
  eventsByHour: Map<string, PreparedEvent[]>;
  ignoredCount: number;
  totalValidCount: number;
  hasUnpriced: boolean;
  pricingRejected: IngestRejectedItem[];
} {
  let ignoredCount = 0;
  let totalValidCount = 0;
  let hasUnpriced = false;
  const pricingRejected: IngestRejectedItem[] = [];
  const seenInBatch = new Set<string>();
  const eventsByHour = new Map<string, PreparedEvent[]>();

  for (const { index, event: ev } of validEvents) {
    const priced = priceUsageEvent(
      ev.model,
      {
        input_tokens: ev.input_tokens,
        cache_read_tokens: ev.cache_read_tokens,
        cache_creation_tokens: ev.cache_creation_tokens,
        output_tokens: ev.output_tokens,
      },
      modelRates,
      {
        upstreamCatalog,
        eventDateUtc: ev.event_ts.slice(0, 10),
        allowBuiltinDefaults: true,
      },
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
      pricingRejected.push({
        index,
        event_id: ev.event_id,
        error_code: 'invalid_schema',
        message: 'Computed USD cost is not a finite non-negative number',
      });
      continue;
    }

    if (priced.is_unpriced === 1) {
      hasUnpriced = true;
    }

    totalValidCount += 1;
    if (seenInBatch.has(ev.event_id)) {
      continue;
    }
    seenInBatch.add(ev.event_id);

    const bucketHour = floorUtcHour(ev.event_ts);
    const list = eventsByHour.get(bucketHour) ?? [];
    list.push({
      event_id: ev.event_id,
      os: ev.os,
      client_app: ev.client_app,
      model: priced.canonical_model,
      pool_id: priced.pool_id,
      input_tokens: ev.input_tokens,
      cache_read_tokens: ev.cache_read_tokens,
      cache_creation_tokens: ev.cache_creation_tokens,
      output_tokens: ev.output_tokens,
      api_nano_usd: Math.round(priced.api_usd * NANO_PER_USD),
      quota_multiplier: priced.quota_multiplier,
      quota_nano_usd: Math.round(priced.quota_usd * NANO_PER_USD),
      is_unpriced: priced.is_unpriced,
      event_ts: ev.event_ts,
      bucket_hour: bucketHour,
    });
    eventsByHour.set(bucketHour, list);
  }

  return { eventsByHour, ignoredCount, totalValidCount, hasUnpriced, pricingRejected };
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
    const lastSeenMs = auth.lastSeenAt ? parseUtcMs(auth.lastSeenAt) : 0;
    const canSkipDeviceUpdate =
      (body.is_backfill || body.logs_flushed_until <= (auth.logsFlushedUntil ?? '')) &&
      Number.isFinite(lastSeenMs) &&
      nowMs - lastSeenMs < 60_000;

    // Fast-path for lightweight live idle watermark heartbeats (events: [], is_backfill: false)
    if (body.events.length === 0) {
      if (!canSkipDeviceUpdate) {
        const hbRes = await buildDeviceHeartbeatStmt(
          c.env.DB,
          auth.groupId,
          auth.deviceId,
          auth.tokenHash!,
          nowIso,
          true,
          body.logs_flushed_until,
          body.agent_version,
          clockSkewMs,
        ).run();
        if ((hbRes.meta?.changes ?? 0) === 0) {
          return jsonError(
            c,
            401,
            'unauthorized',
            'Device revoked, member removed, or group archived',
          );
        }
      }
      const resp: IngestBatchResponse = {
        accepted_count: 0,
        duplicate_count: 0,
        ignored_count: 0,
        rejected: [],
        server_time_utc: nowIso,
        clock_skew_ms: clockSkewMs,
      };
      return c.json(resp);
    }

    const [groupConfig, modelRates, initialUpstreamCatalog] = await Promise.all([
      getGroupConfig(c.env.DB, auth.groupId),
      getModelRates(c.env.DB, auth.groupId),
      getUpstreamPriceCatalog(c.env.DB),
    ]);

    const maxFutureMs = nowMs + 120_000;
    const minRetainedMs = nowMs - groupConfig.retention_days * 86400 * 1000;

    const rejected: IngestRejectedItem[] = [];
    const validEvents: ValidatedIngestEvent[] = [];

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

      validEvents.push({ index: idx, event: ev });
    }

    let upstreamCatalog = initialUpstreamCatalog;
    let pricedPass = priceValidatedEvents(validEvents, modelRates, upstreamCatalog);

    let hasExecutionCtx = false;
    try {
      hasExecutionCtx = Boolean(c.executionCtx && typeof c.executionCtx.waitUntil === 'function');
    } catch {
      hasExecutionCtx = false;
    }
    const canRunOnDemandSync =
      hasExecutionCtx || typeof c.env.UPSTREAM_PRICE_SYNC_FETCH === 'function';

    if (
      pricedPass.hasUnpriced &&
      canRunOnDemandSync &&
      shouldTriggerOnDemandSync(upstreamCatalog, nowMs)
    ) {
      try {
        const syncRes = await syncUpstreamModelPrices(c.env.DB, {
          nowMs,
          timeoutMs: 4_000,
          existingCatalog: upstreamCatalog,
          fetchImpl: c.env.UPSTREAM_PRICE_SYNC_FETCH,
        });
        upstreamCatalog = syncRes.catalog;
        pricedPass = priceValidatedEvents(validEvents, modelRates, upstreamCatalog);
      } catch (err) {
        console.error('on-demand syncUpstreamModelPrices error:', err);
      }
    }

    if (pricedPass.pricingRejected.length > 0) {
      rejected.push(...pricedPass.pricingRejected);
      rejected.sort((a, b) => a.index - b.index);
    }
    const { eventsByHour, ignoredCount, totalValidCount } = pricedPass;

    const deviceGuardBinds = [auth.groupId, auth.deviceId, auth.tokenHash!];

    let pendingHours = Array.from(eventsByHour.keys()).sort();
    let acceptedCount = 0;
    const acceptedEvents: AcceptedEventDelta[] = [];
    const acceptedPools = new Set<PoolId>();
    let deviceUpdatedInBatch = false;
    let flushedWatermarkCommitted = false;

    for (let round = 0; round < INGEST_MAX_CAS_ROUNDS && pendingHours.length > 0; round++) {
      // Step 1: Pre-read groups.usage_version + ±2h dedupe window in ONE atomic DB.batch() snapshot
      const dedupeHourSet = new Set<string>();
      for (const h of pendingHours) {
        const hMs = Date.parse(h);
        for (let offset = -2; offset <= 2; offset++) {
          dedupeHourSet.add(toUtcIso(hMs + offset * 3600_000));
        }
      }
      const dedupeHours = Array.from(dedupeHourSet).sort();

      const preReadStmts: D1PreparedStatement[] = [
        prepareChecked(c.env.DB, SQL_GROUP_USAGE_VERSION, [auth.groupId]),
      ];
      for (let i = 0; i < dedupeHours.length; i += SEGMENT_PRE_READ_HOUR_CHUNK) {
        const chunk = dedupeHours.slice(i, i + SEGMENT_PRE_READ_HOUR_CHUNK);
        preReadStmts.push(
          prepareChecked(
            c.env.DB,
            `SELECT bucket_hour, batch_id, events_json
             FROM usage_segments
             WHERE group_id = ? AND bucket_hour IN (${sqlPlaceholders(chunk.length)})`,
            [auth.groupId, ...chunk],
          ),
        );
      }
      assertBatchBudget(preReadStmts, MAX_D1_BATCH_STMTS);
      const preReadRes = await c.env.DB.batch(preReadStmts);

      const verRow = preReadRes[0]?.results?.[0] as { usage_version?: number } | undefined;
      if (!verRow) {
        return jsonError(
          c,
          401,
          'unauthorized',
          'Device revoked, member removed, or group archived',
        );
      }
      let expectedUsageVersion = Number(verRow.usage_version ?? 0);

      const candidateIds: string[] = [];
      for (const h of pendingHours) {
        for (const ev of eventsByHour.get(h) ?? []) {
          candidateIds.push(ev.event_id);
        }
      }
      const candidateIdSet = new Set(candidateIds);
      const seenEventIds = new Set<string>();

      for (let sIdx = 1; sIdx < preReadRes.length; sIdx++) {
        for (const row of (preReadRes[sIdx]?.results ?? []) as Array<{
          bucket_hour: string;
          batch_id: string;
          events_json: string;
        }>) {
          // Fast substring pre-filter avoids JSON.parse on unrelated segment rows
          if (!candidateIds.some((id) => row.events_json.includes(id))) {
            continue;
          }
          for (const ev of parseSegmentEvents(row.events_json)) {
            if (candidateIdSet.has(ev.id)) {
              seenEventIds.add(ev.id);
            }
          }
        }
      }

      // Step 2: Filter out already-seen event_ids across ±2h window and derive subset batch_id
      const plans: SegmentWritePlan[] = [];
      for (const hour of pendingHours) {
        const candidates = eventsByHour.get(hour) ?? [];
        const remaining = candidates.filter((ev) => !seenEventIds.has(ev.event_id));
        if (remaining.length === 0) continue;

        const batchId = `${auth.deviceId}:${(
          await sha256Hex(
            remaining
              .map((r) => r.event_id)
              .sort()
              .join(','),
          )
        ).slice(0, 32)}`;

        let minTs = remaining[0]!.event_ts;
        let maxTs = remaining[0]!.event_ts;
        const poolsSet = new Set<PoolId>();
        const deltas: AcceptedEventDelta[] = [];
        const compactEvents: UsageSegmentEvent[] = [];
        for (const r of remaining) {
          if (r.event_ts < minTs) minTs = r.event_ts;
          if (r.event_ts > maxTs) maxTs = r.event_ts;
          poolsSet.add(r.pool_id);
          deltas.push({
            pool_id: r.pool_id,
            event_ts: r.event_ts,
            quota_usd: r.quota_nano_usd / NANO_PER_USD,
          });
          compactEvents.push({
            id: r.event_id,
            ts: r.event_ts,
            app: r.client_app,
            m: r.model,
            p: r.pool_id,
            in: r.input_tokens,
            cr: r.cache_read_tokens,
            cc: r.cache_creation_tokens,
            out: r.output_tokens,
            an: r.api_nano_usd,
            qm: r.quota_multiplier,
            qn: r.quota_nano_usd,
            ...(r.is_unpriced === 1 ? { u: 1 as const } : {}),
          });
        }

        const rollups = aggregateRollupsFromSegments([
          { bucket_hour: hour, user_id: auth.userId, events: compactEvents },
        ]);

        plans.push({
          bucket_hour: hour,
          batch_id: batchId,
          os: remaining[0]!.os ?? auth.deviceOs ?? 'linux',
          min_ts: minTs,
          max_ts: maxTs,
          event_count: compactEvents.length,
          events_json: JSON.stringify(compactEvents),
          rollups,
          pools: Array.from(poolsSet),
          deltas,
        });
      }

      if (plans.length === 0) {
        pendingHours = [];
        break;
      }

      // Step 3: D1 Hard Budget Planner — pack hours into sequential atomic DB.batch() transactions (<= 36 stmts)
      const txGroups: SegmentWritePlan[][] = [];
      let curGroup: SegmentWritePlan[] = [];
      let curRollupCount = 0;
      const overheadStmts =
        1 /* CAS */ + 1 /* device */ + 2 /* max OS split */ + (body.is_backfill ? 2 : 1);

      for (const plan of plans) {
        const nextLen = curGroup.length + 1;
        const nextRollups = curRollupCount + plan.rollups.length;
        const estimatedStmts =
          overheadStmts +
          Math.ceil(nextLen / INGEST_SEGMENTS_PER_STMT) +
          Math.ceil(nextRollups / INGEST_ROLLUPS_PER_STMT);
        if (curGroup.length > 0 && estimatedStmts > INGEST_MAX_STMTS_PER_TX) {
          txGroups.push(curGroup);
          curGroup = [plan];
          curRollupCount = plan.rollups.length;
        } else {
          curGroup.push(plan);
          curRollupCount = nextRollups;
        }
      }
      if (curGroup.length > 0) txGroups.push(curGroup);

      const conflictedHours: string[] = [];

      for (let txIdx = 0; txIdx < txGroups.length; txIdx++) {
        const groupPlans = txGroups[txIdx]!;
        const isFinalTxGroup = txIdx === txGroups.length - 1;
        const txToken = randomTokenHex(16);
        const txNonce = randomTokenHex(16);
        const nextUsageVersion = expectedUsageVersion + 1;
        const groupTokenGuardBinds: [string, number, string] = [
          auth.groupId,
          nextUsageVersion,
          txToken,
        ];

        const stmts: D1PreparedStatement[] = [
          buildGroupCasStmt(
            c.env.DB,
            auth.groupId,
            expectedUsageVersion,
            txToken,
            DEVICE_ACTIVE_GUARD_SQL,
            deviceGuardBinds,
          ),
        ];

        // Segment inserts (<= 5 segments/stmt) grouped by OS so OS column matches every row
        const segByOs = new Map<DeviceOS, SegmentWritePlan[]>();
        for (const p of groupPlans) {
          const arr = segByOs.get(p.os) ?? [];
          arr.push(p);
          segByOs.set(p.os, arr);
        }
        for (const [segOs, osPlans] of segByOs.entries()) {
          for (let i = 0; i < osPlans.length; i += INGEST_SEGMENTS_PER_STMT) {
            const chunk = osPlans.slice(i, i + INGEST_SEGMENTS_PER_STMT);
            stmts.push(
              buildSegmentInsertStmt(
                c.env.DB,
                auth.groupId,
                auth.userId,
                auth.deviceId,
                segOs,
                txNonce,
                nowIso,
                backfillId,
                groupTokenGuardBinds,
                chunk,
              ),
            );
          }
        }

        // Rollup upserts (<= 6 rollup rows/stmt), guarded by JOIN usage_segments s ON s.ingested_nonce = txNonce
        const flatRollups: Array<{ batch_id: string; rollup: RollupAggEntry }> = [];
        for (const p of groupPlans) {
          for (const r of p.rollups) {
            flatRollups.push({ batch_id: p.batch_id, rollup: r });
          }
        }
        for (let i = 0; i < flatRollups.length; i += INGEST_ROLLUPS_PER_STMT) {
          const chunk = flatRollups.slice(i, i + INGEST_ROLLUPS_PER_STMT);
          stmts.push(
            buildRollupUpsertStmt(
              c.env.DB,
              auth.groupId,
              auth.userId,
              txNonce,
              nowIso,
              groupTokenGuardBinds,
              chunk,
            ),
          );
        }

        stmts.push(
          ...buildBumpStateVersionStatements(
            c.env.DB,
            auth.groupId,
            nowIso,
            body.is_backfill,
            GROUP_WRITE_TOKEN_GUARD_SQL,
            groupTokenGuardBinds,
          ),
        );

        // Advance logs_flushed_until ONLY in the final txGroup and gated by the groups token guard
        if (isFinalTxGroup) {
          stmts.push(
            buildDeviceHeartbeatStmt(
              c.env.DB,
              auth.groupId,
              auth.deviceId,
              auth.tokenHash!,
              nowIso,
              !body.is_backfill,
              body.logs_flushed_until,
              body.agent_version,
              clockSkewMs,
              GROUP_WRITE_TOKEN_GUARD_SQL,
              groupTokenGuardBinds,
            ),
          );
        }

        assertBatchBudget(stmts, MAX_D1_BATCH_STMTS);
        const batchResults = await c.env.DB.batch(stmts);
        if ((batchResults[0]?.meta?.changes ?? 0) === 0) {
          const stillAuth = await authenticateDevice(c.env.DB, bearer);
          if (!stillAuth || stillAuth.groupId !== auth.groupId) {
            return jsonError(
              c,
              401,
              'unauthorized',
              'Device revoked, member removed, or group archived',
            );
          }
          for (let remIdx = txIdx; remIdx < txGroups.length; remIdx++) {
            for (const p of txGroups[remIdx]!) {
              conflictedHours.push(p.bucket_hour);
            }
          }
          break;
        }

        expectedUsageVersion = nextUsageVersion;
        if (isFinalTxGroup) {
          deviceUpdatedInBatch = true;
          if (!body.is_backfill) {
            flushedWatermarkCommitted = true;
          }
        }

        for (const p of groupPlans) {
          acceptedCount += p.event_count;
          for (const pool of p.pools) acceptedPools.add(pool);
          acceptedEvents.push(...p.deltas);
        }
      }

      pendingHours = conflictedHours;
    }

    if (pendingHours.length > 0) {
      return jsonError(c, 503, 'ingest_conflict_retry', 'Concurrent write conflict; retry batch');
    }

    const duplicateCount = totalValidCount - acceptedCount;

    // Duplicate/empty batch optimization: when acceptedCount === 0, skip alerts, state bumps, and optional device update
    if (
      !deviceUpdatedInBatch &&
      (!canSkipDeviceUpdate ||
        (acceptedCount > 0 && !body.is_backfill && !flushedWatermarkCommitted))
    ) {
      const hbRes = await buildDeviceHeartbeatStmt(
        c.env.DB,
        auth.groupId,
        auth.deviceId,
        auth.tokenHash!,
        nowIso,
        !body.is_backfill,
        body.logs_flushed_until,
        body.agent_version,
        clockSkewMs,
      ).run();
      if ((hbRes.meta?.changes ?? 0) === 0) {
        return jsonError(
          c,
          401,
          'unauthorized',
          'Device revoked, member removed, or group archived',
        );
      }
    }

    // Instant per-user strict alert evaluation via Q3 + group pool-low alerts (live batches)
    const alertPools = Array.from(acceptedPools);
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

  // DELETE /v1/backfill/:backfill_id (Device-scoped atomic segmented backfill rollback)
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
    const result = await executeBackfillRollbackChunk({
      db: c.env.DB,
      groupId: auth.groupId,
      backfillId,
      nowIso,
      deviceScope: { userId: auth.userId, deviceId: auth.deviceId, tokenHash: auth.tokenHash! },
    });

    if (!result.ok) {
      if (result.status === 503) {
        return jsonError(c, 503, 'ingest_conflict_retry', result.message);
      }
      return jsonError(c, 401, 'unauthorized', result.message);
    }

    if (result.deletedCount > 0 && result.affectedPools.size > 0) {
      const deviceGuardBinds = [auth.groupId, auth.deviceId, auth.tokenHash!];
      const cleanupStmts: D1PreparedStatement[] = [];
      for (const poolId of result.affectedPools) {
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
      await c.env.DB.batch(cleanupStmts);
    }

    const resp: BackfillRollbackResponse = {
      backfill_id: backfillId,
      deleted_count: result.deletedCount,
      has_more: result.hasMore,
      server_time_utc: nowIso,
    };
    return c.json(resp);
  });

  // DELETE /v1/admin/backfills/:backfill_id (Admin-scoped atomic segmented backfill rollback)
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

    const result = await executeBackfillRollbackChunk({
      db: c.env.DB,
      groupId,
      backfillId,
      nowIso,
      adminAuth: guard.auth,
    });

    if (!result.ok) {
      if (result.status === 503) {
        return jsonError(c, 503, 'ingest_conflict_retry', result.message);
      }
      if (result.adminSessionRevoked) {
        return rejectRevokedAdminSession(c, nowIso);
      }
      return jsonError(c, 401, 'unauthorized', result.message);
    }

    if (result.deletedCount > 0 && result.affectedPairs.size > 0) {
      const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
      const cleanupStmts: D1PreparedStatement[] = [];
      for (const pair of result.affectedPairs) {
        cleanupStmts.push(
          c.env.DB.prepare(
            `DELETE FROM config_kv WHERE group_id = ? AND key >= ? AND key < ?${sessionGuard.sql}`,
          ).bind(groupId, `alert:${pair}:`, `alert:${pair};`, ...sessionGuard.binds),
        );
      }
      await c.env.DB.batch(cleanupStmts);
    }

    const resp: BackfillRollbackResponse = {
      backfill_id: backfillId,
      deleted_count: result.deletedCount,
      has_more: result.hasMore,
      server_time_utc: nowIso,
    };
    return c.json(resp);
  });

  return router;
}
