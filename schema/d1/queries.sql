-- Canonical hot-path D1 queries for agy-fairshare.
-- Every query below is asserted by scripts/validate-contracts.py via EXPLAIN QUERY PLAN
-- to hit SEARCH ... USING [COVERING] INDEX with ZERO full-table SCANs.

-- Q1: Fast 5h / 7d pool aggregation from usage_hourly (bounded to <= 2,016 rows/query)
-- name: pool_hourly_sum
SELECT user_id, SUM(api_equiv_usd) AS total_usd
FROM usage_hourly
WHERE pool_id = 'gemini' AND hour_utc >= '2026-12-01T00:00:00Z'
GROUP BY user_id;

-- Q2: Active member detection within active_window_minutes
-- name: active_members_recent
SELECT user_id, MAX(event_ts) AS last_event_ts
FROM usage_events
WHERE pool_id = 'gemini' AND event_ts >= '2026-12-06T11:15:00Z'
GROUP BY user_id;

-- Q3: Per-user client breakdown from permanent usage_daily_rollups
-- name: rollup_user_clients
SELECT client_app, SUM(api_equiv_usd) AS total_usd
FROM usage_daily_rollups
WHERE user_id = 'alice' AND date_utc >= '2026-12-01'
GROUP BY client_app;

-- Q4: Group-wide client breakdown from usage_daily_rollups
-- name: rollup_group_clients
SELECT client_app, SUM(api_equiv_usd) AS total_usd
FROM usage_daily_rollups
WHERE date_utc >= '2026-12-01'
GROUP BY client_app;

-- Q5: Authenticate DeviceBearerAuth token
-- name: auth_device_by_token
SELECT device_id, user_id, status, token_expires_at
FROM devices
WHERE token_hash = 'tok_a';

-- Q6: Authenticate WebSessionCookieAuth cookie
-- name: auth_web_session
SELECT user_id, auth_method, expires_at
FROM web_sessions
WHERE session_hash = 'sess_a' AND expires_at > '2026-12-06T12:00:00Z';

-- Q7: Atomic single-use invite lookup
-- name: lookup_invite
SELECT user_id, expires_at, used_at
FROM invites
WHERE invite_code_hash = 'inv_a';

-- Q8: Fetch latest calibration anchors for differential estimator
-- name: latest_calibration_anchors
SELECT anchor_id, reported_remaining_pct, observed_at, settled_at
FROM calibration_anchors
WHERE pool_id = 'gemini' AND window_type = '5h'
ORDER BY created_at DESC
LIMIT 2;

-- Q9: Daily retention prune on 30-day raw usage_events
-- name: prune_old_raw_events
SELECT event_id
FROM usage_events
WHERE event_ts < '2026-11-06T00:00:00Z'
LIMIT 500;

-- Q10: Time-bucketed ETag state_version single-row lookup
-- name: get_state_version
SELECT value_json
FROM config_kv
WHERE key = 'state_version';
