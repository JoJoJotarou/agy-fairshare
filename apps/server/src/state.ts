import {
  computeGapBreakdown,
  computeGroupReadyAt,
  deserializeCalV4State,
  type CalV4State,
} from './calEstimator.js';
import type { CapCycleDbRow } from './calibration.js';
import {
  buildCalendar7dTimeline,
  buildPool7dCycleTimeline,
  computePool7dSynthesisThreshold,
  CYCLE_DURATION_MS,
  CYCLE_DURATION_SECONDS,
  CYCLE_HISTORY_7D_KEY,
  parsePool7dCycleLedger,
  pickPrimaryPoolTimeline,
  SYNTHETIC_USAGE_TOLERANCE_MS,
  type Pool7dCycleTimeline,
  type ResolvedPoolCycleSlot,
} from './cycleHistory.js';
import {
  SQL_CAP_CYCLES_LATEST_ONE,
  SQL_CONFIG_KV_CAL4_ALL,
  SQL_CONFIG_KV_INVALIDATE_ALL_CACHES,
  SQL_CONFIG_KV_INVALIDATE_STATE_AND_7D,
  SQL_CONFIG_KV_KEY_AND_STATE_VERSION,
  SQL_CONFIG_KV_STATE_AND_VERSION,
  SQL_EARLIEST_POOL_USAGE_HOUR,
  SQL_HAS_USAGE_AFTER_SEGMENTS,
  SQL_Q7_ACTIVE_DEVICES_HEALTH,
  SQL_Q9_CONFIG_KV_GET,
} from './db/queries.js';
import {
  createDefaultGroupConfig,
  DEFAULT_MODEL_RATES,
  MAX_BREAKDOWN_HISTORY_CYCLES,
  normalizePlanTier,
  parseUtcMs,
  POOLS,
  round2,
  roundPositiveCapUsd,
  SCHEMA_VERSION,
  TIER_PRESETS,
  toUtcIso,
  WINDOWS,
} from './defaults.js';
import {
  computeWindowEffectiveTiming,
  conserveRoundAllocations,
  dualWindowAllocate,
  formatAdvisoryMarkdown,
  mostSevereStatus,
} from './fairness.js';
import { materializeEffectiveModelRates } from './pricing.js';
import {
  type BreakdownPoolQueryPlan,
  parseSegmentEvents,
  queryBreakdownWindow,
  queryCalibrationWindowUsage,
  queryDualWindowPoolTotals,
} from './storage/usageStore.js';
import type {
  BreakdownComparison,
  BreakdownMode,
  BreakdownPoolCycleMeta,
  BreakdownResponse,
  GroupConfig,
  GroupRow,
  LocalStateCache,
  MemberDbRow,
  MemberOnline,
  ModelRates,
  PlanTier,
  PoolId,
  PoolSnapshot,
  QuotaWindowRecord,
  RemainingSeriesPoint,
  TokenStats,
  UpstreamPriceCatalog,
  WindowSnapshot,
} from './types.js';
import { getUpstreamPriceCatalog } from './upstreamPrices.js';

export const STATE_CACHE_ADMIN_LOOKUP_VERSION = 6;

function extractRecentRemainingSeries(
  calState: CalV4State | undefined,
  timing: ReturnType<typeof computeWindowEffectiveTiming>,
): RemainingSeriesPoint[] | undefined {
  if (!calState || !timing.activeWindow || !timing.resetAtIso) return undefined;
  const ring = calState.median_ring;
  if (!Array.isArray(ring) || ring.length < 2) return undefined;
  if (calState.cycle_end_at) {
    const calEndMs = parseUtcMs(calState.cycle_end_at);
    const resetMs = parseUtcMs(timing.resetAtIso);
    if (
      Number.isFinite(calEndMs) &&
      Number.isFinite(resetMs) &&
      Math.abs(calEndMs - resetMs) > 60_000
    ) {
      return undefined;
    }
  }
  const cycleStartMs = calState.cycle_start_at ? parseUtcMs(calState.cycle_start_at) : null;
  const pts = ring
    .filter(
      (p) =>
        Number.isFinite(p.observed_at_ms) &&
        Number.isFinite(p.remaining_pct) &&
        (cycleStartMs === null ||
          !Number.isFinite(cycleStartMs) ||
          p.observed_at_ms >= cycleStartMs - 60_000),
    )
    .slice()
    .sort((a, b) => a.observed_at_ms - b.observed_at_ms)
    .map((p) => ({
      at: toUtcIso(p.observed_at_ms),
      pct: round2(Math.max(0, Math.min(100, p.remaining_pct))),
    }));
  return pts.length >= 2 ? pts : undefined;
}

export interface CachedGroupState {
  schema_version: string;
  group_id: string;
  group_name: string;
  state_version: number;
  computed_at: string;
  valid_until: string;
  members_online: MemberOnline[];
  admin_user_id?: string | null;
  admin_lookup_version?: number;
  member_emails?: Record<string, string | null>;
  per_user: Record<
    string,
    {
      status: LocalStateCache['status'];
      advisory_markdown: string;
      pools: Record<PoolId, PoolSnapshot>;
    }
  >;
}

export async function getConfigKv<T>(
  db: D1Database,
  groupId: string,
  key: string,
): Promise<{ value: T; updated_at: string } | null> {
  const row = await db
    .prepare(SQL_Q9_CONFIG_KV_GET)
    .bind(groupId, key)
    .first<{ value_json: string; updated_at: string }>();
  if (!row) return null;
  try {
    return { value: JSON.parse(row.value_json) as T, updated_at: row.updated_at };
  } catch {
    return null;
  }
}

export async function getGroupConfig(
  db: D1Database,
  groupId: string,
  groupRow?: { name: string; plan_tier: string } | null,
): Promise<GroupConfig> {
  const normalizedGroupTier = normalizePlanTier(groupRow?.plan_tier);
  const defaults = createDefaultGroupConfig(
    groupRow?.name ?? groupId,
    normalizedGroupTier,
    groupId,
  );
  const kv = await getConfigKv<Record<string, unknown>>(db, groupId, 'group_config');
  if (!kv) return defaults;

  const raw = kv.value as Partial<GroupConfig> & { plan_tier?: unknown };
  const rawFairness = raw.fairness as Partial<GroupConfig['fairness']> | undefined;
  return {
    schema_version:
      typeof raw.schema_version === 'string' ? raw.schema_version : defaults.schema_version,
    group_name: typeof raw.group_name === 'string' ? raw.group_name : defaults.group_name,
    plan_tier: normalizePlanTier(raw.plan_tier ?? normalizedGroupTier),
    share_mode:
      raw.share_mode === 'custom' || raw.share_mode === 'equal'
        ? raw.share_mode
        : defaults.share_mode,
    fairness: {
      tail_7d_enabled: Boolean(rawFairness?.tail_7d_enabled),
      tail_7d_hours:
        typeof rawFairness?.tail_7d_hours === 'number'
          ? rawFairness.tail_7d_hours
          : defaults.fairness.tail_7d_hours,
      ...(Array.isArray(rawFairness?.pool_low_thresholds_pct)
        ? { pool_low_thresholds_pct: rawFairness.pool_low_thresholds_pct }
        : {}),
      ...(typeof rawFairness?.pool_low_pct === 'number'
        ? { pool_low_pct: rawFairness.pool_low_pct }
        : {}),
      warn_pct:
        typeof rawFairness?.warn_pct === 'number'
          ? rawFairness.warn_pct
          : defaults.fairness.warn_pct,
      near_limit_pct:
        typeof rawFairness?.near_limit_pct === 'number'
          ? rawFairness.near_limit_pct
          : defaults.fairness.near_limit_pct,
      overspend_step_pct:
        typeof rawFairness?.overspend_step_pct === 'number'
          ? rawFairness.overspend_step_pct
          : defaults.fairness.overspend_step_pct,
      overspend_repeat_minutes:
        typeof rawFairness?.overspend_repeat_minutes === 'number'
          ? rawFairness.overspend_repeat_minutes
          : defaults.fairness.overspend_repeat_minutes,
      state_cache_seconds:
        typeof rawFairness?.state_cache_seconds === 'number'
          ? rawFairness.state_cache_seconds
          : defaults.fairness.state_cache_seconds,
    },
    retention_days:
      typeof raw.retention_days === 'number' ? raw.retention_days : defaults.retention_days,
    notifiers: {
      ...defaults.notifiers,
      ...raw.notifiers,
    },
  };
}

