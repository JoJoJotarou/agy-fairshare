import {
  buildCalibrationCumulativeRollupsSql,
  buildCalibrationWindowRollupsSql,
  buildPoolDualWindowRollupsSql,
  buildQ1RollupsSql,
  buildQ2RollupsDailySql,
  buildQ2RollupsItemsSql,
  buildQ3RollupsUserSumSql,
  buildRecentSegmentsGroupByHoursSql,
  buildRecentSegmentsUserByHoursSql,
  buildSegmentsByHoursSql,
  buildUserSegmentsByHoursSql,
  SQL_HAS_USAGE_AFTER_ROLLUPS,
  SQL_HAS_USAGE_AFTER_SEGMENTS,
  SQL_LATEST_POOL_USAGE_HOUR,
  SQL_RECENT_POOL_HOURS,
  SQL_RECENT_POOL_USER_HOURS,
  SQL_RECENT_SEGMENTS_GROUP_FIRST,
  SQL_RECENT_SEGMENTS_GROUP_HOUR_NEXT,
  SQL_RECENT_SEGMENTS_GROUP_NEXT,
  SQL_RECENT_SEGMENTS_USER_FIRST,
  SQL_RECENT_SEGMENTS_USER_HOUR_NEXT,
  SQL_RECENT_SEGMENTS_USER_NEXT,
} from '../db/queries.js';
import { round2, toUtcIso } from '../defaults.js';
import type {
  BreakdownItem,
  ClientApp,
  CycleDayTrendItem,
  DeviceOS,
  PoolId,
  TokenStats,
} from '../types.js';

export const NANO_PER_USD = 1_000_000_000;
export const SEGMENT_PRE_READ_HOUR_CHUNK = 90;
export const RECENT_EVENTS_BATCH_SIZE = 32;
export const RECENT_EVENTS_SCAN_BUDGET = 240;
// 8 initial queries (240 segments) + 27 drain queries * 500 - 1 = up to 13,739 segments in a single hour within 35 D1 queries
const RECENT_EVENTS_HOUR_DRAIN_BATCH_SIZE = 500;
const RECENT_EVENTS_MAX_QUERIES = 35;
const RECENT_EVENTS_ACTIVE_HOURS_LIMIT = 200;
const RECENT_EVENTS_POOL_HOUR_CHUNK = 24;

export class RecentEventsBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecentEventsBudgetError';
  }
}

export interface UsageSegmentEvent {
  id: string;
  ts: string;
  app: ClientApp;
  m: string;
  p: PoolId;
  in: number;
  cr: number;
  cc: number;
  out: number;
  an: number;
  qm: number;
  qn: number;
  u?: 1;
}

export interface RollupAggEntry {
  pool_id: PoolId;
  bucket_hour: string;
  user_id: string;
  client_app: ClientApp;
  model: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  api_nano_usd: number;
  quota_nano_usd: number;
  step_count: number;
  unpriced_count: number;
}

export interface DualWindowUserTotals {
  user_id: string;
  quota_usd_7d: number;
  api_usd_7d: number;
  quota_usd_after_7d_obs: number;
  tokens_7d: TokenStats;
  quota_usd_5h: number;
  api_usd_5h: number;
  quota_usd_after_5h_obs: number;
  tokens_5h: TokenStats;
}

export function floorUtcHour(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(iso)) {
    return `${iso.slice(0, 13)}:00:00Z`;
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return toUtcIso(Math.floor(ms / 3600_000) * 3600_000);
}

export function nextUtcHour(hourIso: string): string {
  const floored = floorUtcHour(hourIso);
  const ms = Date.parse(floored);
  if (!Number.isFinite(ms)) return floored;
  return toUtcIso(ms + 3600_000);
}

export function shiftUtcHour(hourIso: string, deltaHours: number): string {
  const floored = floorUtcHour(hourIso);
  const ms = Date.parse(floored);
  if (!Number.isFinite(ms)) return floored;
  return toUtcIso(ms + deltaHours * 3600_000);
}

export function isExactUtcHour(iso: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/.test(iso)) return true;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms % 3600_000 === 0;
}

export interface HourRangeSplit {
  empty: boolean;
  fullStartHour: string;
  fullEndHourExclusive: string | null;
  hasFullHours: boolean;
  edgeHours: string[];
}

export function splitTimeRangeByHour(opts: {
  startIso: string;
  startInclusive: boolean;
  endIso?: string | null;
  endInclusive?: boolean;
}): HourRangeSplit {
  const { startIso, startInclusive, endIso = null, endInclusive = true } = opts;
  if (
    endIso !== null &&
    (endIso < startIso || (endIso === startIso && !(startInclusive && endInclusive)))
  ) {
    return {
      empty: true,
      fullStartHour: floorUtcHour(startIso),
      fullEndHourExclusive: floorUtcHour(endIso),
      hasFullHours: false,
      edgeHours: [],
    };
  }

  const edgeSet = new Set<string>();
  const startHour = floorUtcHour(startIso);
  let fullStartHour: string;
  if (startInclusive && isExactUtcHour(startIso)) {
    fullStartHour = startHour;
  } else {
    edgeSet.add(startHour);
    fullStartHour = nextUtcHour(startHour);
  }

  let fullEndHourExclusive: string | null = null;
  if (endIso !== null) {
    const endHour = floorUtcHour(endIso);
    if (!endInclusive && isExactUtcHour(endIso)) {
      fullEndHourExclusive = endHour;
    } else {
      edgeSet.add(endHour);
      fullEndHourExclusive = endHour;
    }
  }

  const hasFullHours = fullEndHourExclusive === null || fullStartHour < fullEndHourExclusive;

  return {
    empty: false,
    fullStartHour,
    fullEndHourExclusive,
    hasFullHours,
    edgeHours: Array.from(edgeSet).sort(),
  };
}

export function parseSegmentEvents(eventsJson: string): UsageSegmentEvent[] {
  try {
    const parsed = JSON.parse(eventsJson);
    return Array.isArray(parsed) ? (parsed as UsageSegmentEvent[]) : [];
  } catch {
    return [];
  }
}

export function aggregateRollupsFromSegments(
  segments: Array<{ bucket_hour: string; user_id: string; events: UsageSegmentEvent[] }>,
): RollupAggEntry[] {
  const map = new Map<string, RollupAggEntry>();
  for (const seg of segments) {
    for (const ev of seg.events) {
      const key = `${ev.p}\0${seg.bucket_hour}\0${seg.user_id}\0${ev.app}\0${ev.m}`;
      let entry = map.get(key);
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
        map.set(key, entry);
      }
      entry.input_tokens += ev.in;
      entry.cache_read_tokens += ev.cr;
      entry.cache_creation_tokens += ev.cc;
      entry.output_tokens += ev.out;
      entry.api_nano_usd += ev.an;
      entry.quota_nano_usd += ev.qn;
      entry.step_count += 1;
      if (ev.u === 1) entry.unpriced_count += 1;
    }
  }
  return Array.from(map.values());
}

