-- Canonical hot-path D1 queries for agy-fairshare.
-- Every query below is asserted by scripts/validate-contracts.py via EXPLAIN QUERY PLAN
-- to hit SEARCH ... USING [COVERING] INDEX with ZERO full-table SCANs.

-- Q1: Exact-to-the-second 5h pool aggregation from usage_events (covering index, ~50-500 rows)
-- Avoids up to 59-minute cross-window leakage from hourly bucketing.
-- name: pool_5h_exact_sum
SELECT user_id, SUM(api_equiv_usd) AS total_usd
FROM usage_events
WHERE pool_id = 'gemini' AND event_ts >= '2026-12-06T11:24:00Z'
GROUP BY user_id;

-- Q2: Fast 7d full-hour pool aggregation from usage_hourly (bounded to <= 2,016 rows/query)
-- name: pool_7d_hourly_sum
SELECT user_id, SUM(api_equiv_usd) AS total_usd
FROM usage_hourly
WHERE pool_id = 'gemini' AND hour_utc >= '2026-12-01T03:00:00Z'
GROUP BY user_id;

-- Q3: Exact 7d partial first-hour boundary slice from usage_events (paired with Q2 for second-exact 7d sum)
-- name: pool_7d_boundary_sum
SELECT user_id, SUM(api_equiv_usd) AS total_usd
FROM usage_events
WHERE pool_id = 'gemini' AND event_ts >= '2026-12-01T02:07:13Z' AND event_ts < '2026-12-01T03:00:00Z'
GROUP BY user_id;

-- Q4: Active member detection within active_window_minutes (+ hysteresis window)
-- name: active_members_recent
SELECT user_id, MAX(event_ts) AS last_event_ts
FROM usage_events
WHERE pool_id = 'gemini' AND event_ts >= '2026-12-06T11:15:00Z'
GROUP BY user_id;

-- Q5: 10-minute burn-rate anomaly check & differential EWMA exact Delta-USD interval query
-- name: interval_pool_usd
SELECT SUM(api_equiv_usd) AS total_usd
FROM usage_events
WHERE pool_id = 'gemini' AND event_ts > '2026-12-06T12:00:00Z' AND event_ts <= '2026-12-06T12:10:00Z';

-- Q6: Per-user client breakdown from permanent usage_daily_rollups
-- name: rollup_user_clients
SELECT client_app, SUM(api_equiv_usd) AS total_usd
FROM usage_daily_rollups
WHERE user_id = 'alice' AND date_utc >= '2026-12-01'
GROUP BY client_app;

-- Q7: Group-wide client breakdown from usage_daily_rollups
-- name: rollup_group_clients
SELECT client_app, SUM(api_equiv_usd) AS total_usd
FROM usage_daily_rollups
WHERE date_utc >= '2026-12-01'
GROUP BY client_app;

-- Q8: Authenticate DeviceBearerAuth token
-- name: auth_device_by_token
SELECT device_id, user_id, status, token_expires_at
FROM devices
WHERE token_hash = 'tok_a';

-- Q9: Authenticate WebSessionCookieAuth cookie
-- name: auth_web_session
SELECT user_id, auth_method, expires_at
FROM web_sessions
WHERE session_hash = 'sess_a' AND expires_at > '2026-12-06T12:00:00Z';

-- Q10: Atomic single-use invite lookup (scoped by purpose)
-- name: lookup_invite
SELECT user_id, purpose, expires_at, used_at
FROM invites
WHERE invite_code_hash = 'inv_a';

-- Q11: Fetch latest calibration anchors chronologically by observed_at
-- name: latest_calibration_anchors
SELECT anchor_id, reported_remaining_pct, reported_reset_at, observed_at, settled_at, had_active_sessions, source
FROM calibration_anchors
WHERE pool_id = 'gemini' AND window_type = '5h'
ORDER BY observed_at DESC
LIMIT 5;

-- Q12: Cron sweep for unsettled clean calibration anchors past settle delay
-- name: pending_calibration_anchors
SELECT anchor_id, pool_id, window_type, reported_remaining_pct, reported_reset_at, observed_at
FROM calibration_anchors
WHERE settled_at IS NULL
  AND had_active_sessions = 0
  AND source IN ('agy_usage_cli', 't3_limits_cache')
  AND observed_at <= '2026-12-06T13:50:00Z'
ORDER BY observed_at ASC
LIMIT 20;

-- Q13: Active device health & unverified_events_24h diagnostic scan (covering index)
-- name: active_devices_health
SELECT user_id, last_seen_at, unverified_events_24h
FROM devices
WHERE status = 'active'
ORDER BY last_seen_at DESC;

-- Q14: Notification cooldown deduplication lookup
-- name: notification_cooldown_check
SELECT sent_at
FROM notification_log
WHERE dedupe_key = 'level:alice:gemini:L3_ORANGE'
ORDER BY sent_at DESC
LIMIT 1;

-- Q15: Daily retention prune on 30-day raw usage_events
-- name: prune_old_raw_events
SELECT event_id
FROM usage_events
WHERE event_ts < '2026-11-06T00:00:00Z'
LIMIT 500;

-- Q16: Time-bucketed ETag state_version single-row lookup
-- name: get_state_version
SELECT value_json
FROM config_kv
WHERE key = 'state_version';
