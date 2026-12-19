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
  return `SELECT bucket_hour, user_id,
        SUM(api_nano_usd) AS api_nano_usd,
        SUM(quota_nano_usd) AS quota_nano_usd,
        SUM(input_tokens + cache_read_tokens + cache_creation_tokens + output_tokens) AS total_tokens
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ? AND bucket_hour < ?${excludeClause}
 GROUP BY bucket_hour, user_id`;
}

export const SQL_Q2_ROLLUPS_ITEMS = buildQ2RollupsItemsSql(0);

export const SQL_Q2_ROLLUPS_DAILY = buildQ2RollupsDailySql(0);

export const SQL_GROUP_USAGE_VERSION = `SELECT usage_version FROM groups WHERE group_id = ?`;

export const GROUP_WRITE_TOKEN_GUARD_SQL = ` AND EXISTS (
  SELECT 1 FROM groups g_cas
  WHERE g_cas.group_id = ? AND g_cas.usage_version = ? AND g_cas.usage_write_token = ?
)`;

export const SQL_GLOBAL_KV_GET = `SELECT value_json FROM global_kv WHERE key = ?`;

export const SQL_GLOBAL_KV_DELETE = `DELETE FROM global_kv WHERE key = ?`;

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

// Q4: Calibration v3 cumulative interior rollups (PK prefix range on usage_rollups)
export function buildCalibrationCumulativeRollupsSql(edgeHourCount: number): string {
  return `SELECT COALESCE(SUM(quota_nano_usd), 0) AS total_quota_nano
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ? AND bucket_hour <= ?
   AND bucket_hour NOT IN (${sqlPlaceholders(edgeHourCount)})`;
}