function makeEmptyTokenStats(): TokenStats {
  return {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  };
}

interface NanoDualUserBucket {
  user_id: string;
  quota_nano_7d: number;
  api_nano_7d: number;
  quota_nano_after_7d_obs: number;
  tokens_7d: TokenStats;
  quota_nano_5h: number;
  api_nano_5h: number;
  quota_nano_after_5h_obs: number;
  tokens_5h: TokenStats;
}

function getOrInitDualUser(
  map: Map<string, NanoDualUserBucket>,
  userId: string,
): NanoDualUserBucket {
  let entry = map.get(userId);
  if (!entry) {
    entry = {
      user_id: userId,
      quota_nano_7d: 0,
      api_nano_7d: 0,
      quota_nano_after_7d_obs: 0,
      tokens_7d: makeEmptyTokenStats(),
      quota_nano_5h: 0,
      api_nano_5h: 0,
      quota_nano_after_5h_obs: 0,
      tokens_5h: makeEmptyTokenStats(),
    };
    map.set(userId, entry);
  }
  return entry;
}

export async function queryDualWindowPoolTotals(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  opts: {
    start7dIso: string;
    start5hIso: string;
    obs7dIso: string | null;
    obs5hIso: string | null;
  },
): Promise<DualWindowUserTotals[]> {
  const { start7dIso, start5hIso, obs7dIso, obs5hIso } = opts;
  const minStartIso = start7dIso <= start5hIso ? start7dIso : start5hIso;
  const minStartHour = floorUtcHour(minStartIso);

  const edgeSet = new Set<string>([floorUtcHour(start7dIso), floorUtcHour(start5hIso)]);
  if (obs7dIso !== null) edgeSet.add(floorUtcHour(obs7dIso));
  if (obs5hIso !== null) edgeSet.add(floorUtcHour(obs5hIso));
  const edgeHours = Array.from(edgeSet).sort();

  const obs7Cutoff = obs7dIso ?? '9999-12-31T23:59:59Z';
  const obs5Cutoff = obs5hIso ?? '9999-12-31T23:59:59Z';

  const rollupSql = buildQ1RollupsSql(edgeHours.length);
  const segmentSql = buildSegmentsByHoursSql(edgeHours.length);

  const [rollupRes, segRes] = await db.batch([
    db
      .prepare(rollupSql)
      .bind(
        start7dIso,
        start7dIso,
        obs7Cutoff,
        start7dIso,
        start7dIso,
        start7dIso,
        start7dIso,
        start7dIso,
        start5hIso,
        start5hIso,
        obs5Cutoff,
        start5hIso,
        start5hIso,
        start5hIso,
        start5hIso,
        start5hIso,
        groupId,
        poolId,
        minStartHour,
        ...edgeHours,
      ),
    db.prepare(segmentSql).bind(groupId, ...edgeHours),
  ]);

  const userMap = new Map<string, NanoDualUserBucket>();

  interface RollupRow {
    user_id: string;
    quota_nano_7d: number;
    api_nano_7d: number;
    quota_nano_after_7d_obs: number;
    input_tokens_7d: number;
    cache_read_tokens_7d: number;
    cache_creation_tokens_7d: number;
    output_tokens_7d: number;
    quota_nano_5h: number;
    api_nano_5h: number;
    quota_nano_after_5h_obs: number;
    input_tokens_5h: number;
    cache_read_tokens_5h: number;
    cache_creation_tokens_5h: number;
    output_tokens_5h: number;
  }

  for (const r of (rollupRes?.results ?? []) as RollupRow[]) {
    const u = getOrInitDualUser(userMap, r.user_id);
    u.quota_nano_7d += Number(r.quota_nano_7d ?? 0);
    u.api_nano_7d += Number(r.api_nano_7d ?? 0);
    u.quota_nano_after_7d_obs += Number(r.quota_nano_after_7d_obs ?? 0);
    u.tokens_7d.input_tokens += Number(r.input_tokens_7d ?? 0);
    u.tokens_7d.cache_read_tokens += Number(r.cache_read_tokens_7d ?? 0);
    u.tokens_7d.cache_creation_tokens += Number(r.cache_creation_tokens_7d ?? 0);
    u.tokens_7d.output_tokens += Number(r.output_tokens_7d ?? 0);

    u.quota_nano_5h += Number(r.quota_nano_5h ?? 0);
    u.api_nano_5h += Number(r.api_nano_5h ?? 0);
    u.quota_nano_after_5h_obs += Number(r.quota_nano_after_5h_obs ?? 0);
    u.tokens_5h.input_tokens += Number(r.input_tokens_5h ?? 0);
    u.tokens_5h.cache_read_tokens += Number(r.cache_read_tokens_5h ?? 0);
    u.tokens_5h.cache_creation_tokens += Number(r.cache_creation_tokens_5h ?? 0);
    u.tokens_5h.output_tokens += Number(r.output_tokens_5h ?? 0);
  }

  for (const seg of (segRes?.results ?? []) as Array<{ user_id: string; events_json: string }>) {
    const events = parseSegmentEvents(seg.events_json);
    for (const ev of events) {
      if (ev.p !== poolId || ev.ts < minStartIso) continue;
      const in7d = ev.ts >= start7dIso;
      const in5h = ev.ts >= start5hIso;
      if (!in7d && !in5h) continue;
      const u = getOrInitDualUser(userMap, seg.user_id);
      if (in7d) {
        u.quota_nano_7d += ev.qn;
        u.api_nano_7d += ev.an;
        if (obs7dIso !== null && ev.ts > obs7dIso) {
          u.quota_nano_after_7d_obs += ev.qn;
        }
        u.tokens_7d.input_tokens += ev.in;
        u.tokens_7d.cache_read_tokens += ev.cr;
        u.tokens_7d.cache_creation_tokens += ev.cc;
        u.tokens_7d.output_tokens += ev.out;
      }
      if (in5h) {
        u.quota_nano_5h += ev.qn;
        u.api_nano_5h += ev.an;
        if (obs5hIso !== null && ev.ts > obs5hIso) {
          u.quota_nano_after_5h_obs += ev.qn;
        }
        u.tokens_5h.input_tokens += ev.in;
        u.tokens_5h.cache_read_tokens += ev.cr;
        u.tokens_5h.cache_creation_tokens += ev.cc;
        u.tokens_5h.output_tokens += ev.out;
      }
    }
  }

  const out: DualWindowUserTotals[] = [];
  for (const u of userMap.values()) {
    out.push({
      user_id: u.user_id,
      quota_usd_7d: u.quota_nano_7d / NANO_PER_USD,
      api_usd_7d: u.api_nano_7d / NANO_PER_USD,
      quota_usd_after_7d_obs: u.quota_nano_after_7d_obs / NANO_PER_USD,
      tokens_7d: u.tokens_7d,
      quota_usd_5h: u.quota_nano_5h / NANO_PER_USD,
      api_usd_5h: u.api_nano_5h / NANO_PER_USD,
      quota_usd_after_5h_obs: u.quota_nano_after_5h_obs / NANO_PER_USD,
      tokens_5h: u.tokens_5h,
    });
  }
  return out;
}

