/**
 * Centralized hot runtime SQL queries & atomic guard clauses.
 * Imported directly by BOTH runtime modules AND tests/sqlite-indexes.test.ts
 * so EXPLAIN QUERY PLAN (0 SCAN + SEARCH) is guaranteed against real production SQL.
 */

export const DEVICE_ACTIVE_GUARD_SQL = ` AND EXISTS (
  SELECT 1 FROM devices d
  JOIN members m ON m.group_id = d.group_id AND m.user_id = d.user_id
  JOIN groups g ON g.group_id = d.group_id
  WHERE d.group_id = ? AND d.device_id = ? AND d.token_hash = ?
    AND d.status = 'active' AND m.status != 'removed' AND g.status = 'active'
)`;

export const DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL = ` AND EXISTS (
  SELECT 1 FROM members m
  JOIN groups g ON g.group_id = m.group_id
  WHERE m.group_id = devices.group_id AND m.user_id = devices.user_id
    AND m.status != 'removed' AND g.status = 'active'
)`;

export function sqlPlaceholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

// Q1: Segmented dual-window aggregation (usage_rollups interior + usage_segments edge hours)
export function buildQ1RollupsSql(edgeHourCount: number): string {
  return `SELECT user_id,
        SUM(CASE WHEN bucket_hour >= ? THEN quota_nano_usd ELSE 0 END) AS quota_nano_7d,
        SUM(CASE WHEN bucket_hour >= ? THEN api_nano_usd ELSE 0 END)   AS api_nano_7d,
        SUM(CASE WHEN bucket_hour >  ? AND bucket_hour >= ? THEN quota_nano_usd ELSE 0 END) AS quota_nano_after_7d_obs,
        SUM(CASE WHEN bucket_hour >= ? THEN input_tokens ELSE 0 END)          AS input_tokens_7d,
        SUM(CASE WHEN bucket_hour >= ? THEN cache_read_tokens ELSE 0 END)     AS cache_read_tokens_7d,
        SUM(CASE WHEN bucket_hour >= ? THEN cache_creation_tokens ELSE 0 END) AS cache_creation_tokens_7d,
        SUM(CASE WHEN bucket_hour >= ? THEN output_tokens ELSE 0 END)         AS output_tokens_7d,
        SUM(CASE WHEN bucket_hour >= ? THEN quota_nano_usd ELSE 0 END) AS quota_nano_5h,
        SUM(CASE WHEN bucket_hour >= ? THEN api_nano_usd ELSE 0 END)   AS api_nano_5h,
        SUM(CASE WHEN bucket_hour >  ? AND bucket_hour >= ? THEN quota_nano_usd ELSE 0 END) AS quota_nano_after_5h_obs,
        SUM(CASE WHEN bucket_hour >= ? THEN input_tokens ELSE 0 END)          AS input_tokens_5h,
        SUM(CASE WHEN bucket_hour >= ? THEN cache_read_tokens ELSE 0 END)     AS cache_read_tokens_5h,
        SUM(CASE WHEN bucket_hour >= ? THEN cache_creation_tokens ELSE 0 END) AS cache_creation_tokens_5h,
        SUM(CASE WHEN bucket_hour >= ? THEN output_tokens ELSE 0 END)         AS output_tokens_5h
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ?
   AND bucket_hour NOT IN (${sqlPlaceholders(edgeHourCount)})
 GROUP BY user_id`;
}

export function buildSegmentsByHoursSql(hourCount: number): string {
  return `SELECT bucket_hour, user_id, events_json
 FROM usage_segments
 WHERE group_id = ? AND bucket_hour IN (${sqlPlaceholders(hourCount)})`;
}

