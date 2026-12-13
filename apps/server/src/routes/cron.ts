import {
  CAP_CYCLES_5H_RETENTION_MS,
  CAP_CYCLES_7D_RETENTION_MS,
  CAP_POINTS_5H_RETENTION_MS,
  CAP_POINTS_7D_RETENTION_MS,
  finalizePendingClosedCyclesCron,
} from '../calibration.js';
import {
  SQL_CRON_BUMP_USAGE_VERSION_IF_EXPIRED,
  SQL_CRON_EXPIRED_ENROLL_CODES,
  SQL_CRON_GROUPS_RETENTION,
  SQL_CRON_LEGACY_CAL_KEYS,
  SQL_CRON_PRUNE_CAP_CYCLES,
  SQL_CRON_PRUNE_CAP_POINTS,
  SQL_CRON_PRUNE_ROLLUPS,
  SQL_CRON_PRUNE_SEGMENTS,
  SQL_CRON_STALE_ALERTS,
  SQL_GLOBAL_KV_GET,
  SQL_GLOBAL_KV_UPSERT,
  SQL_Q11_CRON_EXPIRED_SESSIONS,
} from '../db/queries.js';
import { normalizePlanTier, toUtcIso } from '../defaults.js';
import { floorUtcHour } from '../storage/usageStore.js';
import type { GroupConfig, PlanTier } from '../types.js';

export const MAX_CRON_D1_CALLS = 40; // Strictly under Cloudflare D1 Free 50-call invocation limit
export const CRON_CAL_FINALIZE_MAX_CALLS = 24; // Reserved upper slice for calibration finalization (unused calls recycle to pruning)
const CRON_SEGMENTS_PER_DELETE = 200;
const CRON_PRUNE_CURSOR_KEY = 'cron_prune_cursor';

export interface CronCleanupStats {
  pruned_events: number;
  pruned_sessions: number;
  pruned_enroll_codes: number;
  pruned_legacy_cal_keys: number;
  pruned_cap_points: number;
  pruned_cap_cycles: number;
  finalized_cal_cycles: number;
  d1_calls: number;
}

/**
 * Daily Cron handler (`0 3 * * *`):
 * Strictly bounded within <= 40 D1 calls per invocation (under Cloudflare D1 Free 50-call limit):
 * 1. Q11: Indexed expired web_sessions cleanup (reserved budget, runs FIRST)
 * 2. Indexed expired enroll:* keys cleanup in config_kv with json_valid() guard (runs SECOND)
 * 3. Load per-group retention_days & prune stale alert:* and legacy cal:* / cal2:* / cal3:* / cycle_history_5h keys
 * 4. Finalize pending calibration v4 closed cycles BEFORE retention pruning (unused calls recycle)
 * 5. Round-robin per-group retention pruning on WITHOUT ROWID `usage_segments` (200-segment chunks),
 *    `usage_rollups`, `cap_points` (7d 8 cycles / 5h 48h), and `cap_cycles` (7d 400d / 5h 14d).
 */