function sumDualWindowQuota(
  [rollupRes, segRes]: D1Result<unknown>[],
  poolId: PoolId,
  minStartIso: string,
  start7dIso: string,
  start5hIso: string,
  endIso?: string,
): { quota_usd_7d: number; quota_usd_5h: number } {
  const row = rollupRes?.results?.[0] as
    | { quota_nano_7d?: number; quota_nano_5h?: number }
    | undefined;
  let nano7d = Number(row?.quota_nano_7d ?? 0);
  let nano5h = Number(row?.quota_nano_5h ?? 0);

  for (const seg of (segRes?.results ?? []) as Array<{ events_json: string }>) {
    for (const ev of parseSegmentEvents(seg.events_json)) {
      if (ev.p !== poolId || (endIso !== undefined && ev.ts > endIso) || ev.ts < minStartIso)
        continue;
      if (ev.ts >= start7dIso) nano7d += ev.qn;
      if (ev.ts >= start5hIso) nano5h += ev.qn;
    }
  }

  return {
    quota_usd_7d: nano7d / NANO_PER_USD,
    quota_usd_5h: nano5h / NANO_PER_USD,
  };
}

export async function queryUserDualWindowSum(
  db: D1Database,
  groupId: string,
  userId: string,
  poolId: PoolId,
  start7dIso: string,
  start5hIso: string,
): Promise<{ quota_usd_7d: number; quota_usd_5h: number }> {
  const minStartIso = start7dIso <= start5hIso ? start7dIso : start5hIso;
  const minStartHour = floorUtcHour(minStartIso);
  const edgeHours = Array.from(
    new Set([floorUtcHour(start7dIso), floorUtcHour(start5hIso)]),
  ).sort();

  const rollupSql = buildQ3RollupsUserSumSql(edgeHours.length);
  const segmentSql = buildUserSegmentsByHoursSql(edgeHours.length);

  const results = await db.batch([
    db
      .prepare(rollupSql)
      .bind(start7dIso, start5hIso, groupId, poolId, minStartHour, ...edgeHours, userId),
    db.prepare(segmentSql).bind(groupId, userId, ...edgeHours),
  ]);

  return sumDualWindowQuota(results, poolId, minStartIso, start7dIso, start5hIso);
}

export async function queryPoolDualWindowSum(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  start7dIso: string,
  start5hIso: string,
  endIso: string,
): Promise<{ quota_usd_7d: number; quota_usd_5h: number }> {
  const minStartIso = start7dIso <= start5hIso ? start7dIso : start5hIso;
  if (minStartIso > endIso) {
    return { quota_usd_7d: 0, quota_usd_5h: 0 };
  }
  const minStartHour = floorUtcHour(minStartIso);
  const endHour = floorUtcHour(endIso);
  const edgeHours = Array.from(
    new Set([floorUtcHour(start7dIso), floorUtcHour(start5hIso), endHour]),
  ).sort();

  const rollupSql = buildPoolDualWindowRollupsSql(edgeHours.length);
  const segmentSql = buildSegmentsByHoursSql(edgeHours.length);

  const results = await db.batch([
    db
      .prepare(rollupSql)
      .bind(start7dIso, start5hIso, groupId, poolId, minStartHour, endHour, ...edgeHours),
    db.prepare(segmentSql).bind(groupId, ...edgeHours),
  ]);

  return sumDualWindowQuota(results, poolId, minStartIso, start7dIso, start5hIso, endIso);
}

export interface CumulativePoolUsageResult {
  quota_usd: number;
  d1_calls: number;
}

/**
 * Single segmented/rollup cumulative usage query U(startIso..endIso) for calibration v3.
 * Reuses the same PK-indexed rollup interior + <=2 edge-hour segment unpack pattern used for `spent`.
 */
export async function queryCumulativePoolUsage(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  startIso: string,
  endIso: string,
  opts?: { startInclusive?: boolean },
): Promise<CumulativePoolUsageResult> {
  const startInclusive = opts?.startInclusive !== false;
  if (endIso < startIso || (!startInclusive && endIso <= startIso)) {
    return {
      quota_usd: 0,
      d1_calls: 0,
    };
  }

  const startHour = floorUtcHour(startIso);
  const endHour = floorUtcHour(endIso);
  const edgeHours = startHour === endHour ? [startHour] : [startHour, endHour];
  const hasInteriorSpan = nextUtcHour(startHour) < endHour;

  const stmts: D1PreparedStatement[] = [
    db.prepare(buildSegmentsByHoursSql(edgeHours.length)).bind(groupId, ...edgeHours),
  ];
  if (hasInteriorSpan) {
    stmts.push(
      db
        .prepare(buildCalibrationCumulativeRollupsSql(edgeHours.length))
        .bind(groupId, poolId, startHour, endHour, ...edgeHours),
    );
  }

  const batchRes = await db.batch(stmts);
  const segRows = (batchRes[0]?.results ?? []) as Array<{ user_id: string; events_json: string }>;

  let totalNano = 0;

  if (hasInteriorSpan && batchRes[1]?.results) {
    const r = batchRes[1].results[0] as { total_quota_nano?: number } | undefined;
    totalNano += Number(r?.total_quota_nano ?? 0);
  }

  for (const seg of segRows) {
    for (const ev of parseSegmentEvents(seg.events_json)) {
      if (ev.p !== poolId) continue;
      const afterStart = startInclusive ? ev.ts >= startIso : ev.ts > startIso;
      if (afterStart && ev.ts <= endIso) {
        totalNano += ev.qn;
      }
    }
  }

  return {
    quota_usd: totalNano / NANO_PER_USD,
    d1_calls: stmts.length,
  };
}

export interface CalibrationWindowUsageResult {
  /** Reported quota USD in `[cycleStartIso, trustStartIso]`. */
  u_pre_usd: number;
  /** Reported quota USD in `(trustStartIso, settledIso]` (0 when `settledIso === null`). */
  u_post_settled_usd: number;
  /** Reported quota USD in `(trustStartIso, receivedEndIso]`. */
  u_post_received_usd: number;
  d1_calls: number;
}

/**
 * Single-batch (<= 2 D1 queries) Calibration v3 usage query returning `U_pre`, `U_post` (settled),
 * and `U_post_received` simultaneously with exact second-level boundary precision and 0 SCAN.
 */