// Q2: Breakdown items & hourly daily trend on interior full hours in usage_rollups
export function buildQ2RollupsItemsSql(excludeHourCount = 0): string {
  const excludeClause =
    excludeHourCount > 0 ? ` AND bucket_hour NOT IN (${sqlPlaceholders(excludeHourCount)})` : '';
  return `SELECT user_id, client_app, model,
        SUM(step_count) AS step_count,
        SUM(input_tokens) AS input_tokens,
        SUM(cache_read_tokens) AS cache_read_tokens,
        SUM(cache_creation_tokens) AS cache_creation_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(api_nano_usd) AS api_nano_usd,
        SUM(quota_nano_usd) AS quota_nano_usd,
        SUM(unpriced_count) AS unpriced_count
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ? AND bucket_hour < ?${excludeClause}
 GROUP BY user_id, client_app, model`;
}

export function buildQ2RollupsDailySql(excludeHourCount = 0): string {
  const excludeClause =
    excludeHourCount > 0 ? ` AND bucket_hour NOT IN (${sqlPlaceholders(excludeHourCount)})` : '';
  return `SELECT bucket_hour,
        SUM(api_nano_usd) AS api_nano_usd,
        SUM(quota_nano_usd) AS quota_nano_usd,
        SUM(input_tokens + cache_read_tokens + cache_creation_tokens + output_tokens) AS total_tokens
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ? AND bucket_hour < ?${excludeClause}
 GROUP BY bucket_hour`;
}

export const SQL_Q2_ROLLUPS_ITEMS = buildQ2RollupsItemsSql(0);

export const SQL_Q2_ROLLUPS_DAILY = buildQ2RollupsDailySql(0);

export const SQL_GROUP_USAGE_VERSION = `SELECT usage_version FROM groups WHERE group_id = ?`;

export const GROUP_WRITE_TOKEN_GUARD_SQL = ` AND EXISTS (
  SELECT 1 FROM groups g_cas
  WHERE g_cas.group_id = ? AND g_cas.usage_version = ? AND g_cas.usage_write_token = ?
)`;

export const SQL_GLOBAL_KV_GET = `SELECT value_json FROM global_kv WHERE key = ?`;

export const SQL_GLOBAL_KV_UPSERT = `INSERT INTO global_kv (key, value_json, updated_at)
 VALUES (?, ?, ?)
 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`;

// Q3: Instant per-user dual-window sum on POST /v1/ingest
export function buildQ3RollupsUserSumSql(edgeHourCount: number): string {
  return `SELECT COALESCE(SUM(CASE WHEN bucket_hour >= ? THEN quota_nano_usd ELSE 0 END), 0) AS quota_nano_7d,
        COALESCE(SUM(CASE WHEN bucket_hour >= ? THEN quota_nano_usd ELSE 0 END), 0) AS quota_nano_5h
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ?
   AND bucket_hour NOT IN (${sqlPlaceholders(edgeHourCount)})
   AND user_id = ?`;
}

export function buildUserSegmentsByHoursSql(hourCount: number): string {
  return `SELECT bucket_hour, batch_id, events_json
 FROM usage_segments
 WHERE group_id = ? AND user_id = ? AND bucket_hour IN (${sqlPlaceholders(hourCount)})`;
}

// Q3b: Pool-low estimated group dual-window sum in [effectiveStartIso, nowIso]
export function buildPoolDualWindowRollupsSql(edgeHourCount: number): string {
  return `SELECT COALESCE(SUM(CASE WHEN bucket_hour >= ? THEN quota_nano_usd ELSE 0 END), 0) AS quota_nano_7d,
        COALESCE(SUM(CASE WHEN bucket_hour >= ? THEN quota_nano_usd ELSE 0 END), 0) AS quota_nano_5h
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ? AND bucket_hour <= ?
   AND bucket_hour NOT IN (${sqlPlaceholders(edgeHourCount)})`;
}

// Q4: Calibration interior rollups delta
export function buildQ4RollupsDeltaSql(edgeHourCount: number): string {
  return `SELECT COALESCE(SUM(quota_nano_usd), 0) AS delta_quota_nano,
        COALESCE(SUM(unpriced_count), 0) AS unpriced_count
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ? AND bucket_hour <= ?
   AND bucket_hour NOT IN (${sqlPlaceholders(edgeHourCount)})`;
}