export async function getGlobalModelRates(db: D1Database): Promise<ModelRates> {
  try {
    const row = await db
      .prepare(`SELECT value_json FROM global_kv WHERE key = 'model_rates'`)
      .first<{ value_json: string }>();
    if (row?.value_json) {
      return JSON.parse(row.value_json) as ModelRates;
    }
  } catch {
    // Fallback gracefully if global_kv migration has not been applied yet
  }
  return DEFAULT_MODEL_RATES;
}

export async function getModelRates(db: D1Database, groupId: string): Promise<ModelRates> {
  const kv = await getConfigKv<ModelRates>(db, groupId, 'model_rates');
  if (kv) return kv.value;
  return getGlobalModelRates(db);
}

export async function getStateVersion(db: D1Database, groupId: string): Promise<number> {
  const kv = await getConfigKv<number>(db, groupId, 'state_version');
  return typeof kv?.value === 'number' ? kv.value : 0;
}

export function buildBumpStateVersionStatements(
  db: D1Database,
  groupId: string,
  nowIso: string,
  invalidateCaches: boolean | 'state_only' | 'state_and_7d' | 'all' = false,
  guardSql = '',
  guardBinds: unknown[] = [],
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'state_version', '1', ?
         FROM (SELECT 1)
         WHERE 1 = 1${guardSql}
         ON CONFLICT(group_id, key) DO UPDATE
         SET value_json = CAST(CAST(config_kv.value_json AS INTEGER) + 1 AS TEXT),
             updated_at = excluded.updated_at`,
      )
      .bind(groupId, nowIso, ...guardBinds),
  ];
  if (invalidateCaches === true || invalidateCaches === 'all') {
    stmts.push(
      db.prepare(`${SQL_CONFIG_KV_INVALIDATE_ALL_CACHES}${guardSql}`).bind(groupId, ...guardBinds),
    );
  } else if (invalidateCaches === 'state_and_7d') {
    stmts.push(
      db
        .prepare(`${SQL_CONFIG_KV_INVALIDATE_STATE_AND_7D}${guardSql}`)
        .bind(groupId, ...guardBinds),
    );
  } else if (invalidateCaches === 'state_only') {
    stmts.push(
      db
        .prepare(
          `DELETE FROM config_kv
           WHERE group_id = ? AND key = 'state_cache'${guardSql}`,
        )
        .bind(groupId, ...guardBinds),
    );
  }
  return stmts;
}

export async function bumpStateVersion(
  db: D1Database,
  groupId: string,
  nowIso: string,
  invalidateCaches: boolean | 'state_only' | 'state_and_7d' | 'all' = false,
): Promise<number> {
  const stmts = [
    ...buildBumpStateVersionStatements(db, groupId, nowIso, invalidateCaches),
    db
      .prepare(
        `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = ? AND key = 'state_version'`,
      )
      .bind(groupId),
  ];
  const results = await db.batch(stmts);
  const last = results[results.length - 1];
  const row = (last?.results?.[0] as { v?: number } | undefined) ?? undefined;
  return Number(row?.v ?? 1);
}

export function buildInitGroupStatements(
  db: D1Database,
  groupId: string,
  groupName: string,
  planTier: PlanTier,
  nowIso: string,
  guardSql = '',
  guardBinds: unknown[] = [],
  initialRates?: ModelRates,
): D1PreparedStatement[] {
  const preset = TIER_PRESETS[planTier] ?? TIER_PRESETS.ultra_5x;
  const groupConfig = createDefaultGroupConfig(groupName, planTier, groupId);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO groups (group_id, name, plan_tier, status, created_at)
         SELECT ?, ?, ?, 'active', ?
         FROM (SELECT 1)
         WHERE 1 = 1${guardSql}`,
      )
      .bind(groupId, groupName, planTier, nowIso, ...guardBinds),
  ];

  for (const pool of POOLS) {
    for (const win of WINDOWS) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO quota_windows (
               group_id, pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct,
               reset_at, accounting_started_at, source, observed_at, updated_at
             )
             SELECT ?, ?, ?, ?, 'preset', NULL, NULL, NULL, NULL, NULL, NULL, ?
             FROM (SELECT 1)
             WHERE 1 = 1${guardSql}`,
          )
          .bind(groupId, pool, win, preset[pool][win], nowIso, ...guardBinds),
      );
    }
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'group_config', ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${guardSql}`,
      )
      .bind(groupId, JSON.stringify(groupConfig), nowIso, ...guardBinds),
    db
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'model_rates', ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${guardSql}`,
      )
      .bind(groupId, JSON.stringify(initialRates ?? DEFAULT_MODEL_RATES), nowIso, ...guardBinds),
    db
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'state_version', '1', ?
         FROM (SELECT 1)
         WHERE 1 = 1${guardSql}`,
      )
      .bind(groupId, nowIso, ...guardBinds),
  );

  return stmts;
}

/**
 * Compute full group state across both pools (Q1 single-pass per pool) and cache in config_kv.
 * If CAS publish loses twice under heavy contention, returns the freshly computed snapshot directly
 * without caching so /v1/state NEVER falsely reports 404.
 */