export async function queryCalibrationWindowUsage(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  opts: {
    cycleStartIso: string;
    trustStartIso: string;
    settledIso: string | null;
    receivedEndIso: string;
  },
): Promise<CalibrationWindowUsageResult> {
  const { cycleStartIso, trustStartIso, settledIso, receivedEndIso } = opts;
  const maxEndIso =
    settledIso !== null && settledIso > receivedEndIso ? settledIso : receivedEndIso;
  if (maxEndIso < cycleStartIso) {
    return {
      u_pre_usd: 0,
      u_post_settled_usd: 0,
      u_post_received_usd: 0,
      d1_calls: 0,
    };
  }

  const cycleStartHour = floorUtcHour(cycleStartIso);
  const trustStartHour = floorUtcHour(trustStartIso);
  const maxEndHour = floorUtcHour(maxEndIso);
  const settledHour = settledIso !== null ? floorUtcHour(settledIso) : null;
  const receivedEndHour = floorUtcHour(receivedEndIso);

  const edgeSet = new Set<string>([cycleStartHour, trustStartHour, receivedEndHour, maxEndHour]);
  if (settledHour !== null) edgeSet.add(settledHour);
  const edgeHours = Array.from(edgeSet).sort();

  const hasInteriorSpan = nextUtcHour(cycleStartHour) < maxEndHour;
  const stmts: D1PreparedStatement[] = [
    db.prepare(buildSegmentsByHoursSql(edgeHours.length)).bind(groupId, ...edgeHours),
  ];
  if (hasInteriorSpan) {
    // Interior hours are guaranteed NOT in edgeHours, so strict hour inequalities are exact.
    const settledUpperBound = settledHour ?? trustStartHour;
    stmts.push(
      db
        .prepare(buildCalibrationWindowRollupsSql(edgeHours.length))
        .bind(
          trustStartHour,
          trustStartHour,
          settledUpperBound,
          trustStartHour,
          receivedEndHour,
          groupId,
          poolId,
          cycleStartHour,
          maxEndHour,
          ...edgeHours,
        ),
    );
  }

  const batchRes = await db.batch(stmts);
  const segRows = (batchRes[0]?.results ?? []) as Array<{ events_json: string }>;

  let preNano = 0;
  let postSettledNano = 0;
  let postReceivedNano = 0;

  if (hasInteriorSpan && batchRes[1]?.results) {
    const r = batchRes[1].results[0] as
      | { pre_nano?: number; post_settled_nano?: number; post_received_nano?: number }
      | undefined;
    preNano += Number(r?.pre_nano ?? 0);
    if (settledIso !== null) {
      postSettledNano += Number(r?.post_settled_nano ?? 0);
    }
    postReceivedNano += Number(r?.post_received_nano ?? 0);
  }

  for (const seg of segRows) {
    for (const ev of parseSegmentEvents(seg.events_json)) {
      if (ev.p !== poolId || ev.ts < cycleStartIso || ev.ts > maxEndIso) continue;
      if (ev.ts <= trustStartIso) {
        preNano += ev.qn;
      } else {
        if (settledIso !== null && ev.ts <= settledIso) {
          postSettledNano += ev.qn;
        }
        if (ev.ts <= receivedEndIso) {
          postReceivedNano += ev.qn;
        }
      }
    }
  }

  return {
    u_pre_usd: preNano / NANO_PER_USD,
    u_post_settled_usd: postSettledNano / NANO_PER_USD,
    u_post_received_usd: postReceivedNano / NANO_PER_USD,
    d1_calls: stmts.length,
  };
}

export async function hasPoolUsageAfter(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  afterIso: string,
): Promise<boolean> {
  const afterHour = floorUtcHour(afterIso);
  const [rollupRes, segRes] = await db.batch([
    db.prepare(SQL_HAS_USAGE_AFTER_ROLLUPS).bind(groupId, poolId, afterHour),
    db.prepare(SQL_HAS_USAGE_AFTER_SEGMENTS).bind(groupId, afterHour),
  ]);

  if ((rollupRes?.results?.length ?? 0) > 0) return true;
  for (const seg of (segRes?.results ?? []) as Array<{ events_json: string }>) {
    for (const ev of parseSegmentEvents(seg.events_json)) {
      if (ev.p === poolId && ev.ts > afterIso) {
        return true;
      }
    }
  }
  return false;
}

export interface LatestPoolUsageResult {
  last_usage_iso: string | null;
  d1_calls: number;
}

/**
 * Find the exact latest event timestamp for `(groupId, poolId)` using 0-SCAN indexed queries:
 * 1. `MAX(bucket_hour)` on `usage_rollups` (O(1) PK prefix right-edge seek).
 * 2. If `max_hour` is older than `nowMs - quietGapMs - 1h`, every event in that hour is already
 *    guaranteed older than `nowMs - quietGapMs`, so we return `<hour>:59:59Z` without unpacking
 *    segments (1 D1 call total).
 * 3. Otherwise unpack that single bucket hour's segments (<= 2 D1 calls total) for second-level max ts.
 */
export async function queryLatestPoolUsageTs(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  opts?: { nowMs?: number; quietGapMs?: number },
): Promise<LatestPoolUsageResult> {
  const row = await db
    .prepare(SQL_LATEST_POOL_USAGE_HOUR)
    .bind(groupId, poolId)
    .first<{ max_hour: string | null }>();
  let d1Calls = 1;
  const maxHour = row?.max_hour ?? null;
  if (!maxHour) {
    return { last_usage_iso: null, d1_calls: d1Calls };
  }

  const maxHourMs = Date.parse(maxHour);
  if (
    opts?.nowMs !== undefined &&
    opts?.quietGapMs !== undefined &&
    Number.isFinite(maxHourMs) &&
    maxHourMs + 3_600_000 <= opts.nowMs - opts.quietGapMs
  ) {
    return {
      last_usage_iso: toUtcIso(maxHourMs + 3_599_000),
      d1_calls: d1Calls,
    };
  }

  const segRes = await db
    .prepare(SQL_HAS_USAGE_AFTER_SEGMENTS)
    .bind(groupId, maxHour)
    .all<{ events_json: string }>();
  d1Calls += 1;

  let maxTs: string | null = null;
  for (const seg of segRes.results ?? []) {
    for (const ev of parseSegmentEvents(seg.events_json)) {
      if (ev.p === poolId && (maxTs === null || ev.ts > maxTs)) {
        maxTs = ev.ts;
      }
    }
  }
  return {
    last_usage_iso: maxTs ?? maxHour,
    d1_calls: d1Calls,
  };
}

const CYCLE_DAY_MS = 86_400_000;

export interface BreakdownPoolQueryPlan {
  poolId: PoolId;
  cycleAnchorStartMs: number;
  startIso: string;
  endIso: string;
  endInclusive: boolean;
}

function resolveCycleDayIndex(tsMs: number, cycleAnchorStartMs: number): number {
  if (!Number.isFinite(tsMs) || !Number.isFinite(cycleAnchorStartMs)) return 1;
  const raw = Math.floor((tsMs - cycleAnchorStartMs) / CYCLE_DAY_MS) + 1;
  return Math.max(1, Math.min(7, raw));
}