// Anchor 6-condition no-op gate: check if any usage exists strictly after winRow.observed_at
export const SQL_HAS_USAGE_AFTER_ROLLUPS = `SELECT 1 AS ok FROM usage_rollups WHERE group_id = ? AND pool_id = ? AND bucket_hour > ? LIMIT 1`;
export const SQL_HAS_USAGE_AFTER_SEGMENTS = `SELECT events_json FROM usage_segments WHERE group_id = ? AND bucket_hour = ?`;

// Q5: Authenticate DeviceBearerAuth token & enforce active member/group
export const SQL_Q5_AUTH_DEVICE = `SELECT d.group_id, d.device_id, d.user_id, d.status AS device_status,
        d.os, d.last_seen_at, d.logs_flushed_until, d.clock_skew_ms,
        m.status AS member_status, m.role, g.name AS group_name
 FROM devices d
 JOIN members m ON m.group_id = d.group_id AND m.user_id = d.user_id
 JOIN groups g  ON g.group_id = d.group_id
 WHERE d.token_hash = ?
   AND d.status = 'active'
   AND m.status != 'removed'
   AND g.status = 'active'`;

// Q6: Authenticate WebSessionCookieAuth cookie & load credential binding
export const SQL_Q6_AUTH_WEB_SESSION = `SELECT s.group_id, s.user_id, s.auth_method, s.credential_hash, s.expires_at,
        m.status AS member_status, m.role, m.web_token_hash, g.status AS group_status
 FROM web_sessions s
 LEFT JOIN members m ON m.group_id = s.group_id AND m.user_id = s.user_id
 LEFT JOIN groups g  ON g.group_id = s.group_id
 WHERE s.session_hash = ?
   AND s.expires_at > ?`;

// Q7: Active devices health & flush watermark (covering idx_devices_group_status_seen)
export const SQL_Q7_ACTIVE_DEVICES_HEALTH = `SELECT user_id, last_seen_at, logs_flushed_until
 FROM devices
 WHERE group_id = ? AND status = 'active'
 ORDER BY last_seen_at DESC`;

// Q8: Single quota window lookup (PK)
export const SQL_Q8_QUOTA_WINDOW_SINGLE = `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
 FROM quota_windows
 WHERE group_id = ? AND pool_id = ? AND window_type = ?`;

// Q9: Single config_kv lookup (PK)
export const SQL_Q9_CONFIG_KV_GET = `SELECT value_json, updated_at FROM config_kv WHERE group_id = ? AND key = ?`;

export const SQL_CONFIG_KV_STATE_AND_VERSION = `SELECT key, value_json, updated_at
 FROM config_kv
 WHERE group_id = ? AND key IN ('state_cache', 'state_version')`;

export const SQL_CONFIG_KV_KEY_AND_STATE_VERSION = `SELECT key, value_json, updated_at
 FROM config_kv
 WHERE group_id = ? AND key IN (?, 'state_version')`;

export const SQL_CONFIG_KV_CAL_RANGE = `SELECT key, value_json
 FROM config_kv
 WHERE group_id = ? AND key >= 'cal:' AND key < 'cal;'`;

// Q10: Cron WITHOUT ROWID per-group retention cleanup
export const SQL_CRON_BUMP_USAGE_VERSION_IF_EXPIRED = `UPDATE groups
 SET usage_version = usage_version + 1
 WHERE group_id = ?
   AND EXISTS (
     SELECT 1 FROM usage_segments
     WHERE group_id = ? AND bucket_hour < ?
   )`;

export const SQL_CRON_PRUNE_SEGMENTS = `DELETE FROM usage_segments
 WHERE group_id = ?
   AND (bucket_hour, batch_id) IN (
     SELECT bucket_hour, batch_id
     FROM usage_segments
     WHERE group_id = ? AND bucket_hour < ?
     ORDER BY bucket_hour ASC, batch_id ASC
     LIMIT 200
   )
 RETURNING event_count`;

export const SQL_CRON_PRUNE_ROLLUPS = `DELETE FROM usage_rollups
 WHERE group_id = ? AND pool_id IN ('gemini', '3p') AND bucket_hour < ?`;

