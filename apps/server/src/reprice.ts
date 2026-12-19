import { randomTokenHex } from './auth.js';
import {
  buildRepriceRollupInsertSql,
  buildRollbackCleanupRollupsSql,
  buildSelectUnpricedSegmentsByHoursSql,
  GROUP_WRITE_TOKEN_GUARD_SQL,
  SQL_ACTIVE_GROUPS_WITH_UNPRICED,
  SQL_GROUP_UNPRICED_HOURS_MODELS,
  SQL_GROUP_USAGE_VERSION,
  SQL_REPRICE_ROLLUP_UPDATE_GUARDED,
  SQL_UPDATE_SEGMENT_EVENTS_JSON_GUARDED,
} from './db/queries.js';
import { toUtcIso } from './defaults.js';
import { buildAdminSessionGuardClause, buildAdminSessionVerifyStmt } from './middleware.js';
import { priceUsageEvent } from './pricing.js';
import { buildBumpStateVersionStatements, getConfigKv, getGlobalModelRates } from './state.js';
import {
  floorUtcHour,
  NANO_PER_USD,
  parseSegmentEvents,
  type RollupAggEntry,
  type UsageSegmentEvent,
} from './storage/usageStore.js';
import type { AuthContext, ModelRates, UpstreamPriceCatalog } from './types.js';

const REPRICE_LOOKBACK_DAYS = 30;
const REPRICE_MAX_HOURS_PER_QUERY = 90; // 1 + 90 + 1 = 92 params <= 95
const REPRICE_SEGMENTS_LIMIT = 40;
const REPRICE_ROLLUP_INSERTS_PER_STMT = 5; // 5 * 17 = 85 params <= 95
const REPRICE_MAX_WRITE_STMTS_PER_TX = 36;
const REPRICE_MIN_CHUNK_BUDGET = 8; // 2 (read batch) + 6 (min write batch: CAS + seg + rollup + cleanup + 2 bump/cache)
const REPRICE_MAX_CAS_RETRIES = 3;
const MAX_D1_BOUND_PARAMS = 95;