function isWholeCycleDayHour(hourMs: number, cycleAnchorStartMs: number): boolean {
  if (!Number.isFinite(hourMs) || !Number.isFinite(cycleAnchorStartMs)) return false;
  const d0 = Math.floor((hourMs - cycleAnchorStartMs) / CYCLE_DAY_MS);
  const d1 = Math.floor((hourMs + 3_599_999 - cycleAnchorStartMs) / CYCLE_DAY_MS);
  return d0 === d1;
}

export async function queryBreakdownWindow(
  db: D1Database,
  groupId: string,
  poolPlans: BreakdownPoolQueryPlan[],
  opts?: { includeDaily?: boolean },
): Promise<{ items: BreakdownItem[]; daily: CycleDayTrendItem[] }> {
  const includeDaily = opts?.includeDaily !== false;

  interface PoolPlanComputed {
    poolId: PoolId;
    cycleAnchorStartMs: number;
    startIso: string;
    endIso: string;
    endInclusive: boolean;
    split: HourRangeSplit;
    crossDayFullHours: string[];
    hasRemainingFullHours: boolean;
    unpackHours: Set<string>;
  }

  const allSegmentHoursNeeded = new Set<string>();

  const plans: PoolPlanComputed[] = poolPlans.map(
    ({ poolId, cycleAnchorStartMs, startIso, endIso, endInclusive }) => {
      const split = splitTimeRangeByHour({
        startIso,
        startInclusive: true,
        endIso,
        endInclusive,
      });
      const unpackHours = new Set<string>();
      const crossDayFullHours: string[] = [];
      let fullHourTotal = 0;

      if (!split.empty) {
        for (const h of split.edgeHours) {
          unpackHours.add(h);
          allSegmentHoursNeeded.add(h);
        }
        if (split.hasFullHours && split.fullEndHourExclusive !== null) {
          let curMs = Date.parse(split.fullStartHour);
          const endMs = Date.parse(split.fullEndHourExclusive);
          while (Number.isFinite(curMs) && curMs < endMs) {
            fullHourTotal += 1;
            if (includeDaily && !isWholeCycleDayHour(curMs, cycleAnchorStartMs)) {
              const h = toUtcIso(curMs);
              crossDayFullHours.push(h);
              unpackHours.add(h);
              allSegmentHoursNeeded.add(h);
            }
            curMs += 3600_000;
          }
        }
      }

      return {
        poolId,
        cycleAnchorStartMs,
        startIso,
        endIso,
        endInclusive,
        split,
        crossDayFullHours,
        hasRemainingFullHours:
          !split.empty &&
          split.hasFullHours &&
          split.fullEndHourExclusive !== null &&
          crossDayFullHours.length < fullHourTotal,
        unpackHours,
      };
    },
  );

  // Single-snapshot DB.batch() read covering BOTH interior rollups AND edge/cross-day segments
  const batchStmts: D1PreparedStatement[] = [];
  const planStmtMeta: Array<{
    poolId: PoolId;
    itemsIdx: number | null;
    dailyIdx: number | null;
  }> = [];

  for (const p of plans) {
    if (!p.hasRemainingFullHours || p.split.fullEndHourExclusive === null) {
      planStmtMeta.push({ poolId: p.poolId, itemsIdx: null, dailyIdx: null });
      continue;
    }
    const itemsIdx = batchStmts.length;
    batchStmts.push(
      db
        .prepare(buildQ2RollupsItemsSql(p.crossDayFullHours.length))
        .bind(
          groupId,
          p.poolId,
          p.split.fullStartHour,
          p.split.fullEndHourExclusive,
          ...p.crossDayFullHours,
        ),
    );
    let dailyIdx: number | null = null;
    if (includeDaily) {
      dailyIdx = batchStmts.length;
      batchStmts.push(
        db
          .prepare(buildQ2RollupsDailySql(p.crossDayFullHours.length))
          .bind(
            groupId,
            p.poolId,
            p.split.fullStartHour,
            p.split.fullEndHourExclusive,
            ...p.crossDayFullHours,
          ),
      );
    }
    planStmtMeta.push({ poolId: p.poolId, itemsIdx, dailyIdx });
  }

  const segStmtStartIdx = batchStmts.length;
  if (allSegmentHoursNeeded.size > 0) {
    const hours = Array.from(allSegmentHoursNeeded).sort();
    for (let i = 0; i < hours.length; i += SEGMENT_PRE_READ_HOUR_CHUNK) {
      const chunk = hours.slice(i, i + SEGMENT_PRE_READ_HOUR_CHUNK);
      batchStmts.push(db.prepare(buildSegmentsByHoursSql(chunk.length)).bind(groupId, ...chunk));
    }
  }

  const batchResults = batchStmts.length > 0 ? await db.batch(batchStmts) : [];

  interface ItemNanoAcc {
    user_id: string;
    pool_id: PoolId;
    client_app: ClientApp;
    model: string;
    step_count: number;
    input_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    output_tokens: number;
    api_nano_usd: number;
    quota_nano_usd: number;
    unpriced_count: number;
  }

  interface DailyNanoAcc {
    day_index: number;
    user_id: string;
    api_nano_usd: number;
    quota_nano_usd: number;
    total_tokens: number;
  }

  const itemMap = new Map<string, ItemNanoAcc>();
  const dailyMapByPool: Record<PoolId, Map<string, DailyNanoAcc>> = {
    gemini: new Map(),
    '3p': new Map(),
  };

  const addItemAcc = (
    poolId: PoolId,
    userId: string,
    clientApp: ClientApp,
    model: string,
    delta: Omit<ItemNanoAcc, 'user_id' | 'pool_id' | 'client_app' | 'model'>,
  ) => {
    const key = `${poolId}\0${userId}\0${clientApp}\0${model}`;
    let cur = itemMap.get(key);
    if (!cur) {
      cur = {
        user_id: userId,
        pool_id: poolId,
        client_app: clientApp,
        model,
        step_count: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 0,
        api_nano_usd: 0,
        quota_nano_usd: 0,
        unpriced_count: 0,
      };
      itemMap.set(key, cur);
    }
    cur.step_count += delta.step_count;
    cur.input_tokens += delta.input_tokens;
    cur.cache_read_tokens += delta.cache_read_tokens;
    cur.cache_creation_tokens += delta.cache_creation_tokens;
    cur.output_tokens += delta.output_tokens;
    cur.api_nano_usd += delta.api_nano_usd;
    cur.quota_nano_usd += delta.quota_nano_usd;
    cur.unpriced_count += delta.unpriced_count;
  };

  const addDailyAcc = (
    poolId: PoolId,
    dayIndex: number,
    userId: string,
    apiNano: number,
    quotaNano: number,
    totalTokens: number,
  ) => {
    const map = dailyMapByPool[poolId];
    const key = `${dayIndex}\0${userId}`;
    let cur = map.get(key);
    if (!cur) {
      cur = {
        day_index: dayIndex,
        user_id: userId,
        api_nano_usd: 0,
        quota_nano_usd: 0,
        total_tokens: 0,
      };
      map.set(key, cur);
    }
    cur.api_nano_usd += apiNano;
    cur.quota_nano_usd += quotaNano;
    cur.total_tokens += totalTokens;
  };

  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i]!;
    const meta = planStmtMeta[i]!;

    if (meta.itemsIdx !== null) {
      const rows = (batchResults[meta.itemsIdx]?.results ?? []) as Array<{
        user_id: string;
        client_app: ClientApp;
        model: string;
        step_count: number;
        input_tokens: number;
        cache_read_tokens: number;
        cache_creation_tokens: number;
        output_tokens: number;
        api_nano_usd: number;
        quota_nano_usd: number;
        unpriced_count: number;
      }>;
      for (const r of rows) {
        addItemAcc(plan.poolId, r.user_id, r.client_app, r.model, {
          step_count: Number(r.step_count),
          input_tokens: Number(r.input_tokens),
          cache_read_tokens: Number(r.cache_read_tokens),
          cache_creation_tokens: Number(r.cache_creation_tokens),
          output_tokens: Number(r.output_tokens),
          api_nano_usd: Number(r.api_nano_usd),
          quota_nano_usd: Number(r.quota_nano_usd),
          unpriced_count: Number(r.unpriced_count),
        });
      }
    }

    if (meta.dailyIdx !== null) {
      const rows = (batchResults[meta.dailyIdx]?.results ?? []) as Array<{
        bucket_hour: string;
        user_id: string;
        api_nano_usd: number;
        quota_nano_usd: number;
        total_tokens: number;
      }>;
      for (const r of rows) {
        const dayIndex = resolveCycleDayIndex(Date.parse(r.bucket_hour), plan.cycleAnchorStartMs);
        addDailyAcc(
          plan.poolId,
          dayIndex,
          r.user_id,
          Number(r.api_nano_usd),
          Number(r.quota_nano_usd),
          Number(r.total_tokens),
        );
      }
    }
  }

  const planByPool = new Map<PoolId, PoolPlanComputed>(plans.map((p) => [p.poolId, p]));

  if (allSegmentHoursNeeded.size > 0) {
    for (let sIdx = segStmtStartIdx; sIdx < batchResults.length; sIdx++) {
      for (const seg of (batchResults[sIdx]?.results ?? []) as Array<{
        bucket_hour: string;
        user_id: string;
        events_json: string;
      }>) {
        for (const ev of parseSegmentEvents(seg.events_json)) {
          const poolPlan = planByPool.get(ev.p);
          if (!poolPlan || poolPlan.split.empty) continue;
          if (!poolPlan.unpackHours.has(seg.bucket_hour)) continue;
          if (ev.ts < poolPlan.startIso) continue;
          if (poolPlan.endInclusive ? ev.ts > poolPlan.endIso : ev.ts >= poolPlan.endIso) continue;

          addItemAcc(ev.p, seg.user_id, ev.app, ev.m, {
            step_count: 1,
            input_tokens: ev.in,
            cache_read_tokens: ev.cr,
            cache_creation_tokens: ev.cc,
            output_tokens: ev.out,
            api_nano_usd: ev.an,
            quota_nano_usd: ev.qn,
            unpriced_count: ev.u === 1 ? 1 : 0,
          });

          if (includeDaily) {
            const dayIndex = resolveCycleDayIndex(Date.parse(ev.ts), poolPlan.cycleAnchorStartMs);
            addDailyAcc(ev.p, dayIndex, seg.user_id, ev.an, ev.qn, ev.in + ev.cr + ev.cc + ev.out);
          }
        }
      }
    }
  }

  const items: BreakdownItem[] = [];
  for (const acc of itemMap.values()) {
    items.push({
      user_id: acc.user_id,
      pool_id: acc.pool_id,
      client_app: acc.client_app,
      model: acc.model,
      step_count: acc.step_count,
      input_tokens: acc.input_tokens,
      cache_read_tokens: acc.cache_read_tokens,
      cache_creation_tokens: acc.cache_creation_tokens,
      output_tokens: acc.output_tokens,
      api_usd: round2(acc.api_nano_usd / NANO_PER_USD),
      quota_usd: round2(acc.quota_nano_usd / NANO_PER_USD),
      unpriced_count: acc.unpriced_count,
    });
  }

  const daily: CycleDayTrendItem[] = [];
  if (includeDaily) {
    for (const poolId of ['gemini', '3p'] as const) {
      const poolPlan = planByPool.get(poolId);
      if (!poolPlan) continue;
      for (const agg of dailyMapByPool[poolId].values()) {
        const slotStartMs = poolPlan.cycleAnchorStartMs + (agg.day_index - 1) * CYCLE_DAY_MS;
        const slotEndMs = slotStartMs + CYCLE_DAY_MS;
        daily.push({
          day_index: agg.day_index,
          slot_start: toUtcIso(slotStartMs),
          slot_end: toUtcIso(slotEndMs),
          pool_id: poolId,
          user_id: agg.user_id,
          api_usd: round2(agg.api_nano_usd / NANO_PER_USD),
          quota_usd: round2(agg.quota_nano_usd / NANO_PER_USD),
          total_tokens: agg.total_tokens,
        });
      }
    }

    daily.sort((a, b) =>
      a.day_index !== b.day_index
        ? a.day_index - b.day_index
        : a.pool_id !== b.pool_id
          ? a.pool_id.localeCompare(b.pool_id)
          : a.user_id.localeCompare(b.user_id),
    );
  }

  return { items, daily };
}

