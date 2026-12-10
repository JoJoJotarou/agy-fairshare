import {
  SQL_CONFIG_KV_INVALIDATE_ALL_CACHES,
  SQL_CONFIG_KV_INVALIDATE_STATE_AND_7D,
  SQL_CONFIG_KV_KEY_AND_STATE_VERSION,
  SQL_CONFIG_KV_STATE_AND_VERSION,
  SQL_Q7_ACTIVE_DEVICES_HEALTH,
  SQL_Q9_CONFIG_KV_GET,
} from './db/queries.js';
import {
  createDefaultGroupConfig,
  DEFAULT_MODEL_RATES,
  getNextLocalMidnightMs,
  normalizePlanTier,
  POOLS,
  resolveBreakdownWindow,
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
import { queryBreakdownWindow, queryDualWindowPoolTotals } from './storage/usageStore.js';
import type {
  BreakdownRange,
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
  TokenStats,
  WindowSnapshot,
} from './types.js';

export const STATE_CACHE_ADMIN_LOOKUP_VERSION = 2;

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
    ...defaults,
    ...raw,
    plan_tier: normalizePlanTier(raw.plan_tier ?? normalizedGroupTier),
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
    calibration: {
      ...defaults.calibration,
      ...raw.calibration,
    },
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
  groupTimezone = 'Asia/Shanghai',
  guardSql = '',
  guardBinds: unknown[] = [],
  initialRates?: ModelRates,
): D1PreparedStatement[] {
  const preset = TIER_PRESETS[planTier] ?? TIER_PRESETS.ultra_5x;
  const groupConfig = createDefaultGroupConfig(groupName, planTier, groupId);
  groupConfig.group_timezone = groupTimezone;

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
               group_id, pool_id, window_type, cap_usd, cap_source, remaining_pct,
               reset_at, accounting_started_at, source, observed_at, updated_at
             )
             SELECT ?, ?, ?, ?, 'preset', NULL, NULL, NULL, NULL, NULL, ?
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

    const [membersRes, devicesRes, windowsRes, groupConfig] = await Promise.all([
      db
        .prepare(
          `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
           FROM members
           WHERE group_id = ?
           ORDER BY joined_at ASC, user_id ASC`,
        )
        .bind(groupId)
        .all<MemberDbRow>(),
      // Q7: covering index active_devices_health
      db
        .prepare(SQL_Q7_ACTIVE_DEVICES_HEALTH)
        .bind(groupId)
        .all<{ user_id: string; last_seen_at: string; logs_flushed_until: string }>(),
      db
        .prepare(
          `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
           FROM quota_windows
           WHERE group_id = ?`,
        )
        .bind(groupId)
        .all<QuotaWindowRecord>(),
      getGroupConfig(db, groupId, { name: groupRow.name, plan_tier: normalizedTier }),
    ]);

    const members = membersRes.results ?? [];
    const devices = devicesRes.results ?? [];
    const winMap = new Map<string, QuotaWindowRecord>();
    for (const w of windowsRes.results ?? []) {
      winMap.set(`${w.pool_id}:${w.window_type}`, w);
    }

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

      for (const m of members) {
        const uid = m.user_id;
        const fairSharePct = round2(alloc.wHat7d[uid] * 100);

        const snap7d: WindowSnapshot = {
          idle: idle7d,
          cap_usd: cap7dRounded,
          cap_source: w7.cap_source,
          official_remaining_pct:
            t7.officialRemainingPct !== null ? round2(t7.officialRemainingPct) : null,
          logged_group_used_pct: round2(loggedGroupUsed7dPct),
          unexplained_pct: alloc.unexp7 !== null ? round2(alloc.unexp7) : null,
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
          cap_usd: cap5hRounded,
          cap_source: w5.cap_source,
          official_remaining_pct:
            t5.officialRemainingPct !== null ? round2(t5.officialRemainingPct) : null,
          logged_group_used_pct: round2(loggedGroupUsed5hPct),
          unexplained_pct: alloc.unexp5 !== null ? round2(alloc.unexp5) : null,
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

const BREAKDOWN_CACHE_KEYS: Record<BreakdownRange, string> = {
  '7d': 'breakdown_cache',
  '5h': 'breakdown_cache:5h',
  today: 'breakdown_cache:today',
  '30d': 'breakdown_cache:30d',
};

const BREAKDOWN_CACHE_TTL_SECONDS: Record<BreakdownRange, number> = {
  '5h': 300,
  today: 300,
  '7d': 900,
  '30d': 1800,
};

/**
 * Cached breakdown + daily trend + public read-only model_rates for GET /v1/breakdown.
 * Uses differentiated TTLs (5h/today: 300s + state_version check, 7d: 900s, 30d: 1800s).
 * If CAS publish loses twice under heavy contention, returns the freshly computed response directly
 * without caching so /v1/breakdown NEVER falsely reports 404.
 */
export async function getOrComputeBreakdown(
  db: D1Database,
  groupId: string,
  nowMs: number,
  forceRecompute = false,
  range: BreakdownRange = '7d',
): Promise<BreakdownResponse | null> {
  const nowIso = toUtcIso(nowMs);
  const cacheKey = BREAKDOWN_CACHE_KEYS[range];
  const checkVersionOnCache = range === '5h' || range === 'today';

  if (!forceRecompute) {
    let val: BreakdownResponse | null = null;
    let currentStateVersion = 0;

    if (checkVersionOnCache) {
      const kvRows = await db
        .prepare(SQL_CONFIG_KV_KEY_AND_STATE_VERSION)
        .bind(groupId, cacheKey)
        .all<{ key: string; value_json: string }>();
      for (const row of kvRows.results ?? []) {
        if (row.key === 'state_version') {
          const parsedVer = Number(row.value_json);
          if (Number.isFinite(parsedVer)) currentStateVersion = Math.trunc(parsedVer);
        } else if (row.key === cacheKey) {
          try {
            val = JSON.parse(row.value_json) as BreakdownResponse;
          } catch {
            val = null;
          }
        }
      }
    } else {
      const cached = await getConfigKv<BreakdownResponse>(db, groupId, cacheKey);
      val = cached?.value ?? null;
    }

    if (
      val &&
      typeof val === 'object' &&
      typeof val.valid_until === 'string' &&
      nowIso < val.valid_until &&
      val.range === range &&
      typeof val.window_start === 'string' &&
      val.window_start.length > 0 &&
      typeof val.window_end === 'string' &&
      val.window_end.length > 0 &&
      (!checkVersionOnCache || val.state_version === currentStateVersion)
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

    const [groupConfig, modelRates, windowsRes] = await Promise.all([
      getGroupConfig(db, groupId, { name: groupRow.name, plan_tier: normalizedTier }),
      getModelRates(db, groupId),
      range === '7d'
        ? db
            .prepare(
              `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
               FROM quota_windows
               WHERE group_id = ? AND window_type = '7d'`,
            )
            .bind(groupId)
            .all<QuotaWindowRecord>()
        : Promise.resolve(null),
    ]);

    const ttlMs = BREAKDOWN_CACHE_TTL_SECONDS[range] * 1000;
    let validUntilMs = nowMs + ttlMs;

    let windowStartIso: string;
    const windowEndIso = nowIso;
    let poolQueryPlans: Array<{ poolId: PoolId; startIso: string }>;

    if (range === '7d') {
      const win7dMap = new Map<PoolId, QuotaWindowRecord>();
      for (const w of windowsRes?.results ?? []) {
        win7dMap.set(w.pool_id, w);
      }
      poolQueryPlans = POOLS.map((poolId) => {
        const w7 = win7dMap.get(poolId);
        const t7 = w7
          ? computeWindowEffectiveTiming(
              w7,
              '7d',
              nowMs,
              groupConfig.fairness.tail_7d_enabled ? groupConfig.fairness.tail_7d_hours * 3600 : 0,
            )
          : null;
        const startIso = t7 ? t7.effectiveStartIso : toUtcIso(nowMs - 7 * 86400 * 1000);
        if (t7?.nextBoundaryMs && t7.nextBoundaryMs > nowMs && t7.nextBoundaryMs < validUntilMs) {
          validUntilMs = t7.nextBoundaryMs;
        }
        return { poolId, startIso };
      });
      windowStartIso = poolQueryPlans.reduce(
        (min, cur) => (cur.startIso < min ? cur.startIso : min),
        poolQueryPlans[0].startIso,
      );
    } else {
      const win = resolveBreakdownWindow(range, nowMs, groupConfig.group_timezone);
      windowStartIso = win.windowStartIso;
      poolQueryPlans = POOLS.map((poolId) => ({ poolId, startIso: windowStartIso }));
      if (range === 'today' || range === '30d') {
        const nextMidnightMs = getNextLocalMidnightMs(nowMs, groupConfig.group_timezone);
        if (nextMidnightMs > nowMs && nextMidnightMs < validUntilMs) {
          validUntilMs = nextMidnightMs;
        }
      }
    }

    const { items, daily } = await queryBreakdownWindow(
      db,
      groupId,
      poolQueryPlans,
      windowEndIso,
      groupConfig.group_timezone,
    );

    if (validUntilMs <= nowMs) {
      validUntilMs = nowMs + 1000;
    }
    const response: BreakdownResponse = {
      group_id: groupId,
      range,
      state_version: stateVersion,
      window_start: windowStartIso,
      window_end: windowEndIso,
      computed_at: nowIso,
      valid_until: toUtcIso(validUntilMs),
      items,
      daily,
      model_rates: modelRates,
    };
    latestResponse = response;

    // P1-4: Conditional CAS publish for per-range breakdown_cache
    const casRes = await db
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, '${cacheKey}', ?, ?
         FROM (SELECT 1)
         WHERE EXISTS (
           SELECT 1 FROM config_kv v
           WHERE v.group_id = ? AND v.key = 'state_version' AND CAST(v.value_json AS INTEGER) = ?
         )
         ON CONFLICT(group_id, key) DO UPDATE
         SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .bind(groupId, JSON.stringify(response), nowIso, groupId, stateVersion)
      .run();

    if ((casRes.meta?.changes ?? 0) > 0) {
      return response;
    }
  }

  return latestResponse;
}