export async function getOrComputeGroupState(
  db: D1Database,
  groupId: string,
  nowMs: number,
  forceRecompute = false,
): Promise<CachedGroupState | null> {
  const nowIso = toUtcIso(nowMs);

  // Fast-path: read state_cache + state_version in 1 query (2 rows); hit ONLY when version matches!
  if (!forceRecompute) {
    const kvRows = await db
      .prepare(SQL_CONFIG_KV_STATE_AND_VERSION)
      .bind(groupId)
      .all<{ key: string; value_json: string }>();
    let cachedState: CachedGroupState | null = null;
    let currentStateVersion = 0;
    for (const row of kvRows.results ?? []) {
      if (row.key === 'state_version') {
        const parsedVer = Number(row.value_json);
        if (Number.isFinite(parsedVer)) currentStateVersion = Math.trunc(parsedVer);
      } else if (row.key === 'state_cache') {
        try {
          cachedState = JSON.parse(row.value_json) as CachedGroupState;
        } catch {
          cachedState = null;
        }
      }
    }
    if (
      cachedState &&
      typeof cachedState.valid_until === 'string' &&
      nowIso < cachedState.valid_until &&
      cachedState.state_version === currentStateVersion &&
      cachedState.admin_lookup_version === STATE_CACHE_ADMIN_LOOKUP_VERSION
    ) {
      return cachedState;
    }
  }

  let latestComputed: CachedGroupState | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    // Read state_version strictly BEFORE data queries so CAS catches any concurrent mutation
    const [groupRow, stateVersion] = await Promise.all([
      db
        .prepare(
          `SELECT group_id, name, plan_tier, status, created_at FROM groups WHERE group_id = ? AND status = 'active'`,
        )
        .bind(groupId)
        .first<Omit<GroupRow, 'plan_tier'> & { plan_tier: string }>(),
      getStateVersion(db, groupId),
    ]);
    if (!groupRow) return null;

    const normalizedTier = normalizePlanTier(groupRow.plan_tier);

    const [membersRes, devicesRes, windowsRes, groupConfig, liveCyclesBatch] = await Promise.all([
      db
        .prepare(
          `SELECT group_id, user_id, person_id, display_name, google_email, role, status, share_weight, joined_at, created_at
           FROM members
           WHERE group_id = ?
           ORDER BY joined_at ASC, user_id ASC`,
        )
        .bind(groupId)
        .all<MemberDbRow>(),
      // Q7: covering index active_devices_health (includes enrolled_at for D2 readiness)
      db.prepare(SQL_Q7_ACTIVE_DEVICES_HEALTH).bind(groupId).all<{
        user_id: string;
        enrolled_at: string;
        last_seen_at: string;
        logs_flushed_until: string;
      }>(),
      db
        .prepare(
          `SELECT pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct, reset_at, accounting_started_at, source, observed_at
           FROM quota_windows
           WHERE group_id = ?`,
        )
        .bind(groupId)
        .all<QuotaWindowRecord>(),
      getGroupConfig(db, groupId, { name: groupRow.name, plan_tier: normalizedTier }),
      db.batch([
        db.prepare(SQL_CAP_CYCLES_LATEST_ONE).bind(groupId, 'gemini', '5h'),
        db.prepare(SQL_CAP_CYCLES_LATEST_ONE).bind(groupId, 'gemini', '7d'),
        db.prepare(SQL_CAP_CYCLES_LATEST_ONE).bind(groupId, '3p', '5h'),
        db.prepare(SQL_CAP_CYCLES_LATEST_ONE).bind(groupId, '3p', '7d'),
        db.prepare(SQL_CONFIG_KV_CAL4_ALL).bind(groupId),
      ]),
    ]);

    const members = membersRes.results ?? [];
    const devices = devicesRes.results ?? [];
    const winMap = new Map<string, QuotaWindowRecord>();
    for (const w of windowsRes.results ?? []) {
      winMap.set(`${w.pool_id}:${w.window_type}`, w);
    }

    const latestCycleMap = new Map<string, CapCycleDbRow>();
    for (let i = 0; i < 4; i += 1) {
      const row = liveCyclesBatch[i]?.results?.[0] as CapCycleDbRow | undefined;
      if (row) {
        latestCycleMap.set(`${row.pool_id}:${row.window_type}`, row);
      }
    }
    const calStateMap = new Map<string, CalV4State>();
    const calKvRows = (liveCyclesBatch[4]?.results ?? []) as Array<{
      key: string;
      value_json: string;
    }>;
    for (const row of calKvRows) {
      calStateMap.set(row.key, deserializeCalV4State(row.value_json));
    }

    const ready = computeGroupReadyAt(
      members,
      devices
        .map((d) => ({
          user_id: d.user_id,
          status: 'active',
          enrolled_at_ms: parseUtcMs(d.enrolled_at),
        }))
        .filter((d) => Number.isFinite(d.enrolled_at_ms)),
    );

    // Latest active device watermark per user
    const userLatestSeen = new Map<string, { last_seen_at: string; logs_flushed_until: string }>();
    for (const d of devices) {
      const cur = userLatestSeen.get(d.user_id);
      if (!cur) {
        userLatestSeen.set(d.user_id, {
          last_seen_at: d.last_seen_at,
          logs_flushed_until: d.logs_flushed_until,
        });
      } else {
        if (d.last_seen_at > cur.last_seen_at) cur.last_seen_at = d.last_seen_at;
        if (d.logs_flushed_until > cur.logs_flushed_until)
          cur.logs_flushed_until = d.logs_flushed_until;
      }
    }

    const membersOnline: MemberOnline[] = members.map((m) => {
      const dev = userLatestSeen.get(m.user_id);
      return {
        user_id: m.user_id,
        display_name: m.display_name,
        status: m.status,
        last_seen_at: dev?.last_seen_at ?? null,
        logs_flushed_until: dev?.logs_flushed_until ?? null,
      };
    });

    const memberMeta: Record<string, { status: MemberDbRow['status']; weight: number }> = {};
    for (const m of members) {
      memberMeta[m.user_id] = { status: m.status, weight: m.share_weight };
    }

    const cacheDeadlineMs = nowMs + groupConfig.fairness.state_cache_seconds * 1000;
    let validUntilMs = cacheDeadlineMs;

    const perUserPools: Record<string, Record<PoolId, PoolSnapshot>> = {};
    for (const m of members) {
      perUserPools[m.user_id] = {} as Record<PoolId, PoolSnapshot>;
    }

    const preset = TIER_PRESETS[normalizedTier] ?? TIER_PRESETS.ultra_5x;

    for (const poolId of POOLS) {
      const w7: QuotaWindowRecord = winMap.get(`${poolId}:7d`) ?? {
        pool_id: poolId,
        window_type: '7d',
        cap_usd: preset[poolId]['7d'],
        cap_source: 'preset',
        cap_rel_sd: null,
        remaining_pct: null,
        reset_at: null,
        accounting_started_at: null,
        source: null,
        observed_at: null,
      };
      const w5: QuotaWindowRecord = winMap.get(`${poolId}:5h`) ?? {
        pool_id: poolId,
        window_type: '5h',
        cap_usd: preset[poolId]['5h'],
        cap_source: 'preset',
        cap_rel_sd: null,
        remaining_pct: null,
        reset_at: null,
        accounting_started_at: null,
        source: null,
        observed_at: null,
      };

      const tail7dSeconds = groupConfig.fairness.tail_7d_enabled
        ? groupConfig.fairness.tail_7d_hours * 3600
        : 0;
      const t7 = computeWindowEffectiveTiming(w7, '7d', nowMs, tail7dSeconds);
      const t5 = computeWindowEffectiveTiming(w5, '5h', nowMs, 0);

      if (
        t7.nextBoundaryMs !== null &&
        t7.nextBoundaryMs > nowMs &&
        t7.nextBoundaryMs < validUntilMs
      ) {
        validUntilMs = t7.nextBoundaryMs;
      }
      if (
        t5.nextBoundaryMs !== null &&
        t5.nextBoundaryMs > nowMs &&
        t5.nextBoundaryMs < validUntilMs
      ) {
        validUntilMs = t5.nextBoundaryMs;
      }

      // Q1: Segmented hybrid dual-window aggregation + post-snapshot spend + 4-bucket tokens
      const q1Rows = await queryDualWindowPoolTotals(db, groupId, poolId, {
        start7dIso: t7.effectiveStartIso,
        start5hIso: t5.effectiveStartIso,
        obs7dIso: t7.observedAtIso,
        obs5hIso: t5.observedAtIso,
      });

      const spent7d: Record<string, number> = {};
      const spent5h: Record<string, number> = {};
      const api7d: Record<string, number> = {};
      const api5h: Record<string, number> = {};
      const tokens7d: Record<string, TokenStats> = {};
      const tokens5h: Record<string, TokenStats> = {};

      for (const m of members) {
        spent7d[m.user_id] = 0;
        spent5h[m.user_id] = 0;
        api7d[m.user_id] = 0;
        api5h[m.user_id] = 0;
        tokens7d[m.user_id] = {
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        };
        tokens5h[m.user_id] = {
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        };
      }

      let totalQuota7d = 0;
      let totalQuota5h = 0;
      let spentAfter7dObs = 0;
      let spentAfter5hObs = 0;

      for (const row of q1Rows) {
        const q7 = row.quota_usd_7d;
        const q5 = row.quota_usd_5h;
        spent7d[row.user_id] = q7;
        spent5h[row.user_id] = q5;
        api7d[row.user_id] = row.api_usd_7d;
        api5h[row.user_id] = row.api_usd_5h;
        tokens7d[row.user_id] = row.tokens_7d;
        tokens5h[row.user_id] = row.tokens_5h;
        totalQuota7d += q7;
        totalQuota5h += q5;
        spentAfter7dObs += row.quota_usd_after_7d_obs;
        spentAfter5hObs += row.quota_usd_after_5h_obs;
      }

      const alloc = dualWindowAllocate({
        memberMeta,
        spent7d,
        spent5h,
        cap7d: w7.cap_usd,
        cap5h: w5.cap_usd,
        officialRem7dPct: t7.officialRemainingPct,
        officialRem5hPct: t5.officialRemainingPct,
        spentAfter7dObs,
        spentAfter5hObs,
        tail7d: t7.tailBorrowOpen,
        tail5h: t5.tailBorrowOpen,
        warnPct: groupConfig.fairness.warn_pct,
        nearPct: groupConfig.fairness.near_limit_pct,
      });

      // P2-5: Conserving 4-decimal rounding so sum(user_remaining_quota_usd) NEVER exceeds physical remaining
      const conservedWRem = conserveRoundAllocations(alloc.wRem, alloc.b7, 4);
      const conservedARem = conserveRoundAllocations(alloc.aRem, alloc.b5Eff, 4, conservedWRem);

      const loggedGroupUsed7dPct = Math.min(100, (totalQuota7d / w7.cap_usd) * 100);
      const loggedGroupUsed5hPct = Math.min(100, (totalQuota5h / w5.cap_usd) * 100);

      const idle7d = !t7.activeWindow && totalQuota7d === 0;
      const idle5h = !t5.activeWindow && totalQuota5h === 0;

      const cap7dRounded = roundPositiveCapUsd(w7.cap_usd);
      const cap5hRounded = roundPositiveCapUsd(w5.cap_usd);

      // D7 gap breakdown per window (member payload: gap fields + legacy unexplained_pct; NO rel_sd!)
      const computeWindowGaps = async (
        winType: '5h' | '7d',
        winRec: QuotaWindowRecord,
        timing: ReturnType<typeof computeWindowEffectiveTiming>,
        legacyUnexp: number | null,
      ): Promise<{
        pre_trust_gap_pct: number | null;
        syncing_pct: number | null;
        not_joined_count: number | null;
        unexplained_pct: number | null;
      }> => {
        if (!timing.activeWindow || timing.officialRemainingPct === null) {
          return {
            pre_trust_gap_pct: null,
            syncing_pct: null,
            not_joined_count: ready.not_joined_count,
            unexplained_pct: legacyUnexp !== null ? round2(legacyUnexp) : null,
          };
        }
        const liveRow = latestCycleMap.get(`${poolId}:${winType}`);
        const matchesActive =
          liveRow !== undefined &&
          liveRow.finalized_at === null &&
          liveRow.trust_start_at !== null &&
          liveRow.p_trust_pct !== null &&
          (liveRow.cycle_end_at === null ||
            timing.resetAtIso === null ||
            Math.abs(parseUtcMs(liveRow.cycle_end_at) - parseUtcMs(timing.resetAtIso)) <= 60_000);

        if (ready.not_joined_count > 0 || !matchesActive) {
          return {
            pre_trust_gap_pct: null,
            syncing_pct: null,
            not_joined_count: ready.not_joined_count,
            unexplained_pct: legacyUnexp !== null ? round2(legacyUnexp) : null,
          };
        }

        const usageSplit = await queryCalibrationWindowUsage(db, groupId, poolId, {
          cycleStartIso: liveRow.cycle_start_at,
          trustStartIso: liveRow.trust_start_at!,
          settledIso: null,
          receivedEndIso: nowIso,
        });
        const pNowPct = Math.max(0, Math.min(100, 100 - timing.officialRemainingPct));
        const dpNowPct = Math.max(0, pNowPct - liveRow.p_trust_pct!);
        const gap = computeGapBreakdown({
          p_trust_pct: liveRow.p_trust_pct!,
          u_pre_usd: usageSplit.u_pre_usd,
          dp_now_pct: dpNowPct,
          u_post_received_usd: usageSplit.u_post_received_usd,
          cap_usd: winRec.cap_usd,
        });
        const preGap = round2(gap.pre_trust_gap_pct);
        const syncGap = round2(gap.syncing_pct);
        return {
          pre_trust_gap_pct: preGap,
          syncing_pct: syncGap,
          not_joined_count: 0,
          unexplained_pct: round2(gap.pre_trust_gap_pct + gap.syncing_pct),
        };
      };

      const [gaps7d, gaps5h] = await Promise.all([
        computeWindowGaps('7d', w7, t7, alloc.unexp7),
        computeWindowGaps('5h', w5, t5, alloc.unexp5),
      ]);
      const recentSeries7d = extractRecentRemainingSeries(calStateMap.get(`cal4:${poolId}:7d`), t7);
      const recentSeries5h = extractRecentRemainingSeries(calStateMap.get(`cal4:${poolId}:5h`), t5);

      for (const m of members) {
        const uid = m.user_id;
        const fairSharePct = round2(alloc.wHat7d[uid] * 100);

        const snap7d: WindowSnapshot = {
          idle: idle7d,
          awaiting_new_cycle: t7.expiredAwaitingRefresh,
          cap_usd: cap7dRounded,
          cap_source: w7.cap_source,
          official_remaining_pct:
            t7.officialRemainingPct !== null ? round2(t7.officialRemainingPct) : null,
          ...(recentSeries7d ? { recent_remaining_series: recentSeries7d } : {}),
          logged_group_used_pct: round2(loggedGroupUsed7dPct),
          unexplained_pct: gaps7d.unexplained_pct,
          pre_trust_gap_pct: gaps7d.pre_trust_gap_pct,
          syncing_pct: gaps7d.syncing_pct,
          not_joined_count: gaps7d.not_joined_count,
          tail_borrow_open: t7.tailBorrowOpen,
          shared_borrow_usd: round2(alloc.sharedBorrow7d),
          reset_at: t7.resetAtIso,
          observed_at: t7.observedAtIso ?? (idle7d ? w7.observed_at : null),
          user_api_usd: round2(api7d[uid] ?? 0),
          user_quota_usd: round2(spent7d[uid] ?? 0),
          user_pool_pct: round2(((spent7d[uid] ?? 0) / w7.cap_usd) * 100),
          user_fair_share_pct: fairSharePct,
          user_share_progress_pct:
            alloc.progress7d[uid] !== null ? round2(alloc.progress7d[uid]!) : null,
          user_remaining_quota_usd: conservedWRem[uid] ?? 0,
          remaining_reason: alloc.reason7d[uid],
          status: alloc.status7d[uid],
          tokens: tokens7d[uid],
        };

        const snap5h: WindowSnapshot = {
          idle: idle5h,
          awaiting_new_cycle: t5.expiredAwaitingRefresh,
          cap_usd: cap5hRounded,
          cap_source: w5.cap_source,
          official_remaining_pct:
            t5.officialRemainingPct !== null ? round2(t5.officialRemainingPct) : null,
          ...(recentSeries5h ? { recent_remaining_series: recentSeries5h } : {}),
          logged_group_used_pct: round2(loggedGroupUsed5hPct),
          unexplained_pct: gaps5h.unexplained_pct,
          pre_trust_gap_pct: gaps5h.pre_trust_gap_pct,
          syncing_pct: gaps5h.syncing_pct,
          not_joined_count: gaps5h.not_joined_count,
          tail_borrow_open: t5.tailBorrowOpen,
          shared_borrow_usd: round2(alloc.sharedBorrow5h),
          reset_at: t5.resetAtIso,
          observed_at: t5.observedAtIso ?? (idle5h ? w5.observed_at : null),
          user_api_usd: round2(api5h[uid] ?? 0),
          user_quota_usd: round2(spent5h[uid] ?? 0),
          user_pool_pct: round2(((spent5h[uid] ?? 0) / w5.cap_usd) * 100),
          user_fair_share_pct: fairSharePct,
          user_share_progress_pct:
            alloc.progress5h[uid] !== null ? round2(alloc.progress5h[uid]!) : null,
          user_remaining_quota_usd: conservedARem[uid] ?? 0,
          remaining_reason: alloc.reason5h[uid],
          status: alloc.status5h[uid],
          tokens: tokens5h[uid],
        };

        perUserPools[uid][poolId] = {
          w5h: snap5h,
          w7d: snap7d,
          member_7d_exhausted:
            !t7.tailBorrowOpen && alloc.wHat7d[uid] > 0 && (alloc.wRem[uid] ?? 0) <= 1e-9,
        };
      }
    }

    // Ensure valid_until is strictly > computed_at
    if (validUntilMs <= nowMs) {
      validUntilMs = nowMs + 1000;
    }
    const validUntilIso = toUtcIso(validUntilMs);

    const perUser: CachedGroupState['per_user'] = {};
    for (const m of members) {
      const pools = perUserPools[m.user_id];
      const overallStatus = mostSevereStatus([
        pools.gemini.w5h.status,
        pools.gemini.w7d.status,
        pools['3p'].w5h.status,
        pools['3p'].w7d.status,
      ]);
      perUser[m.user_id] = {
        status: overallStatus,
        advisory_markdown: formatAdvisoryMarkdown(overallStatus, pools, nowMs),
        pools,
      };
    }

    const memberEmails: Record<string, string | null> = {};
    for (const m of members) {
      memberEmails[m.user_id] = m.google_email ?? null;
    }

    const adminUserId =
      members.find((m) => m.status !== 'removed' && m.role === 'admin')?.user_id ?? null;

    const cachedState: CachedGroupState = {
      schema_version: SCHEMA_VERSION,
      group_id: groupRow.group_id,
      group_name: groupConfig.group_name || groupRow.name,
      state_version: stateVersion,
      computed_at: nowIso,
      valid_until: validUntilIso,
      members_online: membersOnline,
      admin_user_id: adminUserId,
      admin_lookup_version: STATE_CACHE_ADMIN_LOOKUP_VERSION,
      member_emails: memberEmails,
      per_user: perUser,
    };
    latestComputed = cachedState;

    // P1-4: Conditional CAS cache publish (only write if state_version still matches!)
    const casRes = await db
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'state_cache', ?, ?
         FROM (SELECT 1)
         WHERE EXISTS (
           SELECT 1 FROM config_kv v
           WHERE v.group_id = ? AND v.key = 'state_version' AND CAST(v.value_json AS INTEGER) = ?
         )
         ON CONFLICT(group_id, key) DO UPDATE
         SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .bind(groupId, JSON.stringify(cachedState), nowIso, groupId, stateVersion)
      .run();

    if ((casRes.meta?.changes ?? 0) > 0) {
      return cachedState;
    }
    // CAS lost to concurrent mutation: recompute once; if 2nd attempt also loses, return fresh uncached snapshot below
  }

  return latestComputed;
}