export interface RecentEventRaw {
  event_id: string;
  event_ts: string;
  user_id: string;
  device_id: string;
  os: DeviceOS;
  model: string;
  pool_id: PoolId;
  client_app: ClientApp;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  api_nano_usd: number;
  quota_nano_usd: number;
  quota_multiplier: number;
}

export interface RecentEventsCursorPos {
  bucket_hour: string;
  event_ts: string;
  event_id: string;
}

export interface RecentEventPoolBound {
  startIso: string;
  endIso: string;
  endInclusive: boolean;
}

export interface QueryRecentEventsParams {
  groupId: string;
  windowStartIso: string;
  effectiveEndIso: string;
  endInclusive?: boolean;
  poolBounds?: Record<PoolId, RecentEventPoolBound>;
  userId: string | null;
  poolId: PoolId | null;
  limit: number;
  cursor: RecentEventsCursorPos | null;
}

interface SegmentRecentRow {
  bucket_hour: string;
  batch_id: string;
  user_id: string;
  device_id: string;
  os: DeviceOS;
  min_ts: string;
  max_ts: string;
  events_json: string;
}

async function drainPendingHourSegments(params: {
  db: D1Database;
  groupId: string;
  userId: string | null;
  pendingHour: string;
  initialBatchCursor: string;
  pendingSegments: SegmentRecentRow[];
  queryCount: number;
}): Promise<{ completed: boolean; queryCount: number; drainedCount: number }> {
  const { db, groupId, userId, pendingHour, pendingSegments } = params;
  let { queryCount } = params;
  let hourBatchCursor = params.initialBatchCursor;
  let drainedCount = 0;

  while (queryCount < RECENT_EVENTS_MAX_QUERIES) {
    const hourSql =
      userId !== null ? SQL_RECENT_SEGMENTS_USER_HOUR_NEXT : SQL_RECENT_SEGMENTS_GROUP_HOUR_NEXT;
    const hourBinds =
      userId !== null
        ? [groupId, userId, pendingHour, hourBatchCursor, RECENT_EVENTS_HOUR_DRAIN_BATCH_SIZE]
        : [groupId, pendingHour, hourBatchCursor, RECENT_EVENTS_HOUR_DRAIN_BATCH_SIZE];

    queryCount += 1;
    const hourRes = await db
      .prepare(hourSql)
      .bind(...hourBinds)
      .all<SegmentRecentRow>();
    const hourRows = hourRes.results ?? [];
    drainedCount += hourRows.length;
    for (const seg of hourRows) {
      pendingSegments.push(seg);
    }
    if (hourRows.length < RECENT_EVENTS_HOUR_DRAIN_BATCH_SIZE) {
      return { completed: true, queryCount, drainedCount };
    }
    hourBatchCursor = hourRows[hourRows.length - 1]!.batch_id;
  }

  return { completed: false, queryCount, drainedCount };
}

