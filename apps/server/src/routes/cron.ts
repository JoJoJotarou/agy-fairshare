import {
  SQL_CRON_EXPIRED_ENROLL_CODES,
  SQL_CRON_GROUPS_RETENTION,
  SQL_CRON_STALE_ALERTS,
  SQL_Q10_CRON_GLOBAL_PRUNE,
  SQL_Q10_CRON_GROUP_PRUNE,
  SQL_Q11_CRON_EXPIRED_SESSIONS,
} from '../db/queries.js';
import { toUtcIso } from '../defaults.js';
import type { GroupConfig } from '../types.js';

export const MAX_CRON_D1_CALLS = 40; // Strictly under Cloudflare D1 Free 50-call invocation limit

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
 * 2. Indexed expired enroll:* keys cleanup in config_kv with json_valid() guard (runs SECOND)
 * 3. Load per-group retention_days & prune stale alert:* keys
 * 4. Q10 global sweep & 5. per-group shorter-retention sweep with fair quota partitioning
 *    so a large global backlog NEVER starves shorter-retention groups (and unused step 5 quota
 *    is recycled back into step 4).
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

  // 3. Load retention_days across ALL groups (active AND archived) via idx_groups_status_created (0 SCANs)
  const groupConfigsRes = await db
    .prepare(SQL_CRON_GROUPS_RETENTION)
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
    await db.prepare(SQL_CRON_STALE_ALERTS).bind(alertCutoffIso).run();
    d1Calls += 1;
  }

  let prunedEvents = 0;

  const shorterGroups = perGroupRetention.filter((g) => g.days < maxRetentionDays);
  const remainingBudget = Math.max(0, MAX_CRON_D1_CALLS - d1Calls);
  // Reserve fair quota for step 5 whenever shorter-retention groups exist so step 4 never starves step 5
  const reservedForStep5 =
    shorterGroups.length > 0
      ? Math.min(Math.max(shorterGroups.length * 2, 10), Math.floor(remainingBudget / 2))
      : 0;
  const step4Ceiling = MAX_CRON_D1_CALLS - reservedForStep5;

  // 4. Q10: Global indexed 500-row loop using idx_events_ts (capped at step4Ceiling)
  const globalCutoffIso = toUtcIso(nowMs - maxRetentionDays * 86400 * 1000);
  let globalHasMore = false;
  while (d1Calls < step4Ceiling) {
    const res = await db.prepare(SQL_Q10_CRON_GLOBAL_PRUNE).bind(globalCutoffIso).run();
    d1Calls += 1;
    const changes = res.meta?.changes ?? 0;
    prunedEvents += changes;
    if (changes < 500) {
      globalHasMore = false;
      break;
    }
    globalHasMore = true;
  }

  // 5. Per-group indexed sweep via idx_events_group_ts (round-robin across shorter-retention groups)
  if (shorterGroups.length > 0 && d1Calls < MAX_CRON_D1_CALLS) {
    const activeQueue = shorterGroups.map((g) => ({
      groupId: g.groupId,
      cutoffIso: toUtcIso(nowMs - g.days * 86400 * 1000),
      done: false,
    }));
    while (d1Calls < MAX_CRON_D1_CALLS && activeQueue.some((g) => !g.done)) {
      for (const g of activeQueue) {
        if (g.done || d1Calls >= MAX_CRON_D1_CALLS) continue;
        const res = await db.prepare(SQL_Q10_CRON_GROUP_PRUNE).bind(g.groupId, g.cutoffIso).run();
        d1Calls += 1;
        const changes = res.meta?.changes ?? 0;
        prunedEvents += changes;
        if (changes < 500) {
          g.done = true;
        }
      }
    }
  }

  // Recycle any leftover step-5 budget back to step 4 if global backlog still had rows
  if (globalHasMore) {
    while (d1Calls < MAX_CRON_D1_CALLS) {
      const res = await db.prepare(SQL_Q10_CRON_GLOBAL_PRUNE).bind(globalCutoffIso).run();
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