export function buildStateEtag(targetUserId: string, cached: CachedGroupState): string {
  return `W/"${cached.group_id}-${targetUserId}-v${cached.state_version}-${cached.computed_at}-${cached.valid_until}"`;
}

export function projectUserState(
  cached: CachedGroupState,
  targetUserId: string,
): LocalStateCache | null {
  const view = cached.per_user[targetUserId];
  if (!view) return null;
  return {
    schema_version: cached.schema_version,
    group_id: cached.group_id,
    group_name: cached.group_name,
    state_version: cached.state_version,
    synced_at: cached.computed_at,
    valid_until: cached.valid_until,
    user_id: targetUserId,
    status: view.status,
    advisory_markdown: view.advisory_markdown,
    members_online: cached.members_online,
    pools: view.pools,
  };
}

export { CYCLE_DURATION_MS, CYCLE_DURATION_SECONDS };

const BREAKDOWN_CURRENT_CYCLE_TTL_SECONDS = 300;
const BREAKDOWN_HISTORICAL_CYCLE_TTL_SECONDS = 3600;

export function resolveBreakdownMinCycle(retentionDays: number): number {
  const safeRetention = Number.isFinite(retentionDays)
    ? Math.max(7, Math.floor(retentionDays))
    : 30;
  return -Math.min(MAX_BREAKDOWN_HISTORY_CYCLES, Math.max(1, Math.floor(safeRetention / 7)));
}