export async function queryRecentEvents(
  db: D1Database,
  params: QueryRecentEventsParams,
): Promise<{
  events: RecentEventRaw[];
  hasMore: boolean;
  nextCursor: RecentEventsCursorPos | null;
}> {
  const {
    groupId,
    windowStartIso,
    effectiveEndIso,
    endInclusive = true,
    poolBounds,
    userId,
    poolId,
    limit,
    cursor,
  } = params;
  const strictEnd = cursor === null && !endInclusive;
  const startHour = floorUtcHour(windowStartIso);
  const isContinuationCursor = cursor !== null && cursor.event_id === '';
  const endHour = cursor
    ? isContinuationCursor
      ? shiftUtcHour(cursor.bucket_hour, -1)
      : cursor.bucket_hour
    : strictEnd && isExactUtcHour(effectiveEndIso)
      ? shiftUtcHour(floorUtcHour(effectiveEndIso), -1)
      : floorUtcHour(effectiveEndIso);

  if (startHour > endHour) {
    return { events: [], hasMore: false, nextCursor: null };
  }

  const collected: RecentEventRaw[] = [];
  let pendingHour: string | null = null;
  let pendingSegments: SegmentRecentRow[] = [];
  let lastCompletedHour = null as string | null;
  let scanned = 0;
  let queryCount = 0;
  let lastSeen: { bucket_hour: string; batch_id: string } | null = null;
  let exhausted = false;

  const flushPendingHour = (markCompleted: boolean) => {
    if (pendingSegments.length === 0) return;
    const completedHour = pendingHour;
    const hourEvents: RecentEventRaw[] = [];
    for (const seg of pendingSegments) {
      if (
        (strictEnd ? seg.min_ts >= effectiveEndIso : seg.min_ts > effectiveEndIso) ||
        seg.max_ts < windowStartIso
      ) {
        continue;
      }
      for (const ev of parseSegmentEvents(seg.events_json)) {
        if (
          ev.ts < windowStartIso ||
          (strictEnd ? ev.ts >= effectiveEndIso : ev.ts > effectiveEndIso)
        ) {
          continue;
        }
        if (poolId !== null && ev.p !== poolId) continue;
        if (poolBounds) {
          const b = poolBounds[ev.p];
          if (ev.ts < b.startIso || (b.endInclusive ? ev.ts > b.endIso : ev.ts >= b.endIso)) {
            continue;
          }
        }
        if (
          cursor !== null &&
          cursor.event_id !== '' &&
          !(ev.ts < cursor.event_ts || (ev.ts === cursor.event_ts && ev.id < cursor.event_id))
        ) {
          continue;
        }
        hourEvents.push({
          event_id: ev.id,
          event_ts: ev.ts,
          user_id: seg.user_id,
          device_id: seg.device_id,
          os: seg.os,
          model: ev.m,
          pool_id: ev.p,
          client_app: ev.app,
          input_tokens: ev.in,
          cache_read_tokens: ev.cr,
          cache_creation_tokens: ev.cc,
          output_tokens: ev.out,
          api_nano_usd: ev.an,
          quota_nano_usd: ev.qn,
          quota_multiplier: ev.qm,
        });
      }
    }
    hourEvents.sort((a, b) =>
      a.event_ts === b.event_ts
        ? b.event_id.localeCompare(a.event_id)
        : b.event_ts.localeCompare(a.event_ts),
    );
    const need = limit + 1 - collected.length;
    if (need > 0) {
      const take = Math.min(need, hourEvents.length);
      for (let i = 0; i < take; i++) {
        collected.push(hourEvents[i]!);
      }
    }
    if (markCompleted && completedHour !== null) {
      lastCompletedHour = completedHour;
    }
    pendingSegments = [];
    pendingHour = null;
  };

  if (poolId !== null) {
    let hoursUpperBound = endHour;
    let moreActiveHourPages = true;
    let abortedMidHour = false;

    while (
      moreActiveHourPages &&
      !abortedMidHour &&
      scanned < RECENT_EVENTS_SCAN_BUDGET &&
      collected.length < limit + 1 &&
      queryCount < RECENT_EVENTS_MAX_QUERIES &&
      startHour <= hoursUpperBound
    ) {
      const hoursSql = userId !== null ? SQL_RECENT_POOL_USER_HOURS : SQL_RECENT_POOL_HOURS;
      const hoursBinds =
        userId !== null
          ? [groupId, poolId, startHour, hoursUpperBound, userId, RECENT_EVENTS_ACTIVE_HOURS_LIMIT]
          : [groupId, poolId, startHour, hoursUpperBound, RECENT_EVENTS_ACTIVE_HOURS_LIMIT];

      queryCount += 1;
      const hoursRes = await db
        .prepare(hoursSql)
        .bind(...hoursBinds)
        .all<{ bucket_hour: string }>();
      const activeHours = (hoursRes.results ?? []).map((r) => r.bucket_hour);

      if (activeHours.length === 0) {
        exhausted = true;
        break;
      }

      moreActiveHourPages = activeHours.length === RECENT_EVENTS_ACTIVE_HOURS_LIMIT;
      hoursUpperBound = shiftUtcHour(activeHours[activeHours.length - 1]!, -1);

      let hourIdx = 0;
      while (
        hourIdx < activeHours.length &&
        scanned < RECENT_EVENTS_SCAN_BUDGET &&
        collected.length < limit + 1 &&
        queryCount < RECENT_EVENTS_MAX_QUERIES
      ) {
        const chunkHours = activeHours.slice(hourIdx, hourIdx + RECENT_EVENTS_POOL_HOUR_CHUNK);
        const fetchLimit = Math.min(RECENT_EVENTS_BATCH_SIZE, RECENT_EVENTS_SCAN_BUDGET - scanned);

        const segSql =
          userId !== null
            ? buildRecentSegmentsUserByHoursSql(chunkHours.length)
            : buildRecentSegmentsGroupByHoursSql(chunkHours.length);
        const segBinds =
          userId !== null
            ? [groupId, userId, ...chunkHours, fetchLimit]
            : [groupId, ...chunkHours, fetchLimit];

        queryCount += 1;
        const segRes = await db
          .prepare(segSql)
          .bind(...segBinds)
          .all<SegmentRecentRow>();
        const rows = segRes.results ?? [];

        if (rows.length === 0) {
          hourIdx += chunkHours.length;
          continue;
        }

        scanned += rows.length;
        const tail = rows[rows.length - 1]!;
        let reachedLimit = false;

        for (const seg of rows) {
          if (pendingHour === null) {
            pendingHour = seg.bucket_hour;
          } else if (seg.bucket_hour !== pendingHour) {
            flushPendingHour(true);
            if (collected.length >= limit + 1) {
              reachedLimit = true;
              break;
            }
            pendingHour = seg.bucket_hour;
          }
          pendingSegments.push(seg);
        }

        if (reachedLimit) {
          pendingSegments = [];
          pendingHour = null;
          break;
        }

        if (rows.length < fetchLimit) {
          flushPendingHour(true);
          hourIdx += chunkHours.length;
          continue;
        }

        // rows.length === fetchLimit: drain pendingHour (= tail.bucket_hour) completely so cursor semantics remain exact
        const drain = await drainPendingHourSegments({
          db,
          groupId,
          userId,
          pendingHour: pendingHour!,
          initialBatchCursor: tail.batch_id,
          pendingSegments,
          queryCount,
        });
        queryCount = drain.queryCount;
        scanned += drain.drainedCount;

        if (drain.completed) {
          flushPendingHour(true);
          const tailRelIdx = chunkHours.indexOf(tail.bucket_hour);
          hourIdx += tailRelIdx >= 0 ? tailRelIdx + 1 : chunkHours.length;
        } else {
          pendingSegments = [];
          pendingHour = null;
          abortedMidHour = true;
          if (collected.length === 0 && lastCompletedHour === null) {
            throw new RecentEventsBudgetError(
              'Recent events scan budget exhausted before completing the first hour',
            );
          }
          break;
        }
      }

      if (
        !abortedMidHour &&
        hourIdx >= activeHours.length &&
        (!moreActiveHourPages || startHour > hoursUpperBound) &&
        collected.length < limit + 1
      ) {
        exhausted = true;
      }
    }
  } else {
    while (
      scanned < RECENT_EVENTS_SCAN_BUDGET &&
      collected.length < limit + 1 &&
      queryCount < RECENT_EVENTS_MAX_QUERIES
    ) {
      const fetchLimit = Math.min(RECENT_EVENTS_BATCH_SIZE, RECENT_EVENTS_SCAN_BUDGET - scanned);

      let sql: string;
      let binds: unknown[];
      if (userId !== null) {
        if (lastSeen === null) {
          sql = SQL_RECENT_SEGMENTS_USER_FIRST;
          binds = [groupId, userId, startHour, endHour, fetchLimit];
        } else {
          sql = SQL_RECENT_SEGMENTS_USER_NEXT;
          binds = [groupId, userId, startHour, lastSeen.bucket_hour, lastSeen.batch_id, fetchLimit];
        }
      } else if (lastSeen === null) {
        sql = SQL_RECENT_SEGMENTS_GROUP_FIRST;
        binds = [groupId, startHour, endHour, fetchLimit];
      } else {
        sql = SQL_RECENT_SEGMENTS_GROUP_NEXT;
        binds = [groupId, startHour, lastSeen.bucket_hour, lastSeen.batch_id, fetchLimit];
      }

      queryCount += 1;
      const res = await db
        .prepare(sql)
        .bind(...binds)
        .all<SegmentRecentRow>();
      const rows = res.results ?? [];

      if (rows.length === 0) {
        flushPendingHour(true);
        exhausted = true;
        break;
      }

      scanned += rows.length;
      const tail = rows[rows.length - 1]!;
      lastSeen = { bucket_hour: tail.bucket_hour, batch_id: tail.batch_id };

      for (const seg of rows) {
        if (pendingHour === null) {
          pendingHour = seg.bucket_hour;
        } else if (seg.bucket_hour !== pendingHour) {
          flushPendingHour(true);
          pendingHour = seg.bucket_hour;
        }
        pendingSegments.push(seg);
      }

      if (rows.length < fetchLimit) {
        flushPendingHour(true);
        exhausted = true;
        break;
      }
    }

    // Never flush a partial bucket_hour to produce a cursor: finish draining pendingHour ONLY
    if (!exhausted && collected.length < limit + 1 && pendingHour !== null && lastSeen !== null) {
      const drain = await drainPendingHourSegments({
        db,
        groupId,
        userId,
        pendingHour,
        initialBatchCursor: lastSeen.batch_id,
        pendingSegments,
        queryCount,
      });
      queryCount = drain.queryCount;

      const drainingHour = pendingHour;
      if (drain.completed) {
        flushPendingHour(true);
        if (drainingHour <= startHour) {
          exhausted = true;
        }
      } else {
        // Never emit an event cursor or false exhaustion from a partially-scanned hour
        pendingSegments = [];
        pendingHour = null;
        if (collected.length === 0 && lastCompletedHour === null) {
          throw new RecentEventsBudgetError(
            'Recent events scan budget exhausted before completing the first hour',
          );
        }
      }
    }
  }

  if (collected.length > limit) {
    const events = collected.slice(0, limit);
    const last = events[events.length - 1]!;
    return {
      events,
      hasMore: true,
      nextCursor: {
        bucket_hour: floorUtcHour(last.event_ts),
        event_ts: last.event_ts,
        event_id: last.event_id,
      },
    };
  }

  if (!exhausted && lastCompletedHour !== null && lastCompletedHour > startHour) {
    return {
      events: collected,
      hasMore: true,
      nextCursor: {
        bucket_hour: lastCompletedHour,
        event_ts: lastCompletedHour,
        event_id: '',
      },
    };
  }

  return {
    events: collected,
    hasMore: false,
    nextCursor: null,
  };
}