function prepareChecked(db: D1Database, sql: string, binds: unknown[]): D1PreparedStatement {
  if (binds.length > MAX_D1_BOUND_PARAMS) {
    throw new Error(`D1 bound parameter budget exceeded: ${binds.length} > ${MAX_D1_BOUND_PARAMS}`);
  }
  return db.prepare(sql).bind(...binds);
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

function buildRepriceRollupInsertStmt(
  db: D1Database,
  nowIso: string,
  groupTokenGuardBinds: [string, number, string],
  chunk: RollupAggEntry[],
): D1PreparedStatement {
  const binds: unknown[] = [];
  for (const r of chunk) {
    binds.push(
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
      nowIso,
      ...groupTokenGuardBinds,
    );
  }
  return prepareChecked(db, buildRepriceRollupInsertSql(chunk.length), binds);
}

function isZeroDelta(d: RollupAggEntry): boolean {
  return (
    d.input_tokens === 0 &&
    d.cache_read_tokens === 0 &&
    d.cache_creation_tokens === 0 &&
    d.output_tokens === 0 &&
    d.api_nano_usd === 0 &&
    d.quota_nano_usd === 0 &&
    d.step_count === 0 &&
    d.unpriced_count === 0
  );
}

function isPureInsertDelta(d: RollupAggEntry): boolean {
  return (
    d.step_count > 0 &&
    d.input_tokens >= 0 &&
    d.cache_read_tokens >= 0 &&
    d.cache_creation_tokens >= 0 &&
    d.output_tokens >= 0 &&
    d.api_nano_usd >= 0 &&
    d.quota_nano_usd >= 0 &&
    d.unpriced_count >= 0
  );
}

function addRollupDelta(map: Map<string, RollupAggEntry>, delta: RollupAggEntry): void {
  const key = `${delta.pool_id}\0${delta.bucket_hour}\0${delta.user_id}\0${delta.client_app}\0${delta.model}`;
  const existing = map.get(key);
  if (!existing) {
    map.set(key, { ...delta });
  } else {
    existing.input_tokens += delta.input_tokens;
    existing.cache_read_tokens += delta.cache_read_tokens;
    existing.cache_creation_tokens += delta.cache_creation_tokens;
    existing.output_tokens += delta.output_tokens;
    existing.api_nano_usd += delta.api_nano_usd;
    existing.quota_nano_usd += delta.quota_nano_usd;
    existing.step_count += delta.step_count;
    existing.unpriced_count += delta.unpriced_count;
  }
}

function classifyDeltas(map: Map<string, RollupAggEntry>): {
  updates: RollupAggEntry[];
  inserts: RollupAggEntry[];
} {
  const updates: RollupAggEntry[] = [];
  const inserts: RollupAggEntry[] = [];
  for (const d of map.values()) {
    if (isZeroDelta(d)) continue;
    if (isPureInsertDelta(d)) {
      inserts.push(d);
    } else {
      updates.push(d);
    }
  }
  return { updates, inserts };
}

interface UnpricedSegmentRow {
  bucket_hour: string;
  batch_id: string;
  user_id: string;
  events_json: string;
}

interface SegmentRepriceCandidate {
  seg: UnpricedSegmentRow;
  nextEventsJson: string;
  repricedCount: number;
  deltas: Map<string, RollupAggEntry>;
}

export interface RepriceAdminSessionGuard {
  auth: AuthContext;
  nowIso: string;
}

export interface RepriceGroupOptions {
  nowMs: number;
  modelRates: ModelRates;
  upstreamCatalog: UpstreamPriceCatalog | null;
  maxD1Calls: number;
  adminSessionGuard?: RepriceAdminSessionGuard;
}

export interface RepriceResult {
  repricedEvents: number;
  modifiedGroups: number;
  d1Calls: number;
  hasMore: boolean;
  stateVersionBumped: boolean;
  sessionRevoked?: boolean;
}

export interface RepriceActiveGroupsOptions {
  nowMs: number;
  upstreamCatalog: UpstreamPriceCatalog | null;
  maxD1Calls: number;
  sharedModelRates?: ModelRates;
  priorityGroupId?: string;
  adminSessionGuard?: RepriceAdminSessionGuard;
}

/**
 * Reprices historical `u: 1` (unpriced) usage events for a single group within the last 30 days.
 * - 1-read short-circuit when no unpriced hours/models now resolve to a priced rate
 * - Optimistic CAS lock on `groups.usage_version` + `usage_write_token` (with optional admin session guard)
 * - Strictly 0-SCAN SQL and bounded within `maxD1Calls` (counting every statement in `db.batch`)
 * - Never touches already-priced events (`u !== 1`), never deletes events, never triggers alerts
 */
export async function repriceGroupUnpricedEvents(
  db: D1Database,
  groupId: string,
  opts: RepriceGroupOptions,
): Promise<RepriceResult> {
  if (opts.maxD1Calls < 1) {
    return {
      repricedEvents: 0,
      modifiedGroups: 0,
      d1Calls: 0,
      hasMore: true,
      stateVersionBumped: false,
    };
  }

  const nowIso = opts.adminSessionGuard?.nowIso ?? toUtcIso(opts.nowMs);
  const sinceHour = floorUtcHour(toUtcIso(opts.nowMs - REPRICE_LOOKBACK_DAYS * 86400 * 1000));
  let d1Calls = 0;

  // Step 1: 1-read short-circuit via usage_rollups PK
  const unpricedRes = await prepareChecked(db, SQL_GROUP_UNPRICED_HOURS_MODELS, [
    groupId,
    sinceHour,
  ]).all<{ bucket_hour: string; model: string }>();
  d1Calls += 1;

  const unpricedRows = unpricedRes.results ?? [];
  if (unpricedRows.length === 0) {
    return {
      repricedEvents: 0,
      modifiedGroups: 0,
      d1Calls,
      hasMore: false,
      stateVersionBumped: false,
    };
  }

  const qualifyingHourSet = new Set<string>();
  const testedPairs = new Set<string>();
  for (const row of unpricedRows) {
    if (qualifyingHourSet.has(row.bucket_hour)) continue;
    const pairKey = `${row.bucket_hour}\0${row.model}`;
    if (testedPairs.has(pairKey)) continue;
    testedPairs.add(pairKey);

    const testPrice = priceUsageEvent(
      row.model,
      { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 },
      opts.modelRates,
      {
        upstreamCatalog: opts.upstreamCatalog,
        eventDateUtc: row.bucket_hour.slice(0, 10),
        allowBuiltinDefaults: true,
      },
    );
    if (
      !testPrice.ignored &&
      testPrice.is_unpriced === 0 &&
      Number.isFinite(testPrice.api_usd) &&
      testPrice.api_usd >= 0 &&
      Number.isFinite(testPrice.quota_usd) &&
      testPrice.quota_usd >= 0 &&
      Number.isFinite(testPrice.quota_multiplier) &&
      testPrice.quota_multiplier > 0
    ) {
      qualifyingHourSet.add(row.bucket_hour);
    }
  }

  let remainingHours = Array.from(qualifyingHourSet).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  if (remainingHours.length === 0) {
    return {
      repricedEvents: 0,
      modifiedGroups: 0,
      d1Calls,
      hasMore: false,
      stateVersionBumped: false,
    };
  }

  // Step 2: Chunked CAS loop within remaining D1 budget
  let repricedEvents = 0;
  let stateVersionBumped = false;
  let hasMore = false;
  let casRetries = 0;

  const verifyReserve = opts.adminSessionGuard ? 1 : 0;

  while (remainingHours.length > 0) {
    const remainingBudget = opts.maxD1Calls - d1Calls;
    if (remainingBudget < REPRICE_MIN_CHUNK_BUDGET + verifyReserve) {
      hasMore = true;
      break;
    }

    const hoursSlice = remainingHours.slice(0, REPRICE_MAX_HOURS_PER_QUERY);
    const [verRes, segRes] = await db.batch([
      prepareChecked(db, SQL_GROUP_USAGE_VERSION, [groupId]),
      prepareChecked(db, buildSelectUnpricedSegmentsByHoursSql(hoursSlice.length), [
        groupId,
        ...hoursSlice,
        REPRICE_SEGMENTS_LIMIT,
      ]),
    ]);
    d1Calls += 2;

    const verRow = verRes?.results?.[0] as { usage_version?: number } | undefined;
    if (!verRow) {
      break;
    }
    const expectedUsageVersion = Number(verRow.usage_version ?? 0);
    const segRows = (segRes?.results ?? []) as UnpricedSegmentRow[];

    const candidates: SegmentRepriceCandidate[] = [];
    for (const seg of segRows) {
      const segEvents = parseSegmentEvents(seg.events_json);
      if (segEvents.length === 0) continue;

      const nextEvents: UsageSegmentEvent[] = [];
      const segDeltas = new Map<string, RollupAggEntry>();
      let segRepricedCount = 0;

      for (const ev of segEvents) {
        if (ev.u !== 1) {
          nextEvents.push(ev);
          continue;
        }

        const priced = priceUsageEvent(
          ev.m,
          {
            input_tokens: ev.in,
            cache_read_tokens: ev.cr,
            cache_creation_tokens: ev.cc,
            output_tokens: ev.out,
          },
          opts.modelRates,
          {
            upstreamCatalog: opts.upstreamCatalog,
            eventDateUtc: ev.ts.slice(0, 10),
            allowBuiltinDefaults: true,
          },
        );

        if (
          priced.ignored ||
          priced.is_unpriced === 1 ||
          !Number.isFinite(priced.api_usd) ||
          priced.api_usd < 0 ||
          !Number.isFinite(priced.quota_usd) ||
          priced.quota_usd < 0 ||
          !Number.isFinite(priced.quota_multiplier) ||
          priced.quota_multiplier <= 0
        ) {
          nextEvents.push(ev);
          continue;
        }

        const newAn = Math.round(priced.api_usd * NANO_PER_USD);
        const newQn = Math.round(priced.quota_usd * NANO_PER_USD);
        const updatedEv: UsageSegmentEvent = {
          id: ev.id,
          ts: ev.ts,
          app: ev.app,
          m: priced.canonical_model,
          p: priced.pool_id,
          in: ev.in,
          cr: ev.cr,
          cc: ev.cc,
          out: ev.out,
          an: newAn,
          qm: priced.quota_multiplier,
          qn: newQn,
        };
        nextEvents.push(updatedEv);
        segRepricedCount += 1;

        if (ev.p === updatedEv.p && ev.m === updatedEv.m) {
          addRollupDelta(segDeltas, {
            pool_id: ev.p,
            bucket_hour: seg.bucket_hour,
            user_id: seg.user_id,
            client_app: ev.app,
            model: ev.m,
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 0,
            api_nano_usd: newAn - ev.an,
            quota_nano_usd: newQn - ev.qn,
            step_count: 0,
            unpriced_count: -1,
          });
        } else {
          // Old rollup key decremented (and cleaned up if step_count reaches 0)
          addRollupDelta(segDeltas, {
            pool_id: ev.p,
            bucket_hour: seg.bucket_hour,
            user_id: seg.user_id,
            client_app: ev.app,
            model: ev.m,
            input_tokens: -ev.in,
            cache_read_tokens: -ev.cr,
            cache_creation_tokens: -ev.cc,
            output_tokens: -ev.out,
            api_nano_usd: -ev.an,
            quota_nano_usd: -ev.qn,
            step_count: -1,
            unpriced_count: -1,
          });
          // Destination rollup key incremented
          addRollupDelta(segDeltas, {
            pool_id: updatedEv.p,
            bucket_hour: seg.bucket_hour,
            user_id: seg.user_id,
            client_app: updatedEv.app,
            model: updatedEv.m,
            input_tokens: updatedEv.in,
            cache_read_tokens: updatedEv.cr,
            cache_creation_tokens: updatedEv.cc,
            output_tokens: updatedEv.out,
            api_nano_usd: updatedEv.an,
            quota_nano_usd: updatedEv.qn,
            step_count: 1,
            unpriced_count: 0,
          });
        }
      }

      if (segRepricedCount > 0) {
        candidates.push({
          seg,
          nextEventsJson: JSON.stringify(nextEvents),
          repricedCount: segRepricedCount,
          deltas: segDeltas,
        });
      }
    }

    if (candidates.length === 0) {
      if (segRows.length < REPRICE_SEGMENTS_LIMIT) {
        remainingHours = remainingHours.slice(hoursSlice.length);
        continue;
      }
      break;
    }

    // Pack prefix of modifiable segments within remaining D1 write budget
    const maxWriteStmts = Math.min(
      REPRICE_MAX_WRITE_STMTS_PER_TX,
      opts.maxD1Calls - d1Calls - verifyReserve,
    );
    const selected: SegmentRepriceCandidate[] = [];
    const mergedDeltas = new Map<string, RollupAggEntry>();
    const touchedHourSet = new Set<string>();
    let batchRepricedEvents = 0;

    for (const cand of candidates) {
      const trialDeltas = new Map<string, RollupAggEntry>();
      for (const [k, v] of mergedDeltas.entries()) {
        trialDeltas.set(k, { ...v });
      }
      for (const d of cand.deltas.values()) {
        addRollupDelta(trialDeltas, d);
      }
      const { updates, inserts } = classifyDeltas(trialDeltas);
      const estimatedStmts =
        1 /* group CAS */ +
        (selected.length + 1) /* segment updates */ +
        updates.length +
        Math.ceil(inserts.length / REPRICE_ROLLUP_INSERTS_PER_STMT) +
        1 /* zero-row rollup cleanup */ +
        2; /* bumpStateVersion + clearCaches */

      if (estimatedStmts > maxWriteStmts) {
        break;
      }

      selected.push(cand);
      mergedDeltas.clear();
      for (const [k, v] of trialDeltas.entries()) {
        mergedDeltas.set(k, v);
      }
      touchedHourSet.add(cand.seg.bucket_hour);
      batchRepricedEvents += cand.repricedCount;
    }

    if (selected.length === 0) {
      hasMore = true;
      break;
    }

    const { updates: rollupUpdates, inserts: rollupInserts } = classifyDeltas(mergedDeltas);
    const touchedHours = Array.from(touchedHourSet).sort();

    const txToken = randomTokenHex(16);
    const nextUsageVersion = expectedUsageVersion + 1;
    const groupTokenGuardBinds: [string, number, string] = [groupId, nextUsageVersion, txToken];

    const sessionGuard = opts.adminSessionGuard
      ? buildAdminSessionGuardClause(opts.adminSessionGuard.auth, nowIso)
      : { sql: '', binds: [] };

    const stmts: D1PreparedStatement[] = [
      buildGroupCasStmt(
        db,
        groupId,
        expectedUsageVersion,
        txToken,
        sessionGuard.sql,
        sessionGuard.binds,
      ),
    ];

    for (const item of selected) {
      stmts.push(
        prepareChecked(db, SQL_UPDATE_SEGMENT_EVENTS_JSON_GUARDED, [
          item.nextEventsJson,
          groupId,
          item.seg.bucket_hour,
          item.seg.batch_id,
          ...groupTokenGuardBinds,
        ]),
      );
    }

    for (const d of rollupUpdates) {
      stmts.push(
        prepareChecked(db, SQL_REPRICE_ROLLUP_UPDATE_GUARDED, [
          d.input_tokens,
          d.cache_read_tokens,
          d.cache_creation_tokens,
          d.output_tokens,
          d.api_nano_usd,
          d.quota_nano_usd,
          d.step_count,
          d.unpriced_count,
          nowIso,
          groupId,
          d.pool_id,
          d.bucket_hour,
          d.user_id,
          d.client_app,
          d.model,
          ...groupTokenGuardBinds,
        ]),
      );
    }

    for (let i = 0; i < rollupInserts.length; i += REPRICE_ROLLUP_INSERTS_PER_STMT) {
      const chunk = rollupInserts.slice(i, i + REPRICE_ROLLUP_INSERTS_PER_STMT);
      stmts.push(buildRepriceRollupInsertStmt(db, nowIso, groupTokenGuardBinds, chunk));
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

    const writeRes = await db.batch(stmts);
    d1Calls += stmts.length;

    if ((writeRes[0]?.meta?.changes ?? 0) === 0) {
      if (opts.adminSessionGuard) {
        const verifyStmt = buildAdminSessionVerifyStmt(db, opts.adminSessionGuard.auth, nowIso);
        if (verifyStmt) {
          const verifyRes = await verifyStmt.run();
          d1Calls += 1;
          if ((verifyRes.meta?.changes ?? 0) === 0) {
            return {
              repricedEvents,
              modifiedGroups: repricedEvents > 0 ? 1 : 0,
              d1Calls,
              hasMore: true,
              stateVersionBumped,
              sessionRevoked: true,
            };
          }
        }
      }
      casRetries += 1;
      if (casRetries >= REPRICE_MAX_CAS_RETRIES) {
        hasMore = true;
        break;
      }
      continue;
    }

    casRetries = 0;
    repricedEvents += batchRepricedEvents;
    stateVersionBumped = true;

    if (selected.length === candidates.length && segRows.length < REPRICE_SEGMENTS_LIMIT) {
      remainingHours = remainingHours.slice(hoursSlice.length);
    }
  }

  return {
    repricedEvents,
    modifiedGroups: repricedEvents > 0 ? 1 : 0,
    d1Calls,
    hasMore,
    stateVersionBumped,
  };
}

/**
 * Reprices historical `u: 1` events across all active groups that currently have unpriced rollups.
 * Costs only 1 D1 query when zero active groups have unpriced rollups.
 */
export async function repriceActiveGroupsUnpricedEvents(
  db: D1Database,
  opts: RepriceActiveGroupsOptions,
): Promise<RepriceResult> {
  if (opts.maxD1Calls < 1) {
    return {
      repricedEvents: 0,
      modifiedGroups: 0,
      d1Calls: 0,
      hasMore: true,
      stateVersionBumped: false,
    };
  }

  const sinceHour = floorUtcHour(toUtcIso(opts.nowMs - REPRICE_LOOKBACK_DAYS * 86400 * 1000));
  let d1Calls = 0;

  const groupsRes = await prepareChecked(db, SQL_ACTIVE_GROUPS_WITH_UNPRICED, [sinceHour]).all<{
    group_id: string;
  }>();
  d1Calls += 1;

  const groupIds = (groupsRes.results ?? []).map((r) => r.group_id);
  if (groupIds.length === 0) {
    return {
      repricedEvents: 0,
      modifiedGroups: 0,
      d1Calls,
      hasMore: false,
      stateVersionBumped: false,
    };
  }

  if (opts.priorityGroupId) {
    const idx = groupIds.indexOf(opts.priorityGroupId);
    if (idx > 0) {
      groupIds.splice(idx, 1);
      groupIds.unshift(opts.priorityGroupId);
    }
  }

  let totalRepricedEvents = 0;
  let totalModifiedGroups = 0;
  let anyStateVersionBumped = false;
  let hasMore = false;
  let cachedGlobalRates: ModelRates | undefined;

  for (const gid of groupIds) {
    const remaining = opts.maxD1Calls - d1Calls;
    const minNeeded = opts.sharedModelRates ? 1 : 2;
    if (remaining < minNeeded) {
      hasMore = true;
      break;
    }

    let rates: ModelRates;
    if (opts.sharedModelRates) {
      rates = opts.sharedModelRates;
    } else {
      const kv = await getConfigKv<ModelRates>(db, gid, 'model_rates');
      d1Calls += 1;
      if (kv) {
        rates = kv.value;
      } else {
        if (cachedGlobalRates === undefined) {
          if (opts.maxD1Calls - d1Calls < 2) {
            hasMore = true;
            break;
          }
          cachedGlobalRates = await getGlobalModelRates(db);
          d1Calls += 1;
        }
        rates = cachedGlobalRates;
      }
    }

    const grpRes = await repriceGroupUnpricedEvents(db, gid, {
      nowMs: opts.nowMs,
      modelRates: rates,
      upstreamCatalog: opts.upstreamCatalog,
      maxD1Calls: opts.maxD1Calls - d1Calls,
      adminSessionGuard: opts.adminSessionGuard,
    });

    d1Calls += grpRes.d1Calls;
    totalRepricedEvents += grpRes.repricedEvents;
    totalModifiedGroups += grpRes.modifiedGroups;
    if (grpRes.stateVersionBumped) anyStateVersionBumped = true;

    if (grpRes.sessionRevoked) {
      return {
        repricedEvents: totalRepricedEvents,
        modifiedGroups: totalModifiedGroups,
        d1Calls,
        hasMore: true,
        stateVersionBumped: anyStateVersionBumped,
        sessionRevoked: true,
      };
    }

    if (grpRes.hasMore) {
      hasMore = true;
      break;
    }
  }

  return {
    repricedEvents: totalRepricedEvents,
    modifiedGroups: totalModifiedGroups,
    d1Calls,
    hasMore,
    stateVersionBumped: anyStateVersionBumped,
  };
}