// Q11: Cron expired web_sessions cleanup (idx_web_sessions_expires)
export const SQL_Q11_CRON_EXPIRED_SESSIONS = `DELETE FROM web_sessions WHERE expires_at <= ?`;

// Additional hot runtime queries covered by 0-SCAN index verification
export const SQL_GROUPS_LIST_OPERATOR_ACTIVE = `SELECT g.group_id, g.name AS group_name, g.plan_tier, g.status,
        COUNT(DISTINCT CASE WHEN m.status != 'removed' THEN m.user_id END) AS member_count,
        COUNT(DISTINCT CASE WHEN d.status = 'active' THEN d.device_id END) AS device_count,
        kv.value_json AS group_config_json
 FROM groups g
 LEFT JOIN members m ON m.group_id = g.group_id
 LEFT JOIN devices d ON d.group_id = g.group_id
 LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config'
 WHERE g.status = 'active'
 GROUP BY g.group_id, g.name, g.plan_tier, g.status, kv.value_json
 ORDER BY g.created_at ASC, g.group_id ASC`;

export const SQL_GROUPS_LIST_OPERATOR_ALL = `SELECT g.group_id, g.name AS group_name, g.plan_tier, g.status,
        COUNT(DISTINCT CASE WHEN m.status != 'removed' THEN m.user_id END) AS member_count,
        COUNT(DISTINCT CASE WHEN d.status = 'active' THEN d.device_id END) AS device_count,
        kv.value_json AS group_config_json
 FROM groups g
 LEFT JOIN members m ON m.group_id = g.group_id
 LEFT JOIN devices d ON d.group_id = g.group_id
 LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config'
 WHERE g.status IN ('active', 'archived')
 GROUP BY g.group_id, g.name, g.plan_tier, g.status, kv.value_json
 ORDER BY g.created_at ASC, g.group_id ASC`;

export const SQL_GROUP_FIRST_ACTIVE = `SELECT group_id FROM groups WHERE status = 'active' ORDER BY created_at ASC, group_id ASC LIMIT 1`;

export const SQL_ENROLL_LOOKUP_BY_KEY = `SELECT group_id, value_json FROM config_kv WHERE key = ? LIMIT 1`;

export const SQL_MEMBER_WEB_TOKEN_LOOKUP = `SELECT m.group_id, m.user_id, m.role
 FROM members m
 JOIN groups g ON g.group_id = m.group_id
 WHERE m.web_token_hash = ? AND m.status != 'removed' AND m.role != 'admin' AND g.status = 'active'`;

export const SQL_WEB_SESSIONS_DELETE_USER = `DELETE FROM web_sessions WHERE group_id = ? AND user_id = ?`;

export const SQL_ALERT_KV_USER_RANGE = `SELECT key, value_json FROM config_kv WHERE group_id = ? AND key >= ? AND key < ?`;

export const SQL_CRON_GROUPS_RETENTION = `SELECT g.group_id, kv.value_json
 FROM groups g
 LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config'
 WHERE g.status IN ('active', 'archived')`;

export const SQL_CRON_EXPIRED_ENROLL_CODES = `DELETE FROM config_kv
 WHERE key >= 'enroll:' AND key < 'enroll;'
   AND json_valid(value_json) = 1
   AND json_extract(value_json, '$.expires_at') <= ?`;

export const SQL_CRON_STALE_ALERTS = `DELETE FROM config_kv
 WHERE key >= 'alert:' AND key < 'alert;' AND updated_at <= ?`;

export const SQL_BACKFILL_SELECT_DEVICE = `SELECT bucket_hour, batch_id, user_id, device_id, event_count, events_json
 FROM usage_segments
 WHERE group_id = ? AND backfill_id = ? AND user_id = ? AND device_id = ?
 ORDER BY bucket_hour ASC, batch_id ASC
 LIMIT 41`;

export const SQL_BACKFILL_SELECT_ADMIN = `SELECT bucket_hour, batch_id, user_id, device_id, event_count, events_json
 FROM usage_segments
 WHERE group_id = ? AND backfill_id = ?
 ORDER BY bucket_hour ASC, batch_id ASC
 LIMIT 41`;