export async function runScheduledCleanup(
  db: D1Database,
  nowMs: number = Date.now(),
): Promise<CronCleanupStats> {
  const nowIso = toUtcIso(nowMs);
  let d1Calls = 0;

  // 1. Q11: Indexed cleanup of expired web_sessions (always runs first)
  const sessRes = await db.prepare(SQL_Q11_CRON_EXPIRED_SESSIONS).bind(nowIso).run();
  d1Calls += 1;
  const prunedSessions = sessRes.meta?.changes ?? 0;

  // 2. Indexed cleanup of expired single-use enroll codes with json_valid() guard (0 SCANs)
  const enrollRes = await db.prepare(SQL_CRON_EXPIRED_ENROLL_CODES).bind(nowIso).run();
  d1Calls += 1;
  const prunedEnrollCodes = enrollRes.meta?.changes ?? 0;

  // 3. Load retention_days & plan_tier across ALL groups (active AND archived) via idx_groups_status_created (0 SCANs)
  const groupConfigsRes = await db
    .prepare(SQL_CRON_GROUPS_RETENTION)
    .all<{ group_id: string; plan_tier: string; status: string; value_json: string | null }>();
  d1Calls += 1;

  const perGroupRetention: Array<{ groupId: string; days: number }> = [];
  const activeGroupIds = new Set<string>();
  const planTierByGroup = new Map<string, PlanTier>();
  let maxRetentionDays = 0;
  for (const row of groupConfigsRes.results ?? []) {
    planTierByGroup.set(row.group_id, normalizePlanTier(row.plan_tier));
    if (row.status === 'active') {
      activeGroupIds.add(row.group_id);
    }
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
    await db.prepare(SQL_CRON_STALE_ALERTS).bind(alertCutoffIso).run();
    d1Calls += 1;
  }

  // Lazily delete legacy v1/v2/v3 calibration KV keys ('cal:*', 'cal2:*', 'cal3:*', 'cycle_history_5h') via idx_config_kv_key (0 SCANs; never touches 'cal4:*')
  let prunedLegacyCalKeys = 0;
  if (d1Calls < MAX_CRON_D1_CALLS) {
    const legacyCalRes = await db.prepare(SQL_CRON_LEGACY_CAL_KEYS).run();
    d1Calls += 1;
    prunedLegacyCalKeys = legacyCalRes.meta?.changes ?? 0;
  }

  // 4. Finalize pending calibration v4 closed cycles BEFORE retention pruning using a bounded slice,
  //    so large multi-group pruning can never starve finalization (and unused calls recycle to pruning).
  let finalizedCalCycles = 0;
  if (activeGroupIds.size > 0 && d1Calls < MAX_CRON_D1_CALLS) {
    const calBudget = Math.min(CRON_CAL_FINALIZE_MAX_CALLS, MAX_CRON_D1_CALLS - d1Calls);
    const calFinRes = await finalizePendingClosedCyclesCron(
      db,
      activeGroupIds,
      nowMs,
      calBudget,
      planTierByGroup,
    );
    finalizedCalCycles = calFinRes.finalizedCount;
    d1Calls += calFinRes.d1Calls;
  }

  // Read persistent rotating group cursor so >18 empty groups never starve group #19+
  let lastGroupId: string | null = null;
  if (perGroupRetention.length > 0 && d1Calls < MAX_CRON_D1_CALLS) {
    const cursorRow = await db
      .prepare(SQL_GLOBAL_KV_GET)
      .bind(CRON_PRUNE_CURSOR_KEY)
      .first<{ value_json: string }>();
    d1Calls += 1;
    if (cursorRow?.value_json) {
      try {
        const parsed = JSON.parse(cursorRow.value_json) as { last_group_id?: unknown };
        if (typeof parsed.last_group_id === 'string' && parsed.last_group_id.length > 0) {
          lastGroupId = parsed.last_group_id;
        }
      } catch {
        lastGroupId = null;
      }
    }
  }

  let prunedEvents = 0;
  let prunedCapPoints = 0;
  let prunedCapCycles = 0;

  const capPoints7dCutoffIso = toUtcIso(nowMs - CAP_POINTS_7D_RETENTION_MS);
  const capPoints5hCutoffIso = toUtcIso(nowMs - CAP_POINTS_5H_RETENTION_MS);
  const capCycles7dCutoffIso = toUtcIso(nowMs - CAP_CYCLES_7D_RETENTION_MS);
  const capCycles5hCutoffIso = toUtcIso(nowMs - CAP_CYCLES_5H_RETENTION_MS);

  // 5. Deterministic group_id ASC rotating round-robin prune on WITHOUT ROWID tables:
  //    usage_segments + usage_rollups + cap_points + cap_cycles
  const sorted = perGroupRetention
    .map((g) => ({
      groupId: g.groupId,
      days: g.days,
      cutoffHour: floorUtcHour(toUtcIso(nowMs - g.days * 86400 * 1000)),
      segDone: false,
      rollDone: false,
      calPointsDone: false,
      calCyclesDone: false,
    }))
    .sort((a, b) => (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0));

  let queue = sorted;
  if (lastGroupId !== null && sorted.length > 1) {
    const startIdx = sorted.findIndex((g) => g.groupId > lastGroupId!);
    if (startIdx > 0) {
      queue = [...sorted.slice(startIdx), ...sorted.slice(0, startIdx)];
    }
  }

  const pruneBudget = queue.length > 0 ? MAX_CRON_D1_CALLS - 1 : MAX_CRON_D1_CALLS;
  let lastProcessedGroupId: string | null = null;

  while (
    d1Calls < pruneBudget &&
    queue.some((g) => !g.segDone || !g.rollDone || !g.calPointsDone || !g.calCyclesDone)
  ) {
    let madeProgress = false;
    for (const g of queue) {
      if (d1Calls >= pruneBudget) break;
      if (!g.segDone) {
        if (d1Calls + 2 > pruneBudget) break;
        const [, segRes] = await db.batch([
          db
            .prepare(SQL_CRON_BUMP_USAGE_VERSION_IF_EXPIRED)
            .bind(g.groupId, g.groupId, g.cutoffHour),
          db.prepare(SQL_CRON_PRUNE_SEGMENTS).bind(g.groupId, g.groupId, g.cutoffHour),
        ]);
        d1Calls += 2;
        madeProgress = true;
        lastProcessedGroupId = g.groupId;
        const rows = (segRes?.results ?? []) as Array<{ event_count: number }>;
        for (const r of rows) {
          prunedEvents += Number(r.event_count ?? 0);
        }
        if (rows.length < CRON_SEGMENTS_PER_DELETE) {
          g.segDone = true;
        }
      }
      if (g.segDone && !g.rollDone && d1Calls < pruneBudget) {
        await db.prepare(SQL_CRON_PRUNE_ROLLUPS).bind(g.groupId, g.cutoffHour).run();
        d1Calls += 1;
        madeProgress = true;
        lastProcessedGroupId = g.groupId;
        g.rollDone = true;
      }
      if (g.rollDone && !g.calPointsDone && d1Calls + 2 <= pruneBudget) {
        const [p7Res, p5Res] = await db.batch([
          db.prepare(SQL_CRON_PRUNE_CAP_POINTS).bind(g.groupId, '7d', capPoints7dCutoffIso),
          db.prepare(SQL_CRON_PRUNE_CAP_POINTS).bind(g.groupId, '5h', capPoints5hCutoffIso),
        ]);
        d1Calls += 2;
        prunedCapPoints += (p7Res?.meta?.changes ?? 0) + (p5Res?.meta?.changes ?? 0);
        madeProgress = true;
        lastProcessedGroupId = g.groupId;
        g.calPointsDone = true;
      }
      if (g.calPointsDone && !g.calCyclesDone && d1Calls + 2 <= pruneBudget) {
        const [c7Res, c5Res] = await db.batch([
          db.prepare(SQL_CRON_PRUNE_CAP_CYCLES).bind(g.groupId, '7d', capCycles7dCutoffIso),
          db.prepare(SQL_CRON_PRUNE_CAP_CYCLES).bind(g.groupId, '5h', capCycles5hCutoffIso),
        ]);
        d1Calls += 2;
        prunedCapCycles += (c7Res?.meta?.changes ?? 0) + (c5Res?.meta?.changes ?? 0);
        madeProgress = true;
        lastProcessedGroupId = g.groupId;
        g.calCyclesDone = true;
      }
    }
    if (!madeProgress) break;
  }

  if (lastProcessedGroupId !== null && d1Calls < MAX_CRON_D1_CALLS) {
    await db
      .prepare(SQL_GLOBAL_KV_UPSERT)
      .bind(CRON_PRUNE_CURSOR_KEY, JSON.stringify({ last_group_id: lastProcessedGroupId }), nowIso)
      .run();
    d1Calls += 1;
  }

  return {
    pruned_events: prunedEvents,
    pruned_sessions: prunedSessions,
    pruned_enroll_codes: prunedEnrollCodes,
    pruned_legacy_cal_keys: prunedLegacyCalKeys,
    pruned_cap_points: prunedCapPoints,
    pruned_cap_cycles: prunedCapCycles,
    finalized_cal_cycles: finalizedCalCycles,
    d1_calls: d1Calls,
  };
}
