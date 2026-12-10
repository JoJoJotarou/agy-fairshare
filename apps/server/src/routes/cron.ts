import {
  SQL_CRON_BUMP_USAGE_VERSION_IF_EXPIRED,
  SQL_CRON_EXPIRED_ENROLL_CODES,
  SQL_CRON_GROUPS_RETENTION,
  SQL_CRON_PRUNE_ROLLUPS,
  SQL_CRON_PRUNE_SEGMENTS,
  SQL_CRON_STALE_ALERTS,
  SQL_GLOBAL_KV_GET,
  SQL_GLOBAL_KV_UPSERT,
  SQL_Q11_CRON_EXPIRED_SESSIONS,
} from '../db/queries.js';
import { toUtcIso } from '../defaults.js';
import { floorUtcHour } from '../storage/usageStore.js';
import type { GroupConfig } from '../types.js';

export const MAX_CRON_D1_CALLS = 40; // Strictly under Cloudflare D1 Free 50-call invocation limit
const CRON_SEGMENTS_PER_DELETE = 200;
const CRON_PRUNE_CURSOR_KEY = 'cron_prune_cursor';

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
 * 4. Round-robin per-group retention pruning on WITHOUT ROWID `usage_segments` (200-segment chunks)
 *    + `usage_rollups` using strict `cutoffHour = floorUtcHour(cutoffIso)` so shorter-retention
 *    groups are never starved and unused budget recycles across backlogged groups.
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

  // 4. Deterministic group_id ASC rotating round-robin prune on WITHOUT ROWID usage_segments + usage_rollups
  const sorted = perGroupRetention
    .map((g) => ({
      groupId: g.groupId,
      days: g.days,
      cutoffHour: floorUtcHour(toUtcIso(nowMs - g.days * 86400 * 1000)),
      segDone: false,
      rollDone: false,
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

  while (d1Calls < pruneBudget && queue.some((g) => !g.segDone || !g.rollDone)) {
    let madeProgress = false;
    for (const g of queue) {
      if (d1Calls >= pruneBudget) break;
      if (!g.segDone) {
        if (d1Calls + 2 > pruneBudget) break;
        // Atomically bump groups.usage_version ONLY when expired segments exist,
        // so concurrent backfill rollbacks cannot subtract rollups for cron-deleted segments.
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
    d1_calls: d1Calls,
  };
}