export async function loadPool7dTimelines(
  db: D1Database,
  groupId: string,
  win7dMap: Map<PoolId, QuotaWindowRecord>,
  retentionDays: number,
  nowMs: number,
  prefetchedLedgerJson?: string | null,
): Promise<Record<PoolId, Pool7dCycleTimeline>> {
  const batchStmts: D1PreparedStatement[] = [
    db.prepare(SQL_EARLIEST_POOL_USAGE_HOUR).bind(groupId, 'gemini'),
    db.prepare(SQL_EARLIEST_POOL_USAGE_HOUR).bind(groupId, '3p'),
  ];
  if (prefetchedLedgerJson === undefined) {
    batchStmts.push(db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, CYCLE_HISTORY_7D_KEY));
  }
  const batchRes = await db.batch(batchStmts);
  const minHourByPool: Record<PoolId, string | null> = {
    gemini:
      ((batchRes[0]?.results?.[0] as { min_hour?: string | null } | undefined)?.min_hour as
        | string
        | null) ?? null,
    '3p':
      ((batchRes[1]?.results?.[0] as { min_hour?: string | null } | undefined)?.min_hour as
        | string
        | null) ?? null,
  };
  const ledgerJson =
    prefetchedLedgerJson !== undefined
      ? prefetchedLedgerJson
      : ((batchRes[2]?.results?.[0] as { value_json?: string } | undefined)?.value_json ?? null);
  const ledger = parsePool7dCycleLedger(ledgerJson);

  // Pass 1: Compute group-wide earliest anchor start using the same retention-aware helper as buildPool7dCycleTimeline
  let groupEarliestAnchorStartMs: number | null = null;
  for (const poolId of POOLS) {
    const base = computePool7dSynthesisThreshold({
      ledgerEntries: ledger.pools[poolId],
      w7: win7dMap.get(poolId),
      retentionDays,
      nowMs,
    });
    if (base.hasAnchor) {
      groupEarliestAnchorStartMs =
        groupEarliestAnchorStartMs === null
          ? base.earliestStartMs
          : Math.min(groupEarliestAnchorStartMs, base.earliestStartMs);
    }
  }

  // Pass 2: Inspect boundary-hour segments whenever `minHour` overlaps `[thresholdMs - 60s, thresholdMs)`
  // or contains `thresholdMs - 60s`. Skip guarantee: skipped buckets sit either entirely >= thresholdMs
  // or strictly >= 60s before thresholdMs (`minHourMs + 3600_000 <= thresholdMs - SYNTHETIC_USAGE_TOLERANCE_MS`).
  const boundaryHoursToInspect = new Map<string, Set<PoolId>>();
  for (const poolId of POOLS) {
    const { thresholdMs } = computePool7dSynthesisThreshold({
      ledgerEntries: ledger.pools[poolId],
      w7: win7dMap.get(poolId),
      syntheticFloorMs: groupEarliestAnchorStartMs,
      retentionDays,
      nowMs,
    });
    const effectiveThresholdMs = thresholdMs - SYNTHETIC_USAGE_TOLERANCE_MS;

    const minHour = minHourByPool[poolId];
    if (minHour !== null) {
      const minHourMs = parseUtcMs(minHour);
      if (
        Number.isFinite(minHourMs) &&
        minHourMs < thresholdMs &&
        effectiveThresholdMs < minHourMs + 3600_000
      ) {
        const set = boundaryHoursToInspect.get(minHour) ?? new Set<PoolId>();
        set.add(poolId);
        boundaryHoursToInspect.set(minHour, set);
      }
    }
  }

  const exactEarliestInBoundaryHour = new Map<PoolId, number | null>();
  if (boundaryHoursToInspect.size > 0) {
    const hours = Array.from(boundaryHoursToInspect.keys());
    const segResults = await db.batch(
      hours.map((h) => db.prepare(SQL_HAS_USAGE_AFTER_SEGMENTS).bind(groupId, h)),
    );
    for (let i = 0; i < hours.length; i++) {
      const h = hours[i]!;
      const poolsInHour = boundaryHoursToInspect.get(h)!;
      const rows = (segResults[i]?.results ?? []) as Array<{ events_json: string }>;
      for (const p of poolsInHour) {
        let minTsMs: number | null = null;
        for (const row of rows) {
          for (const ev of parseSegmentEvents(row.events_json)) {
            if (ev.p !== p) continue;
            const tsMs = parseUtcMs(ev.ts);
            if (Number.isFinite(tsMs) && (minTsMs === null || tsMs < minTsMs)) {
              minTsMs = tsMs;
            }
          }
        }
        exactEarliestInBoundaryHour.set(p, minTsMs);
      }
    }
  }

  const timelines = {} as Record<PoolId, Pool7dCycleTimeline>;
  for (const poolId of POOLS) {
    const minHour = minHourByPool[poolId];
    let confirmedEarliestUsageMs: number | null = null;
    if (exactEarliestInBoundaryHour.has(poolId)) {
      confirmedEarliestUsageMs = exactEarliestInBoundaryHour.get(poolId) ?? null;
    } else if (minHour !== null) {
      const parsed = parseUtcMs(minHour);
      confirmedEarliestUsageMs = Number.isFinite(parsed) ? parsed : null;
    }

    timelines[poolId] = buildPool7dCycleTimeline({
      poolId,
      ledgerEntries: ledger.pools[poolId],
      w7: win7dMap.get(poolId),
      confirmedEarliestUsageMs,
      syntheticFloorMs: groupEarliestAnchorStartMs,
      retentionDays,
      nowMs,
    });
  }

  return timelines;
}

