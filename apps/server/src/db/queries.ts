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

// Q1: Single-pass dual-window aggregation + post-snapshot spend + 4-bucket tokens (covering idx_events_group_pool_ts)
export const SQL_Q1_POOL_DUAL_WINDOW_AGG = `SELECT user_id,
        SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END) AS quota_usd_7d,
        SUM(CASE WHEN event_ts >= ? THEN api_usd ELSE 0 END)   AS api_usd_7d,
        SUM(CASE WHEN event_ts >  ? AND event_ts >= ? THEN quota_usd ELSE 0 END) AS quota_usd_after_7d_obs,
        SUM(CASE WHEN event_ts >= ? THEN input_tokens ELSE 0 END)          AS input_tokens_7d,
        SUM(CASE WHEN event_ts >= ? THEN cache_read_tokens ELSE 0 END)     AS cache_read_tokens_7d,
        SUM(CASE WHEN event_ts >= ? THEN cache_creation_tokens ELSE 0 END) AS cache_creation_tokens_7d,
        SUM(CASE WHEN event_ts >= ? THEN output_tokens ELSE 0 END)         AS output_tokens_7d,
        SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END) AS quota_usd_5h,
        SUM(CASE WHEN event_ts >= ? THEN api_usd ELSE 0 END)   AS api_usd_5h,
        SUM(CASE WHEN event_ts >  ? AND event_ts >= ? THEN quota_usd ELSE 0 END) AS quota_usd_after_5h_obs,
        SUM(CASE WHEN event_ts >= ? THEN input_tokens ELSE 0 END)          AS input_tokens_5h,
        SUM(CASE WHEN event_ts >= ? THEN cache_read_tokens ELSE 0 END)     AS cache_read_tokens_5h,
        SUM(CASE WHEN event_ts >= ? THEN cache_creation_tokens ELSE 0 END) AS cache_creation_tokens_5h,
        SUM(CASE WHEN event_ts >= ? THEN output_tokens ELSE 0 END)         AS output_tokens_5h
 FROM usage_events
 WHERE group_id = ? AND pool_id = ? AND event_ts >= ?
 GROUP BY user_id`;

// Q2: 7d breakdown by (user_id, client_app, model)
export const SQL_Q2_POOL_7D_BREAKDOWN = `SELECT user_id, client_app, model, COUNT(*) AS step_count,
        SUM(input_tokens) AS input_tokens,
        SUM(cache_read_tokens) AS cache_read_tokens,
        SUM(cache_creation_tokens) AS cache_creation_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(api_usd) AS api_usd, SUM(quota_usd) AS quota_usd, SUM(is_unpriced) AS unpriced_count
 FROM usage_events
 WHERE group_id = ? AND pool_id = ? AND event_ts >= ? AND event_ts <= ?
 GROUP BY user_id, client_app, model`;

// Q3: Instant per-user dual-window sum on POST /v1/ingest (covering idx_events_group_user_pool_ts)
export const SQL_Q3_USER_POOL_DUAL_WINDOW_SUM = `SELECT COALESCE(SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END), 0.0) AS quota_usd_7d,
        COALESCE(SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END), 0.0) AS quota_usd_5h
 FROM usage_events
 WHERE group_id = ? AND user_id = ? AND pool_id = ? AND event_ts >= ?`;

// Q3b: Pool-low estimated group dual-window sum in [effectiveStartIso, nowIso] (covering idx_events_group_pool_ts)
export const SQL_POOL_DUAL_WINDOW_QUOTA_SUM = `SELECT COALESCE(SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END), 0.0) AS quota_usd_7d,
        COALESCE(SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END), 0.0) AS quota_usd_5h
 FROM usage_events
 WHERE group_id = ? AND pool_id = ? AND event_ts >= ? AND event_ts <= ?`;

// Q4: Calibration quiet-margin & delta query (covering idx_events_group_pool_ts)
export const SQL_Q4_CALIBRATION_QUIET_AND_DELTA = `SELECT COALESCE(SUM(CASE WHEN event_ts >= ? AND event_ts <= ? THEN 1 ELSE 0 END), 0) AS quiet1_events,
        COALESCE(SUM(CASE WHEN event_ts >= ? AND event_ts <= ? THEN 1 ELSE 0 END), 0) AS quiet2_events,
        COALESCE(SUM(CASE WHEN event_ts >  ? AND event_ts <= ? THEN quota_usd ELSE 0 END), 0.0) AS delta_quota_usd,
        COALESCE(SUM(CASE WHEN event_ts >  ? AND event_ts <= ? THEN is_unpriced ELSE 0 END), 0) AS unpriced_count
 FROM usage_events
 WHERE group_id = ? AND pool_id = ? AND event_ts >= ? AND event_ts <= ?`;