export function buildRollbackDeleteSegmentsSql(pairCount: number, guardSql = ''): string {
  const pairClauses = Array.from(
    { length: pairCount },
    () => '(bucket_hour = ? AND batch_id = ?)',
  ).join(' OR ');
  return `DELETE FROM usage_segments
 WHERE group_id = ? AND (${pairClauses})${guardSql}
 RETURNING user_id, event_count, events_json`;
}

export function buildRollbackCleanupRollupsSql(hourCount: number, guardSql = ''): string {
  return `DELETE FROM usage_rollups
 WHERE group_id = ? AND pool_id IN ('gemini', '3p') AND bucket_hour IN (${sqlPlaceholders(hourCount)}) AND step_count <= 0${guardSql}`;
}

export const SQL_MEMBER_HAS_USAGE = `SELECT 1 AS ok FROM usage_segments WHERE group_id = ? AND user_id = ? LIMIT 1`;
export const SQL_DEVICE_HAS_USAGE = `SELECT 1 AS ok FROM usage_segments WHERE group_id = ? AND device_id = ? LIMIT 1`;

export const SQL_CONFIG_KV_INVALIDATE_ALL_CACHES = `DELETE FROM config_kv
 WHERE group_id = ? AND (key = 'state_cache' OR (key >= 'breakdown_cache' AND key < 'breakdown_cachf'))`;

export const SQL_CONFIG_KV_INVALIDATE_STATE_AND_7D = `DELETE FROM config_kv
 WHERE group_id = ? AND key IN ('state_cache', 'breakdown_cache')`;

export const SQL_GROUP_MEMBER_DISPLAY_NAMES = `SELECT user_id, display_name FROM members WHERE group_id = ?`;

// Recent segments keyset pagination queries (0 SCAN, PK or idx_segments_group_user_hour)
const RECENT_SEGMENTS_COLS = `bucket_hour, batch_id, user_id, device_id, os, min_ts, max_ts, events_json`;

export const SQL_RECENT_SEGMENTS_GROUP_FIRST = `SELECT ${RECENT_SEGMENTS_COLS}
 FROM usage_segments
 WHERE group_id = ? AND bucket_hour >= ? AND bucket_hour <= ?
 ORDER BY bucket_hour DESC, batch_id DESC
 LIMIT ?`;

export const SQL_RECENT_SEGMENTS_GROUP_NEXT = `SELECT ${RECENT_SEGMENTS_COLS}
 FROM usage_segments
 WHERE group_id = ? AND bucket_hour >= ? AND (bucket_hour, batch_id) < (?, ?)
 ORDER BY bucket_hour DESC, batch_id DESC
 LIMIT ?`;

export const SQL_RECENT_SEGMENTS_USER_FIRST = `SELECT ${RECENT_SEGMENTS_COLS}
 FROM usage_segments
 WHERE group_id = ? AND user_id = ? AND bucket_hour >= ? AND bucket_hour <= ?
 ORDER BY bucket_hour DESC, batch_id DESC
 LIMIT ?`;

export const SQL_RECENT_SEGMENTS_USER_NEXT = `SELECT ${RECENT_SEGMENTS_COLS}
 FROM usage_segments
 WHERE group_id = ? AND user_id = ? AND bucket_hour >= ? AND (bucket_hour, batch_id) < (?, ?)
 ORDER BY bucket_hour DESC, batch_id DESC
 LIMIT ?`;

export const SQL_RECENT_SEGMENTS_GROUP_HOUR_NEXT = `SELECT ${RECENT_SEGMENTS_COLS}
 FROM usage_segments
 WHERE group_id = ? AND bucket_hour = ? AND batch_id < ?
 ORDER BY batch_id DESC
 LIMIT ?`;

export const SQL_RECENT_SEGMENTS_USER_HOUR_NEXT = `SELECT ${RECENT_SEGMENTS_COLS}
 FROM usage_segments
 WHERE group_id = ? AND user_id = ? AND bucket_hour = ? AND batch_id < ?
 ORDER BY batch_id DESC
 LIMIT ?`;