export async function loadCalendar7dTimelines(
  db: D1Database,
  groupId: string,
  retentionDays: number,
  nowMs: number,
): Promise<Record<PoolId, Pool7dCycleTimeline>> {
  const batchRes = await db.batch([
    db.prepare(SQL_EARLIEST_POOL_USAGE_HOUR).bind(groupId, 'gemini'),
    db.prepare(SQL_EARLIEST_POOL_USAGE_HOUR).bind(groupId, '3p'),
  ]);
  const hours = [
    ((batchRes[0]?.results?.[0] as { min_hour?: string | null } | undefined)?.min_hour as
      | string
      | null) ?? null,
    ((batchRes[1]?.results?.[0] as { min_hour?: string | null } | undefined)?.min_hour as
      | string
      | null) ?? null,
  ].filter((h): h is string => Boolean(h));

  let earliestMinHour: string | null = null;
  for (const h of hours) {
    if (earliestMinHour === null || h < earliestMinHour) earliestMinHour = h;
  }

  const anchorEndMs = (Math.floor(nowMs / 3_600_000) + 1) * 3_600_000;
  const currentStartMs = anchorEndMs - CYCLE_DURATION_MS;
  let confirmedEarliestUsageMs: number | null = null;

  if (earliestMinHour !== null) {
    const minHourMs = parseUtcMs(earliestMinHour);
    if (Number.isFinite(minHourMs)) {
      if (minHourMs === currentStartMs - 3_600_000) {
        const segRes = await db
          .prepare(SQL_HAS_USAGE_AFTER_SEGMENTS)
          .bind(groupId, earliestMinHour)
          .all<{ events_json: string }>();
        let minTsMs: number | null = null;
        for (const row of segRes.results ?? []) {
          for (const ev of parseSegmentEvents(row.events_json)) {
            const tsMs = parseUtcMs(ev.ts);
            if (Number.isFinite(tsMs) && (minTsMs === null || tsMs < minTsMs)) {
              minTsMs = tsMs;
            }
          }
        }
        confirmedEarliestUsageMs = minTsMs ?? minHourMs;
      } else {
        confirmedEarliestUsageMs = minHourMs;
      }
    }
  }

  return {
    gemini: buildCalendar7dTimeline({
      poolId: 'gemini',
      confirmedEarliestUsageMs,
      retentionDays,
      nowMs,
    }),
    '3p': buildCalendar7dTimeline({
      poolId: '3p',
      confirmedEarliestUsageMs,
      retentionDays,
      nowMs,
    }),
  };
}

export interface BreakdownQueryOptions {
  mode?: BreakdownMode;
  poolId?: PoolId | null;
}

function breakdownCacheKey(cycle: number, mode: BreakdownMode, poolId: PoolId | null): string {
  if (mode === 'calendar') {
    return `breakdown_cache:cal:c${cycle}`;
  }
  if (poolId !== null) {
    return `breakdown_cache:p:${poolId}:c${cycle}`;
  }
  return `breakdown_cache:c${cycle}`;
}

/**
 * Cached 7D-cycle (or rolling 7D calendar) breakdown + Day 1..7 trend + period-over-period comparison + public model_rates.
 * cycle === 0: 300s TTL (clamped to soonest 7D rollover / UTC-hour boundary) + state_version check (live mutations immediately invalidate).
 * cycle < 0: 3600s TTL (clamped to soonest 7D rollover / UTC-hour boundary), invalidated on full-cache invalidations.
 * If CAS publish loses twice under heavy contention, returns the freshly computed response directly
 * without caching so /v1/breakdown NEVER falsely reports 404.
 */