// Q5: Authenticate DeviceBearerAuth token & enforce active member/group
export const SQL_Q5_AUTH_DEVICE = `SELECT d.group_id, d.device_id, d.user_id, d.status AS device_status, m.status AS member_status, m.role, g.name AS group_name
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

// Q10: Cron global 500-row retention delete (idx_events_ts)
export const SQL_Q10_CRON_GLOBAL_PRUNE = `DELETE FROM usage_events
 WHERE rowid IN (
   SELECT rowid FROM usage_events
   WHERE event_ts < ?
   LIMIT 500
 )`;

// Q10b: Cron per-group 500-row retention delete (idx_events_group_ts)
export const SQL_Q10_CRON_GROUP_PRUNE = `DELETE FROM usage_events
 WHERE rowid IN (
   SELECT rowid FROM usage_events
   WHERE group_id = ? AND event_ts < ?
   LIMIT 500
 )`;

// Q11: Cron expired web_sessions cleanup (idx_web_sessions_expires)
export const SQL_Q11_CRON_EXPIRED_SESSIONS = `DELETE FROM web_sessions WHERE expires_at <= ?`;

// Q12: 15-minute UTC buckets on covering index for group_timezone daily trend
export const SQL_Q12_POOL_7D_DAILY = `SELECT substr(event_ts, 1, 14) || CASE
          WHEN CAST(substr(event_ts, 15, 2) AS INTEGER) < 15 THEN '00'
          WHEN CAST(substr(event_ts, 15, 2) AS INTEGER) < 30 THEN '15'
          WHEN CAST(substr(event_ts, 15, 2) AS INTEGER) < 45 THEN '30'
          ELSE '45'
        END || ':00Z' AS bucket_utc,
        SUM(api_usd) AS api_usd,
        SUM(quota_usd) AS quota_usd,
        SUM(input_tokens + cache_read_tokens + cache_creation_tokens + output_tokens) AS total_tokens
 FROM usage_events
 WHERE group_id = ? AND pool_id = ? AND event_ts >= ? AND event_ts <= ?
 GROUP BY bucket_utc`;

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

export const SQL_BACKFILL_DELETE_DEVICE = `DELETE FROM usage_events
 WHERE group_id = ? AND backfill_id = ? AND user_id = ? AND device_id = ?${DEVICE_ACTIVE_GUARD_SQL}
 RETURNING pool_id`;

export const SQL_MEMBER_HAS_USAGE = `SELECT 1 AS ok FROM usage_events WHERE group_id = ? AND user_id = ? LIMIT 1`;

export const SQL_CONFIG_KV_INVALIDATE_ALL_CACHES = `DELETE FROM config_kv
 WHERE group_id = ? AND (key = 'state_cache' OR (key >= 'breakdown_cache' AND key < 'breakdown_cachf'))`;

export const SQL_GROUP_MEMBER_DISPLAY_NAMES = `SELECT user_id, display_name FROM members WHERE group_id = ?`;

export const SQL_GROUP_DEVICE_OS = `SELECT device_id, os FROM devices WHERE group_id = ?`;

const RECENT_EVENTS_SELECT_COLS = `event_id, event_ts, user_id, device_id, model, pool_id, client_app,
        input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
        api_usd, quota_usd, quota_multiplier`;

function buildRecentEventsSql(opts: {
  hasUser: boolean;
  hasPool: boolean;
  hasCursor: boolean;
}): string {
  const filters = ['group_id = ?'];
  if (opts.hasUser) filters.push('user_id = ?');
  if (opts.hasPool) filters.push('pool_id = ?');
  filters.push('event_ts >= ?', 'event_ts <= ?');
  if (opts.hasCursor) filters.push('(event_ts < ? OR (event_ts = ? AND event_id < ?))');
  return `SELECT ${RECENT_EVENTS_SELECT_COLS}
 FROM usage_events
 WHERE ${filters.join(' AND ')}
 ORDER BY event_ts DESC, event_id DESC
 LIMIT ?`;
}

export const SQL_RECENT_EVENTS_ALL = buildRecentEventsSql({
  hasUser: false,
  hasPool: false,
  hasCursor: false,
});
export const SQL_RECENT_EVENTS_ALL_CURSOR = buildRecentEventsSql({
  hasUser: false,
  hasPool: false,
  hasCursor: true,
});
export const SQL_RECENT_EVENTS_BY_POOL = buildRecentEventsSql({
  hasUser: false,
  hasPool: true,
  hasCursor: false,
});
export const SQL_RECENT_EVENTS_BY_POOL_CURSOR = buildRecentEventsSql({
  hasUser: false,
  hasPool: true,
  hasCursor: true,
});
export const SQL_RECENT_EVENTS_BY_USER = buildRecentEventsSql({
  hasUser: true,
  hasPool: false,
  hasCursor: false,
});
export const SQL_RECENT_EVENTS_BY_USER_CURSOR = buildRecentEventsSql({
  hasUser: true,
  hasPool: false,
  hasCursor: true,
});
export const SQL_RECENT_EVENTS_BY_USER_POOL = buildRecentEventsSql({
  hasUser: true,
  hasPool: true,
  hasCursor: false,
});
export const SQL_RECENT_EVENTS_BY_USER_POOL_CURSOR = buildRecentEventsSql({
  hasUser: true,
  hasPool: true,
  hasCursor: true,
});

export function selectRecentEventsSql(opts: {
  hasUser: boolean;
  hasPool: boolean;
  hasCursor: boolean;
}): string {
  if (opts.hasUser && opts.hasPool) {
    return opts.hasCursor ? SQL_RECENT_EVENTS_BY_USER_POOL_CURSOR : SQL_RECENT_EVENTS_BY_USER_POOL;
  }
  if (opts.hasUser) {
    return opts.hasCursor ? SQL_RECENT_EVENTS_BY_USER_CURSOR : SQL_RECENT_EVENTS_BY_USER;
  }
  if (opts.hasPool) {
    return opts.hasCursor ? SQL_RECENT_EVENTS_BY_POOL_CURSOR : SQL_RECENT_EVENTS_BY_POOL;
  }
  return opts.hasCursor ? SQL_RECENT_EVENTS_ALL_CURSOR : SQL_RECENT_EVENTS_ALL;
}