// Q4b: Single-pass Calibration v3 pre-trust + post-trust settled + post-trust received interior rollups
export function buildCalibrationWindowRollupsSql(edgeHourCount: number): string {
  return `SELECT COALESCE(SUM(CASE WHEN bucket_hour < ? THEN quota_nano_usd ELSE 0 END), 0) AS pre_nano,
        COALESCE(SUM(CASE WHEN bucket_hour > ? AND bucket_hour < ? THEN quota_nano_usd ELSE 0 END), 0) AS post_settled_nano,
        COALESCE(SUM(CASE WHEN bucket_hour > ? AND bucket_hour < ? THEN quota_nano_usd ELSE 0 END), 0) AS post_received_nano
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
        m.person_id, m.status AS member_status, m.role, g.name AS group_name
 FROM devices d
 JOIN members m ON m.group_id = d.group_id AND m.user_id = d.user_id
 JOIN groups g  ON g.group_id = d.group_id
 WHERE d.token_hash = ?
   AND d.status = 'active'
   AND m.status != 'removed'
   AND g.status = 'active'`;

// Q6: Authenticate WebSessionCookieAuth cookie & load person credential binding
export const SQL_Q6_AUTH_WEB_SESSION = `SELECT s.person_id, s.group_id, s.user_id, s.auth_method, s.credential_hash, s.expires_at,
        p.is_operator AS person_is_operator, p.web_token_hash AS person_web_token_hash
 FROM web_sessions s
 LEFT JOIN persons p ON p.person_id = s.person_id
 WHERE s.session_hash = ?
   AND s.expires_at > ?`;

// Q7: Active devices health, enrollment time & flush watermark (idx_devices_group_status_seen)
export const SQL_Q7_ACTIVE_DEVICES_HEALTH = `SELECT user_id, enrolled_at, last_seen_at, logs_flushed_until
 FROM devices
 WHERE group_id = ? AND status = 'active'
 ORDER BY last_seen_at DESC`;

// Q7b: Group member roster for calibration readiness (PK lookup)
export const SQL_GROUP_MEMBERS_COVERAGE = `SELECT user_id, status, joined_at
 FROM members
 WHERE group_id = ?`;

// Q7c: All group devices for calibration readiness & flush checks (PK prefix lookup on (group_id, device_id))
export const SQL_GROUP_DEVICES_COVERAGE = `SELECT device_id, user_id, status, agent_version, enrolled_at, last_seen_at, logs_flushed_until
 FROM devices
 WHERE group_id = ?`;

// Q8: Single quota window lookup (PK)
export const SQL_Q8_QUOTA_WINDOW_SINGLE = `SELECT pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct, reset_at, accounting_started_at, source, observed_at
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

export const SQL_CONFIG_KV_CAL4_RANGE = `SELECT key, value_json
 FROM config_kv
 WHERE group_id = ? AND key >= 'cal4:' AND key < 'cal4;'`;

export const SQL_CONFIG_KV_CYCLE_HISTORY_7D = `SELECT key, value_json
 FROM config_kv
 WHERE group_id = ? AND key = 'cycle_history_7d'`;

// Calibration v3 formal tables (cap_cycles, cap_points) — all 0-SCAN WITHOUT ROWID PK lookups/ranges
export const SQL_CAP_CYCLES_PREV_FINALIZED = `SELECT cap_usd, cycle_start_at
 FROM cap_cycles
 WHERE group_id = ? AND pool_id = ? AND window_type = ?
   AND cycle_start_at < ? AND finalized_at IS NOT NULL
 ORDER BY cycle_start_at DESC
 LIMIT 1`;

export const SQL_CAP_CYCLES_LATEST_BEFORE = `SELECT cap_usd, cycle_start_at, finalized_at
 FROM cap_cycles
 WHERE group_id = ? AND pool_id = ? AND window_type = ?
   AND cycle_start_at < ?
 ORDER BY cycle_start_at DESC
 LIMIT 1`;

export const SQL_CONFIG_KV_CAL4_ALL = `SELECT key, value_json
 FROM config_kv
 WHERE group_id = ? AND key IN ('cal4:gemini:5h', 'cal4:gemini:7d', 'cal4:3p:5h', 'cal4:3p:7d')`;

export const SQL_CAP_CYCLES_SINGLE = `SELECT pool_id, window_type, cycle_start_at, cycle_end_at, trust_start_at, p_trust_pct,
        prior_cap_usd, prior_rel_sd, prior_source, cap_usd, rel_sd,
        u_post_usd, p_post_pct, pre_trust_gap_pct, deviation_pct, finalized_at, updated_at
 FROM cap_cycles
 WHERE group_id = ? AND pool_id = ? AND window_type = ? AND cycle_start_at = ?`;

export const SQL_CAP_CYCLES_LATEST_ONE = `SELECT pool_id, window_type, cycle_start_at, cycle_end_at, trust_start_at, p_trust_pct,
        prior_cap_usd, prior_rel_sd, prior_source, cap_usd, rel_sd,
        u_post_usd, p_post_pct, pre_trust_gap_pct, deviation_pct, finalized_at, updated_at
 FROM cap_cycles
 WHERE group_id = ? AND pool_id = ? AND window_type = ?
 ORDER BY cycle_start_at DESC
 LIMIT 1`;

export const SQL_CAP_CYCLES_RECENT = `SELECT pool_id, window_type, cycle_start_at, cycle_end_at, trust_start_at, p_trust_pct,
        prior_cap_usd, prior_rel_sd, prior_source, cap_usd, rel_sd,
        u_post_usd, p_post_pct, pre_trust_gap_pct, deviation_pct, finalized_at, updated_at
 FROM cap_cycles
 WHERE group_id = ? AND pool_id = ? AND window_type = ?
 ORDER BY cycle_start_at DESC
 LIMIT 16`;

export const SQL_CAP_POINTS_FOR_CYCLE = `SELECT point_at, cap_usd, rel_sd, p_used_pct, p_post_pct, u_post_usd,
        syncing_pct, pre_trust_gap_pct, alert, not_joined_count
 FROM cap_points
 WHERE group_id = ? AND pool_id = ? AND window_type = ? AND cycle_start_at = ?
 ORDER BY point_at ASC`;

export const SQL_CRON_PRUNE_CAP_POINTS = `DELETE FROM cap_points
 WHERE group_id = ? AND pool_id IN ('gemini', '3p') AND window_type = ? AND cycle_start_at < ?`;

export const SQL_CRON_PRUNE_CAP_CYCLES = `DELETE FROM cap_cycles
 WHERE group_id = ? AND pool_id IN ('gemini', '3p') AND window_type = ? AND cycle_start_at < ?`;

export function buildCapCycleUpsertWithGuardSql(guardSql = ''): string {
  return `INSERT INTO cap_cycles (
   group_id, pool_id, window_type, cycle_start_at, cycle_end_at,
   trust_start_at, p_trust_pct, prior_cap_usd, prior_rel_sd, prior_source,
   cap_usd, rel_sd, u_post_usd, p_post_pct, pre_trust_gap_pct,
   deviation_pct, finalized_at, updated_at
 )
 SELECT g.group_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
 FROM groups g
 WHERE g.group_id = ?${guardSql}
 ON CONFLICT(group_id, pool_id, window_type, cycle_start_at) DO UPDATE SET
   cycle_end_at = COALESCE(excluded.cycle_end_at, cap_cycles.cycle_end_at),
   trust_start_at = excluded.trust_start_at,
   p_trust_pct = excluded.p_trust_pct,
   prior_cap_usd = excluded.prior_cap_usd,
   prior_rel_sd = excluded.prior_rel_sd,
   prior_source = excluded.prior_source,
   cap_usd = excluded.cap_usd,
   rel_sd = excluded.rel_sd,
   u_post_usd = excluded.u_post_usd,
   p_post_pct = excluded.p_post_pct,
   pre_trust_gap_pct = excluded.pre_trust_gap_pct,
   deviation_pct = excluded.deviation_pct,
   finalized_at = COALESCE(cap_cycles.finalized_at, excluded.finalized_at),
   updated_at = excluded.updated_at
 WHERE cap_cycles.finalized_at IS NULL`;
}

export function buildCapCycleStampFinalizedWithGuardSql(guardSql = ''): string {
  return `UPDATE cap_cycles
 SET cycle_end_at = COALESCE(cycle_end_at, ?),
     finalized_at = ?,
     updated_at = ?
 WHERE group_id = ? AND pool_id = ? AND window_type = ? AND cycle_start_at = ?
   AND finalized_at IS NULL${guardSql}`;
}

export function buildCapPointUpsertWithGuardSql(guardSql = ''): string {
  return `INSERT INTO cap_points (
   group_id, pool_id, window_type, cycle_start_at, point_at,
   cap_usd, rel_sd, p_used_pct, p_post_pct, u_post_usd,
   syncing_pct, pre_trust_gap_pct, alert, not_joined_count
 )
 SELECT g.group_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
 FROM groups g
 WHERE g.group_id = ?${guardSql}
 ON CONFLICT(group_id, pool_id, window_type, cycle_start_at, point_at) DO UPDATE SET
   cap_usd = excluded.cap_usd,
   rel_sd = excluded.rel_sd,
   p_used_pct = excluded.p_used_pct,
   p_post_pct = excluded.p_post_pct,
   u_post_usd = excluded.u_post_usd,
   syncing_pct = excluded.syncing_pct,
   pre_trust_gap_pct = excluded.pre_trust_gap_pct,
   alert = excluded.alert,
   not_joined_count = excluded.not_joined_count`;
}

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

export const SQL_GROUP_SUMMARY_BY_ID = `SELECT g.group_id, g.name AS group_name, g.plan_tier, g.status,
        COUNT(DISTINCT CASE WHEN m.status != 'removed' THEN m.user_id END) AS member_count,
        COUNT(DISTINCT CASE WHEN d.status = 'active' THEN d.device_id END) AS device_count,
        kv.value_json AS group_config_json
 FROM groups g
 LEFT JOIN members m ON m.group_id = g.group_id
 LEFT JOIN devices d ON d.group_id = g.group_id
 LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config'
 WHERE g.group_id = ? AND g.status = 'active'
 GROUP BY g.group_id, g.name, g.plan_tier, g.status, kv.value_json`;

export const SQL_GROUP_FIRST_ACTIVE = `SELECT group_id FROM groups WHERE status = 'active' ORDER BY created_at ASC, group_id ASC LIMIT 1`;

export const SQL_ENROLL_LOOKUP_BY_KEY = `SELECT group_id, value_json FROM config_kv WHERE key = ? LIMIT 1`;

// Persons & single-link authentication queries (all 0-SCAN via PK / idx_persons_list / idx_members_person_status / idx_members_email)
export const SQL_PERSON_BY_ID = `SELECT person_id, display_name, is_operator, name_customized, web_token_hash, prefs_json, created_at, updated_at
 FROM persons
 WHERE person_id = ?`;

export const SQL_PERSON_WEB_TOKEN_LOOKUP = `SELECT person_id, display_name, is_operator, web_token_hash
 FROM persons
 WHERE web_token_hash = ? AND is_operator = 0`;

export const SQL_PERSON_ACTIVE_MEMBER_SESSIONS = `SELECT m.group_id, m.user_id, m.role, m.status AS member_status, g.created_at AS group_created_at
 FROM members m
 JOIN groups g ON g.group_id = m.group_id
 WHERE m.person_id = ?
   AND m.status IN ('active', 'paused')
   AND m.role != 'admin'
   AND g.status = 'active'
 ORDER BY g.created_at ASC, g.group_id ASC`;

export const SQL_PERSON_ACTIVE_GROUP_IDS = `SELECT DISTINCT m.group_id
 FROM members m
 JOIN groups g ON g.group_id = m.group_id
 WHERE m.person_id = ?
   AND m.status IN ('active', 'paused')
   AND g.status = 'active'`;

export const SQL_PERSON_ALL_SEATS = `SELECT group_id, user_id, status, role, google_email
 FROM members
 WHERE person_id = ?
   AND status IN ('active', 'paused', 'removed')`;

export const SQL_PERSONS_LIST = `SELECT person_id, display_name, is_operator, name_customized, web_token_hash, prefs_json, created_at, updated_at
 FROM persons
 WHERE is_operator IN (0, 1)
 ORDER BY is_operator DESC, created_at ASC, person_id ASC`;

export const SQL_PERSONS_ALL_EMAILS = `SELECT pe.person_id, pe.email, pe.created_at
 FROM persons p
 JOIN person_emails pe ON pe.person_id = p.person_id
 WHERE p.is_operator IN (0, 1)
 ORDER BY p.is_operator DESC, p.created_at ASC, p.person_id ASC, pe.created_at ASC, pe.email ASC`;

export const SQL_PERSONS_ALL_NON_REMOVED_MEMBERSHIPS = `SELECT m.person_id, m.group_id, m.user_id, m.google_email, m.role, m.status, m.share_weight,
        g.name AS group_name, g.status AS group_status
 FROM persons p
 JOIN members m ON m.person_id = p.person_id
 JOIN groups g ON g.group_id = m.group_id
 WHERE p.is_operator IN (0, 1)
   AND m.status IN ('active', 'paused')
 ORDER BY g.created_at ASC, g.group_id ASC, m.joined_at ASC, m.user_id ASC`;

export const SQL_PERSON_EMAILS_BY_PERSON = `SELECT email, created_at
 FROM person_emails
 WHERE person_id = ?
 ORDER BY created_at ASC, email ASC`;

export const SQL_PERSON_NON_REMOVED_MEMBERSHIPS = `SELECT m.person_id, m.group_id, m.user_id, m.google_email, m.role, m.status, m.share_weight,
        g.name AS group_name, g.status AS group_status
 FROM members m
 JOIN groups g ON g.group_id = m.group_id
 WHERE m.person_id = ?
   AND m.status IN ('active', 'paused')
 ORDER BY g.created_at ASC, g.group_id ASC, m.joined_at ASC, m.user_id ASC`;

export function buildGroupActiveWeightsSumSql(groupCount: number): string {
  return `SELECT group_id,
        COALESCE(SUM(CASE WHEN status = 'active' AND share_weight > 0 THEN share_weight ELSE 0 END), 0) AS active_weight_sum
 FROM members
 WHERE group_id IN (${sqlPlaceholders(groupCount)})
 GROUP BY group_id`;
}

export const SQL_PERSON_EMAIL_OWNER = `SELECT email, person_id FROM person_emails WHERE email = ?`;

export function buildPersonEmailsOwnerInSql(emailCount: number): string {
  return `SELECT email, person_id FROM person_emails WHERE email IN (${sqlPlaceholders(emailCount)})`;
}

export const SQL_ACTIVE_EMAIL_CONFLICT = `SELECT m.group_id, m.user_id, g.name AS group_name
 FROM members m
 JOIN groups g ON g.group_id = m.group_id
 WHERE m.google_email = ?
   AND m.status != 'removed'
   AND g.status = 'active'
   AND NOT (m.group_id = ? AND m.user_id = ?)
 LIMIT 1`;

export const SQL_GROUP_RESTORE_EMAIL_CONFLICT = `SELECT m_self.google_email, m_other.group_id AS conflict_group_id, g_other.name AS conflict_group_name
 FROM members m_self
 JOIN members m_other ON m_other.google_email = m_self.google_email
 JOIN groups g_other ON g_other.group_id = m_other.group_id
 WHERE m_self.group_id = ?
   AND m_self.status != 'removed'
   AND m_self.google_email IS NOT NULL
   AND m_other.group_id != ?
   AND m_other.status != 'removed'
   AND g_other.status = 'active'
 LIMIT 1`;

export function buildActiveEmailExclusivityGuard(
  email: string | null,
  excludeGroupId: string,
  excludeUserId: string,
): { sql: string; binds: unknown[] } {
  if (!email) return { sql: '', binds: [] };
  return {
    sql: ` AND NOT EXISTS (
      SELECT 1 FROM members m_em
      JOIN groups g_em ON g_em.group_id = m_em.group_id
      WHERE m_em.google_email = ?
        AND m_em.status != 'removed'
        AND g_em.status = 'active'
        AND NOT (m_em.group_id = ? AND m_em.user_id = ?)
    )`,
    binds: [email, excludeGroupId, excludeUserId],
  };
}

export function buildPersonEmailOwnershipGuard(
  email: string | null,
  personId: string,
): { sql: string; binds: unknown[] } {
  if (!email) return { sql: '', binds: [] };
  return {
    sql: ` AND NOT EXISTS (
      SELECT 1 FROM person_emails pe_own
      WHERE pe_own.email = ? AND pe_own.person_id != ?
    )`,
    binds: [email, personId],
  };
}

export function buildGroupRestoreEmailGuard(groupId: string): { sql: string; binds: unknown[] } {
  return {
    sql: ` AND NOT EXISTS (
      SELECT 1 FROM members m_self
      JOIN members m_other ON m_other.google_email = m_self.google_email
      JOIN groups g_other ON g_other.group_id = m_other.group_id
      WHERE m_self.group_id = ?
        AND m_self.status != 'removed'
        AND m_self.google_email IS NOT NULL
        AND m_other.group_id != ?
        AND m_other.status != 'removed'
        AND g_other.status = 'active'
    )`,
    binds: [groupId, groupId],
  };
}

export const SQL_GROUP_MEMBERS_WITH_PERSON = `SELECT m.group_id, m.user_id, m.person_id, m.display_name, m.google_email,
        m.role, m.status, m.share_weight,
        CASE WHEN p.is_operator = 0 THEN p.web_token_hash ELSE NULL END AS web_token_hash,
        m.joined_at, m.created_at
 FROM members m
 JOIN persons p ON p.person_id = m.person_id
 WHERE m.group_id = ?
 ORDER BY m.joined_at ASC, m.user_id ASC`;

export const SQL_MEMBER_WITH_PERSON_SINGLE = `SELECT m.group_id, m.user_id, m.person_id, m.display_name, m.google_email,
        m.role, m.status, m.share_weight,
        CASE WHEN p.is_operator = 0 THEN p.web_token_hash ELSE NULL END AS web_token_hash,
        m.joined_at, m.created_at
 FROM members m
 JOIN persons p ON p.person_id = m.person_id
 WHERE m.group_id = ? AND m.user_id = ?`;

export const SQL_MEMBER_BY_GROUP_PERSON_ACTIVE = `SELECT user_id
 FROM members
 WHERE group_id = ? AND person_id = ? AND status != 'removed'`;

export const SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON = `UPDATE members
 SET display_name = ?
 WHERE person_id = ? AND status IN ('active', 'paused')`;

export const SQL_WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS = `DELETE FROM web_sessions
 WHERE person_id = ? AND auth_method = 'member_link'`;

export const SQL_WEB_SESSIONS_DELETE_PERSON_IF_NO_ACTIVE_LINKS = `DELETE FROM web_sessions
 WHERE person_id = ? AND auth_method = 'member_link'
   AND NOT EXISTS (
     SELECT 1 FROM members m
     JOIN groups g ON g.group_id = m.group_id
     WHERE m.person_id = ? AND m.status IN ('active', 'paused') AND m.role != 'admin' AND g.status = 'active'
   )`;

export const SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP = `UPDATE web_sessions
 SET group_id = NULL, user_id = NULL
 WHERE person_id = 'operator' AND group_id = ? AND auth_method = 'admin_token'`;

export const SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP_USER = `UPDATE web_sessions
 SET group_id = NULL, user_id = NULL
 WHERE person_id = 'operator' AND group_id = ? AND user_id = ? AND auth_method = 'admin_token'`;

export const SQL_MEMBER_HAS_ROLLUP_USAGE = `SELECT 1 AS ok
 FROM usage_rollups
 WHERE group_id = ? AND pool_id IN ('gemini', '3p') AND user_id = ?
 LIMIT 1`;

export const SQL_MEMBER_HAS_DEVICE = `SELECT 1 AS ok
 FROM devices
 WHERE group_id = ? AND user_id = ?
 LIMIT 1`;

export const SQL_ALERT_KV_USER_RANGE = `SELECT key, value_json FROM config_kv WHERE group_id = ? AND key >= ? AND key < ?`;

export const SQL_CRON_GROUPS_RETENTION = `SELECT g.group_id, g.plan_tier, g.status, kv.value_json
 FROM groups g
 LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config'
 WHERE g.status IN ('active', 'archived')`;

export const SQL_CRON_EXPIRED_ENROLL_CODES = `DELETE FROM config_kv
 WHERE key >= 'enroll:' AND key < 'enroll;'
   AND json_valid(value_json) = 1
   AND json_extract(value_json, '$.expires_at') <= ?`;

export const SQL_CRON_STALE_ALERTS = `DELETE FROM config_kv
 WHERE key >= 'alert:' AND key < 'alert;' AND updated_at <= ?`;

export const SQL_CRON_LEGACY_CAL_KEYS = `DELETE FROM config_kv
 WHERE (key >= 'cal:' AND key < 'cal;')
    OR (key >= 'cal2:' AND key < 'cal2;')
    OR (key >= 'cal3:' AND key < 'cal3;')
    OR key = 'cycle_history_5h'`;

export const SQL_CRON_CYCLE_HISTORIES = `SELECT group_id, key, value_json
 FROM config_kv
 WHERE key = 'cycle_history_7d'`;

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

export const SQL_PERSON_REMOVED_SEAT_HAS_USAGE = `SELECT 1 FROM members m
 WHERE m.person_id = ? AND m.status = 'removed'
   AND EXISTS (
     SELECT 1 FROM usage_segments u
     WHERE u.group_id = m.group_id AND u.user_id = m.user_id
   )
 LIMIT 1`;

export const SQL_PERSON_REMOVED_SEAT_HAS_ROLLUP_USAGE = `SELECT 1 FROM members m
 WHERE m.person_id = ? AND m.status = 'removed'
   AND EXISTS (
     SELECT 1 FROM usage_rollups r
     WHERE r.group_id = m.group_id AND r.user_id = m.user_id
   )
 LIMIT 1`;

export const SQL_PERSON_REMOVED_SEAT_HAS_DEVICE = `SELECT 1 FROM members m
 WHERE m.person_id = ? AND m.status = 'removed'
   AND EXISTS (
     SELECT 1 FROM devices d
     WHERE d.group_id = m.group_id AND d.user_id = m.user_id
   )
 LIMIT 1`;

export const SQL_PERSON_DELETE_REMOVED_SEATS = `DELETE FROM members
 WHERE person_id = ? AND status = 'removed'`;

export const SQL_CONFIG_KV_INVALIDATE_ALL_CACHES = `DELETE FROM config_kv
 WHERE group_id = ? AND (key = 'state_cache' OR (key >= 'breakdown_cache' AND key < 'breakdown_cachf'))`;

export const DELETE_ALL_BREAKDOWN_CACHE_SQL = `DELETE FROM config_kv
 WHERE key >= 'breakdown_cache' AND key < 'breakdown_cachf'`;

export const SQL_CONFIG_KV_INVALIDATE_STATE_AND_7D = `DELETE FROM config_kv
 WHERE group_id = ? AND key IN ('state_cache', 'breakdown_cache', 'breakdown_cache:c0')`;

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

export const SQL_RECENT_POOL_HOURS = `SELECT DISTINCT bucket_hour
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ? AND bucket_hour <= ?
 ORDER BY bucket_hour DESC
 LIMIT ?`;

export const SQL_RECENT_POOL_USER_HOURS = `SELECT DISTINCT bucket_hour
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ? AND bucket_hour >= ? AND bucket_hour <= ? AND user_id = ?
 ORDER BY bucket_hour DESC
 LIMIT ?`;

export function buildRecentSegmentsGroupByHoursSql(hourCount: number): string {
  return `SELECT ${RECENT_SEGMENTS_COLS}
 FROM usage_segments
 WHERE group_id = ? AND bucket_hour IN (${sqlPlaceholders(hourCount)})
 ORDER BY bucket_hour DESC, batch_id DESC
 LIMIT ?`;
}

export function buildRecentSegmentsUserByHoursSql(hourCount: number): string {
  return `SELECT ${RECENT_SEGMENTS_COLS}
 FROM usage_segments
 WHERE group_id = ? AND user_id = ? AND bucket_hour IN (${sqlPlaceholders(hourCount)})
 ORDER BY bucket_hour DESC, batch_id DESC
 LIMIT ?`;
}

// Earliest & latest usage rollup bucket_hour per pool (uses PK prefix (group_id, pool_id, bucket_hour))
export const SQL_EARLIEST_POOL_USAGE_HOUR = `SELECT MIN(bucket_hour) AS min_hour
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ?`;

export const SQL_LATEST_POOL_USAGE_HOUR = `SELECT MAX(bucket_hour) AS max_hour
 FROM usage_rollups
 WHERE group_id = ? AND pool_id = ?`;

// Self-service profile & preferences queries (0-SCAN PK lookups)
export const SQL_GROUP_MEMBERS_FOR_PROFILE = `SELECT user_id, person_id, display_name, google_email, role, status, share_weight, joined_at
 FROM members
 WHERE group_id = ?
 ORDER BY joined_at ASC, user_id ASC`;

export const SQL_MEMBER_PROFILE_STATUS = `SELECT m.user_id, m.person_id, m.display_name, m.google_email, m.role, m.status, m.share_weight, m.joined_at, g.status AS group_status
 FROM members m
 JOIN groups g ON g.group_id = m.group_id
 WHERE m.group_id = ? AND m.user_id = ?`;

export const SQL_RESOLVE_GROUP_ADMIN_PROFILE = `SELECT m.user_id, m.person_id, m.display_name, m.google_email, m.role, m.status, m.share_weight, m.joined_at
 FROM members m
 JOIN groups g ON g.group_id = m.group_id
 WHERE m.group_id = ? AND g.status = 'active' AND m.role = 'admin' AND m.status != 'removed'
 ORDER BY m.joined_at ASC, m.user_id ASC
 LIMIT 1`;

export const SQL_PERSON_SELF_RENAME = `UPDATE persons
 SET display_name = ?, name_customized = 1, updated_at = ?
 WHERE person_id = ?
   AND EXISTS (
     SELECT 1 FROM members m
     JOIN groups g ON g.group_id = m.group_id
     WHERE m.group_id = ? AND m.user_id = ? AND m.person_id = persons.person_id
       AND m.status != 'removed' AND g.status = 'active'
   )`;

export const SQL_PERSON_SELF_PREFS = `UPDATE persons
 SET prefs_json = ?, updated_at = ?
 WHERE person_id = ?
   AND EXISTS (
     SELECT 1 FROM members m
     JOIN groups g ON g.group_id = m.group_id
     WHERE m.group_id = ? AND m.user_id = ? AND m.person_id = persons.person_id
       AND m.status != 'removed' AND g.status = 'active'
   )`;

export function buildConfigKvUpsertWithGuardSql(guardSql = ''): string {
  return `INSERT INTO config_kv (group_id, key, value_json, updated_at)
 SELECT g.group_id, ?, ?, ?
 FROM groups g
 WHERE g.group_id = ?${guardSql}
 ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`;
}

export function buildCycleHistoryCasUpdateSql(deviceExistsSql = ''): string {
  return `UPDATE config_kv
 SET value_json = ?, updated_at = ?
 WHERE group_id = ? AND key = 'cycle_history_7d'
   AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
   AND EXISTS (
     SELECT 1 FROM quota_windows
     WHERE group_id = ? AND pool_id = ? AND window_type = '7d' AND observed_at = ?
   )${deviceExistsSql}`;
}

export function buildCycleHistoryCasInsertSql(deviceExistsSql = ''): string {
  return `INSERT INTO config_kv (group_id, key, value_json, updated_at)
 SELECT qw.group_id, 'cycle_history_7d', ?, ?
 FROM quota_windows qw
 WHERE qw.group_id = ? AND qw.pool_id = ? AND qw.window_type = '7d' AND qw.observed_at = ?${deviceExistsSql}
 ON CONFLICT(group_id, key) DO NOTHING`;
}

export const SQL_DEVICE_HEARTBEAT_WITH_WATERMARK = `UPDATE devices
 SET last_seen_at = ?,
     logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END
 WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`;

export const SQL_DEVICE_HEARTBEAT_ONLY = `UPDATE devices
 SET last_seen_at = ?
 WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`;

export function buildAnchorQuotaWindowUpdateSql(guardSql = ''): string {
  return `UPDATE quota_windows
 SET remaining_pct = ?, reset_at = ?, accounting_started_at = ?,
     source = ?, observed_at = ?, updated_at = ?
 WHERE group_id = ? AND pool_id = ? AND window_type = ?
   AND (observed_at IS NULL OR observed_at = ?)${guardSql}`;
}

export function buildCalKvAnchorUpdateSql(guardSql = ''): string {
  return `UPDATE config_kv
 SET value_json = ?, updated_at = ?
 WHERE group_id = ? AND key = ?
   AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
   AND EXISTS (
     SELECT 1 FROM quota_windows
     WHERE group_id = ? AND pool_id = ? AND window_type = ? AND observed_at = ?
   )${guardSql}`;
}

export function buildCalKvAnchorInsertSql(guardSql = ''): string {
  return `INSERT INTO config_kv (group_id, key, value_json, updated_at)
 SELECT qw.group_id, ?, ?, ?
 FROM quota_windows qw
 WHERE qw.group_id = ? AND qw.pool_id = ? AND qw.window_type = ? AND qw.observed_at = ?${guardSql}
 ON CONFLICT(group_id, key) DO NOTHING`;
}

export function buildWindowCapUpdateSql(guardSql = '', skipManualOverride = false): string {
  const overrideClause = skipManualOverride ? ` AND cap_source != 'admin_override'` : '';
  return `UPDATE quota_windows
 SET cap_usd = ?, cap_rel_sd = NULL, cap_source = ?, updated_at = ?
 WHERE group_id = ? AND pool_id = ? AND window_type = ?${overrideClause}${guardSql}`;
}

export function buildCalKvCasUpdateSql(guardSql = ''): string {
  return `UPDATE config_kv
 SET value_json = ?, updated_at = ?
 WHERE group_id = ? AND key = ?
   AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?${guardSql}`;
}

export function buildDeleteLegacyCalKeysSql(guardSql = ''): string {
  return `DELETE FROM config_kv
 WHERE group_id = ? AND key IN (?, ?, ?)${guardSql}`;
}

export function buildResetLiveCapCycleSql(guardSql = ''): string {
  return `UPDATE cap_cycles
 SET trust_start_at = NULL, p_trust_pct = NULL,
     cap_usd = ?, rel_sd = ?, u_post_usd = 0, p_post_pct = 0,
     pre_trust_gap_pct = NULL, deviation_pct = NULL, updated_at = ?
 WHERE group_id = ? AND pool_id = ? AND window_type = '7d'
   AND cycle_start_at = ? AND finalized_at IS NULL${guardSql}`;
}

export function buildApplyMeasuredCapCycleSql(guardSql = ''): string {
  return `UPDATE cap_cycles
 SET cap_usd = ?, u_post_usd = ?, p_post_pct = ?, updated_at = ?
 WHERE group_id = ? AND pool_id = ? AND window_type = '7d'
   AND cycle_start_at = ? AND finalized_at IS NULL${guardSql}`;
}

export function buildCapCycleDeleteUnfinalizedWithGuardSql(guardSql = ''): string {
  return `DELETE FROM cap_cycles
 WHERE group_id = ? AND pool_id = ? AND window_type = '7d'
   AND cycle_start_at = ? AND finalized_at IS NULL${guardSql}`;
}

export const QUERY_GROUP_OBSERVED_MODELS_SQL = `SELECT DISTINCT model
 FROM usage_rollups
 WHERE group_id = ?
   AND pool_id IN ('gemini', '3p')
   AND bucket_hour >= ?
 ORDER BY model ASC
 LIMIT 100`;

// Historical unpriced (u: 1) repricing queries — all 0-SCAN via PK / idx_groups_status_created
export const SQL_ACTIVE_GROUPS_WITH_UNPRICED = `SELECT DISTINCT g.group_id
 FROM groups g
 WHERE g.status = 'active'
   AND EXISTS (
     SELECT 1 FROM usage_rollups r
     WHERE r.group_id = g.group_id
       AND r.pool_id IN ('gemini', '3p')
       AND r.bucket_hour >= ?
       AND r.unpriced_count > 0
   )
 ORDER BY g.group_id ASC
 LIMIT 100`;

export const SQL_GROUP_UNPRICED_HOURS_MODELS = `SELECT DISTINCT bucket_hour, model
 FROM usage_rollups
 WHERE group_id = ?
   AND pool_id IN ('gemini', '3p')
   AND bucket_hour >= ?
   AND unpriced_count > 0
 ORDER BY bucket_hour DESC
 LIMIT 200`;

export function buildSelectUnpricedSegmentsByHoursSql(hourCount: number): string {
  return `SELECT bucket_hour, batch_id, user_id, events_json
 FROM usage_segments
 WHERE group_id = ?
   AND bucket_hour IN (${sqlPlaceholders(hourCount)})
   AND instr(events_json, '"u":1') > 0
 ORDER BY bucket_hour DESC, batch_id DESC
 LIMIT ?`;
}

export const SQL_UPDATE_SEGMENT_EVENTS_JSON_GUARDED = `UPDATE usage_segments
 SET events_json = ?
 WHERE group_id = ? AND bucket_hour = ? AND batch_id = ?${GROUP_WRITE_TOKEN_GUARD_SQL}`;

export const SQL_REPRICE_ROLLUP_UPDATE_GUARDED = `UPDATE usage_rollups
 SET input_tokens = MAX(0, input_tokens + ?),
     cache_read_tokens = MAX(0, cache_read_tokens + ?),
     cache_creation_tokens = MAX(0, cache_creation_tokens + ?),
     output_tokens = MAX(0, output_tokens + ?),
     api_nano_usd = MAX(0, api_nano_usd + ?),
     quota_nano_usd = MAX(0, quota_nano_usd + ?),
     step_count = MAX(0, step_count + ?),
     unpriced_count = MAX(0, unpriced_count + ?),
     updated_at = ?
 WHERE group_id = ?
   AND pool_id = ?
   AND bucket_hour = ?
   AND user_id = ?
   AND client_app = ?
   AND model = ?${GROUP_WRITE_TOKEN_GUARD_SQL}`;

export function buildRepriceRollupInsertSql(rowCount: number): string {
  const selectBranches = Array.from(
    { length: rowCount },
    () =>
      `SELECT g_cas.group_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
 FROM groups g_cas
 WHERE g_cas.group_id = ? AND g_cas.usage_version = ? AND g_cas.usage_write_token = ?`,
  ).join('\n UNION ALL\n ');
  return `INSERT INTO usage_rollups (
   group_id, pool_id, bucket_hour, user_id, client_app, model,
   input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
   api_nano_usd, quota_nano_usd, step_count, unpriced_count, updated_at
 )
 ${selectBranches}
 ON CONFLICT(group_id, pool_id, bucket_hour, user_id, client_app, model) DO UPDATE SET
   input_tokens = usage_rollups.input_tokens + excluded.input_tokens,
   cache_read_tokens = usage_rollups.cache_read_tokens + excluded.cache_read_tokens,
   cache_creation_tokens = usage_rollups.cache_creation_tokens + excluded.cache_creation_tokens,
   output_tokens = usage_rollups.output_tokens + excluded.output_tokens,
   api_nano_usd = usage_rollups.api_nano_usd + excluded.api_nano_usd,
   quota_nano_usd = usage_rollups.quota_nano_usd + excluded.quota_nano_usd,
   step_count = usage_rollups.step_count + excluded.step_count,
   unpriced_count = usage_rollups.unpriced_count + excluded.unpriced_count,
   updated_at = excluded.updated_at`;
}