export async function getOrComputeBreakdown(
  db: D1Database,
  groupId: string,
  nowMs: number,
  forceRecompute = false,
  cycle = 0,
  opts: BreakdownQueryOptions = {},
): Promise<BreakdownResponse | null> {
  const mode: BreakdownMode = opts.mode === 'calendar' ? 'calendar' : 'cycle';
  const scopedPoolId: PoolId | null = mode === 'calendar' ? null : (opts.poolId ?? null);
  const nowIso = toUtcIso(nowMs);
  const requestedCycle = Math.max(-MAX_BREAKDOWN_HISTORY_CYCLES, Math.min(0, Math.trunc(cycle)));
  const requestedCacheKey = breakdownCacheKey(requestedCycle, mode, scopedPoolId);

  if (!forceRecompute) {
    let val: BreakdownResponse | null = null;
    let currentStateVersion = 0;

    const kvRows = await db
      .prepare(SQL_CONFIG_KV_KEY_AND_STATE_VERSION)
      .bind(groupId, requestedCacheKey)
      .all<{ key: string; value_json: string }>();
    for (const row of kvRows.results ?? []) {
      if (row.key === 'state_version') {
        const parsedVer = Number(row.value_json);
        if (Number.isFinite(parsedVer)) currentStateVersion = Math.trunc(parsedVer);
      } else if (row.key === requestedCacheKey) {
        try {
          val = JSON.parse(row.value_json) as BreakdownResponse;
        } catch {
          val = null;
        }
      }
    }

    if (
      val &&
      typeof val === 'object' &&
      (val.mode ?? 'cycle') === mode &&
      (val.pool_id ?? null) === scopedPoolId &&
      typeof val.valid_until === 'string' &&
      nowIso < val.valid_until &&
      typeof val.cycle === 'number' &&
      typeof val.min_cycle === 'number' &&
      val.cycle === Math.max(requestedCycle, val.min_cycle) &&
      typeof val.window_start === 'string' &&
      val.window_start.length > 0 &&
      typeof val.window_end === 'string' &&
      val.window_end.length > 0 &&
      val.pools &&
      typeof val.pools === 'object' &&
      typeof val.pools.gemini?.end_reason === 'string' &&
      typeof val.pools['3p']?.end_reason === 'string' &&
      (val.comparison === null || typeof val.comparison?.compared_seconds === 'number') &&
      (val.cycle !== 0 || val.state_version === currentStateVersion)
    ) {
      return val;
    }
  }

  let latestResponse: BreakdownResponse | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    // Read state_version strictly BEFORE breakdown queries so CAS catches concurrent mutations
    const [groupRow, stateVersion] = await Promise.all([
      db
        .prepare(
          `SELECT group_id, name, plan_tier, status, created_at FROM groups WHERE group_id = ? AND status = 'active'`,
        )
        .bind(groupId)
        .first<Omit<GroupRow, 'plan_tier'> & { plan_tier: string }>(),
      getStateVersion(db, groupId),
    ]);
    if (!groupRow) return null;

    const normalizedTier = normalizePlanTier(groupRow.plan_tier);

    let groupConfig: GroupConfig;
    let modelRates: ModelRates;
    let upstreamCatalog: UpstreamPriceCatalog | null;
    let timelines: Record<PoolId, Pool7dCycleTimeline>;

    if (mode === 'calendar') {
      [groupConfig, modelRates, upstreamCatalog] = await Promise.all([
        getGroupConfig(db, groupId, { name: groupRow.name, plan_tier: normalizedTier }),
        getModelRates(db, groupId),
        getUpstreamPriceCatalog(db),
      ]);
      timelines = await loadCalendar7dTimelines(db, groupId, groupConfig.retention_days, nowMs);
    } else {
      const [cfg, rates, catalog, windowsRes, ledgerKv] = await Promise.all([
        getGroupConfig(db, groupId, { name: groupRow.name, plan_tier: normalizedTier }),
        getModelRates(db, groupId),
        getUpstreamPriceCatalog(db),
        db
          .prepare(
            `SELECT pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct, reset_at, accounting_started_at, source, observed_at
             FROM quota_windows
             WHERE group_id = ? AND window_type = '7d'`,
          )
          .bind(groupId)
          .all<QuotaWindowRecord>(),
        getConfigKv<unknown>(db, groupId, CYCLE_HISTORY_7D_KEY),
      ]);
      groupConfig = cfg;
      modelRates = rates;
      upstreamCatalog = catalog;
      const win7dMap = new Map<PoolId, QuotaWindowRecord>();
      for (const w of windowsRes.results ?? []) {
        win7dMap.set(w.pool_id, w);
      }
      timelines = await loadPool7dTimelines(
        db,
        groupId,
        win7dMap,
        groupConfig.retention_days,
        nowMs,
        ledgerKv ? JSON.stringify(ledgerKv.value) : null,
      );
    }

    const queryPools: readonly PoolId[] = scopedPoolId !== null ? [scopedPoolId] : POOLS;
    const minCycle =
      scopedPoolId !== null
        ? timelines[scopedPoolId].minCycle
        : Math.min(timelines.gemini.minCycle, timelines['3p'].minCycle);
    const effectiveCycle = Math.max(requestedCycle, minCycle);
    const effectiveIdx = Math.abs(effectiveCycle);
    const effectiveCacheKey = breakdownCacheKey(effectiveCycle, mode, scopedPoolId);

    const activeTimelineList = queryPools.map((p) => timelines[p]);
    const primaryTimeline =
      scopedPoolId !== null
        ? timelines[scopedPoolId]
        : pickPrimaryPoolTimeline(activeTimelineList, effectiveCycle);
    const primarySlot =
      primaryTimeline.cyclesNewestFirst[effectiveIdx] ?? primaryTimeline.cyclesNewestFirst[0]!;

    const ttlSeconds =
      effectiveCycle === 0
        ? BREAKDOWN_CURRENT_CYCLE_TTL_SECONDS
        : BREAKDOWN_HISTORICAL_CYCLE_TTL_SECONDS;
    let validUntilMs = nowMs + ttlSeconds * 1000;
    for (const t of [timelines.gemini, timelines['3p']]) {
      if (
        t.nextBoundaryMs !== null &&
        t.nextBoundaryMs > nowMs &&
        t.nextBoundaryMs < validUntilMs
      ) {
        validUntilMs = t.nextBoundaryMs;
      }
    }

    // Always populate BOTH pools in `poolsMeta` so cache validation & UI consumers never see missing pool keys.
    const poolsMeta = {} as Record<PoolId, BreakdownPoolCycleMeta>;
    const currentPlans: BreakdownPoolQueryPlan[] = [];
    const currentSlotsByPool = new Map<PoolId, ResolvedPoolCycleSlot>();

    for (const poolId of POOLS) {
      const t = timelines[poolId];
      const includeInQuery = scopedPoolId === null || scopedPoolId === poolId;
      const slot = includeInQuery
        ? (t.cyclesNewestFirst[effectiveIdx] ?? null)
        : (t.cyclesNewestFirst[0] ?? null);
      if (slot) {
        poolsMeta[poolId] = {
          ...slot.meta,
          min_cycle: t.minCycle,
        };
        if (includeInQuery) {
          currentSlotsByPool.set(poolId, slot);
          currentPlans.push({
            poolId,
            cycleAnchorStartMs: slot.cycleStartMs,
            startIso: slot.queryStartIso,
            endIso: slot.queryEndIso,
            endInclusive: slot.endInclusive,
          });
        }
      } else {
        const earliest = t.cyclesNewestFirst[t.cyclesNewestFirst.length - 1]!;
        poolsMeta[poolId] = {
          cycle_start: earliest.meta.cycle_start,
          cycle_end: earliest.meta.cycle_start,
          scheduled_end: earliest.meta.cycle_start,
          effective_start: earliest.meta.cycle_start,
          elapsed_seconds: 0,
          duration_seconds: 0,
          end_reason: 'synthetic',
          is_truncated: false,
          min_cycle: t.minCycle,
          has_anchor: t.hasAnchor,
        };
      }
    }

    const windowStartIso = primarySlot.meta.effective_start;
    const cycleEndIso = primarySlot.meta.cycle_end;
    const windowEndIso = effectiveCycle === 0 ? nowIso : primarySlot.meta.cycle_end;
    const elapsedSeconds = primarySlot.meta.elapsed_seconds;
    const durationSeconds = primarySlot.meta.duration_seconds;

    const retentionCutoffMs = nowMs - groupConfig.retention_days * 86_400_000;
    const prevCycle = effectiveCycle - 1;
    const prevIdx = Math.abs(prevCycle);

    const eligiblePrevPools: PoolId[] = [];
    const prevSlotsByPool = new Map<PoolId, ResolvedPoolCycleSlot>();
    if (effectiveCycle > minCycle) {
      for (const poolId of queryPools) {
        const t = timelines[poolId];
        const prevSlot = t.cyclesNewestFirst[prevIdx];
        if (prevSlot && prevSlot.cycleStartMs >= retentionCutoffMs) {
          eligiblePrevPools.push(poolId);
          prevSlotsByPool.set(poolId, prevSlot);
        }
      }
    }

    const hasComparison = eligiblePrevPools.length > 0;
    if (hasComparison) {
      const minPrevStartMs = Math.min(
        ...eligiblePrevPools.map((p) => prevSlotsByPool.get(p)!.cycleStartMs),
      );
      const retentionExpiryMs = minPrevStartMs + groupConfig.retention_days * 86_400_000;
      if (retentionExpiryMs < validUntilMs) {
        validUntilMs = retentionExpiryMs;
      }
    }

    const prevFullPlans: BreakdownPoolQueryPlan[] = eligiblePrevPools.map((poolId) => {
      const prevSlot = prevSlotsByPool.get(poolId)!;
      return {
        poolId,
        cycleAnchorStartMs: prevSlot.cycleStartMs,
        startIso: prevSlot.queryStartIso,
        endIso: prevSlot.queryEndIso,
        endInclusive: false,
      };
    });

    const prevPaceMap = new Map<PoolId, BreakdownPoolQueryPlan>();
    if (hasComparison && effectiveCycle === 0) {
      for (const poolId of eligiblePrevPools) {
        const curSlot = currentSlotsByPool.get(poolId)!;
        const prevSlot = prevSlotsByPool.get(poolId)!;
        const offsetMs = curSlot.effectiveStartMs - curSlot.cycleStartMs;
        const useOffset = offsetMs > 0 && offsetMs < prevSlot.durationMs;
        const paceStartMs = useOffset ? prevSlot.cycleStartMs + offsetMs : prevSlot.cycleStartMs;
        const paceEndMs = Math.min(prevSlot.cycleEndMs, paceStartMs + curSlot.elapsedMs);
        prevPaceMap.set(poolId, {
          poolId,
          cycleAnchorStartMs: prevSlot.cycleStartMs,
          startIso: toUtcIso(paceStartMs),
          endIso: toUtcIso(paceEndMs),
          endInclusive: false,
        });
      }
    }

    const needsSeparatePaceQuery =
      hasComparison &&
      effectiveCycle === 0 &&
      prevFullPlans.some((fullPlan) => {
        const pacePlan = prevPaceMap.get(fullPlan.poolId)!;
        return pacePlan.startIso !== fullPlan.startIso || pacePlan.endIso !== fullPlan.endIso;
      });

    const prevPacePlans = needsSeparatePaceQuery
      ? eligiblePrevPools.map((p) => prevPaceMap.get(p)!)
      : [];

    const [currentRes, prevFullRes, prevPaceRes] = await Promise.all([
      queryBreakdownWindow(db, groupId, currentPlans),
      hasComparison ? queryBreakdownWindow(db, groupId, prevFullPlans) : Promise.resolve(null),
      needsSeparatePaceQuery
        ? queryBreakdownWindow(db, groupId, prevPacePlans, { includeDaily: false })
        : Promise.resolve(null),
    ]);

    let comparison: BreakdownComparison | null = null;
    if (hasComparison && prevFullRes) {
      const prevPrimaryPool = eligiblePrevPools.includes(primaryTimeline.poolId)
        ? primaryTimeline.poolId
        : eligiblePrevPools[0]!;
      const prevPrimarySlot = prevSlotsByPool.get(prevPrimaryPool)!;
      const curPrimaryForComp = currentSlotsByPool.get(prevPrimaryPool) ?? primarySlot;

      if (effectiveCycle === 0) {
        const primaryPacePlan = prevPaceMap.get(prevPrimaryPool)!;
        const primaryPaceMs = Math.max(
          0,
          parseUtcMs(primaryPacePlan.endIso) - parseUtcMs(primaryPacePlan.startIso),
        );
        const isTruncatedOverlap = curPrimaryForComp.elapsedMs > prevPrimarySlot.durationMs;

        comparison = {
          cycle: prevCycle,
          mode: isTruncatedOverlap ? 'truncated_overlap' : 'same_pace',
          window_start: primaryPacePlan.startIso,
          window_end: primaryPacePlan.endIso,
          compared_seconds: Math.floor(primaryPaceMs / 1000),
          prev_duration_seconds: prevPrimarySlot.meta.duration_seconds,
          prev_truncated: prevPrimarySlot.meta.is_truncated,
          items: prevPaceRes ? prevPaceRes.items : prevFullRes.items,
          full_items: prevFullRes.items,
          daily: prevFullRes.daily,
        };
      } else {
        const comparisonMode =
          curPrimaryForComp.meta.is_truncated || prevPrimarySlot.meta.is_truncated
            ? 'truncated_overlap'
            : 'full_cycle';
        comparison = {
          cycle: prevCycle,
          mode: comparisonMode,
          window_start: prevPrimarySlot.meta.cycle_start,
          window_end: prevPrimarySlot.meta.cycle_end,
          compared_seconds: prevPrimarySlot.meta.duration_seconds,
          prev_duration_seconds: prevPrimarySlot.meta.duration_seconds,
          prev_truncated: prevPrimarySlot.meta.is_truncated,
          items: prevFullRes.items,
          daily: prevFullRes.daily,
        };
      }
    }

    if (validUntilMs <= nowMs) {
      validUntilMs = nowMs + 1000;
    }
    const response: BreakdownResponse = {
      group_id: groupId,
      mode,
      pool_id: scopedPoolId,
      cycle: effectiveCycle,
      min_cycle: minCycle,
      retention_days: groupConfig.retention_days,
      state_version: stateVersion,
      window_start: windowStartIso,
      window_end: windowEndIso,
      cycle_end: cycleEndIso,
      elapsed_seconds: elapsedSeconds,
      duration_seconds: durationSeconds,
      pools: poolsMeta,
      computed_at: nowIso,
      valid_until: toUtcIso(validUntilMs),
      items: currentRes.items,
      daily: currentRes.daily,
      comparison,
      model_rates: materializeEffectiveModelRates(modelRates, upstreamCatalog, nowIso.slice(0, 10)),
    };
    latestResponse = response;

    // P1-4: Conditional CAS publish for per-cycle breakdown_cache
    // When requestedCycle is clamped to effectiveCycle, cache under both keys so repeated
    // out-of-range requests (e.g. ?cycle=-12) also hit the cache instead of recomputing.
    const serializedResponse = JSON.stringify(response);
    const buildCasStmt = (cacheKey: string) =>
      db
        .prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           SELECT ?, ?, ?, ?
           FROM (SELECT 1)
           WHERE EXISTS (
             SELECT 1 FROM config_kv v
             WHERE v.group_id = ? AND v.key = 'state_version' AND CAST(v.value_json AS INTEGER) = ?
           )
           ON CONFLICT(group_id, key) DO UPDATE
           SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .bind(groupId, cacheKey, serializedResponse, nowIso, groupId, stateVersion);

    if (effectiveCycle !== requestedCycle) {
      const [casEffective] = await db.batch([
        buildCasStmt(effectiveCacheKey),
        buildCasStmt(requestedCacheKey),
      ]);
      if ((casEffective?.meta?.changes ?? 0) > 0) {
        return response;
      }
    } else {
      const casRes = await buildCasStmt(effectiveCacheKey).run();
      if ((casRes.meta?.changes ?? 0) > 0) {
        return response;
      }
    }
  }

  return latestResponse;
}
