-- Canonical hot-path D1 queries for agy-fairshare (v2 Minimalist High-Stability Architecture).
-- Every query below is asserted by scripts/validate-contracts.py via EXPLAIN QUERY PLAN
-- to hit SEARCH ... USING [COVERING] INDEX with ZERO full-table SCANs.

-- Q1: Single-pass dual-window (7d + 5h) pool aggregation + post-snapshot spend (covering index)
-- Uses min(start_7d, start_5h) in WHERE so independent admin resets on either window remain exact.
-- Includes ALL members (active, paused, removed) so already-spent physical quota never disappears.
-- name: pool_dual_window_sum
SELECT user_id,
       SUM(CASE WHEN event_ts >= '2026-12-01T02:07:13Z' THEN quota_usd ELSE 0 END) AS quota_usd_7d,
       SUM(CASE WHEN event_ts >= '2026-12-01T02:07:13Z' THEN api_usd ELSE 0 END)   AS api_usd_7d,
       SUM(CASE WHEN event_ts >  '2026-12-06T14:30:00Z' THEN quota_usd ELSE 0 END) AS quota_usd_after_7d_obs,
       SUM(CASE WHEN event_ts >= '2026-12-06T12:00:00Z' THEN quota_usd ELSE 0 END) AS quota_usd_5h,
       SUM(CASE WHEN event_ts >= '2026-12-06T12:00:00Z' THEN api_usd ELSE 0 END)   AS api_usd_5h,
       SUM(CASE WHEN event_ts >  '2026-12-06T14:30:00Z' AND event_ts >= '2026-12-06T12:00:00Z' THEN quota_usd ELSE 0 END) AS quota_usd_after_5h_obs
FROM usage_events
WHERE pool_id = 'gemini' AND event_ts >= '2026-12-01T02:07:13Z'
GROUP BY user_id;

-- Q2: 7d breakdown by member, client_app, and model for GET /v1/breakdown (indexed range scan,
-- fetches table rows so Hub caches this view separately with a 5-10m TTL and accounts for it in read budget).
-- name: pool_7d_breakdown
SELECT user_id, client_app, model, COUNT(*) AS step_count,
       SUM(api_usd) AS api_usd, SUM(quota_usd) AS quota_usd, SUM(is_unpriced) AS unpriced_count
FROM usage_events
WHERE pool_id = 'gemini' AND event_ts >= '2026-12-01T02:07:13Z'
GROUP BY user_id, client_app, model;

-- Q3: Instant per-user dual-window quota_usd check on POST /v1/ingest for strict 80%/95%/100%/+3% alerting
-- Decoupled from 5-minute group dashboard cache, covering index reads only this member's rows.
-- name: user_pool_dual_window_sum
SELECT SUM(CASE WHEN event_ts >= '2026-12-01T02:07:13Z' THEN quota_usd ELSE 0 END) AS quota_usd_7d,
       SUM(CASE WHEN event_ts >= '2026-12-06T12:00:00Z' THEN quota_usd ELSE 0 END) AS quota_usd_5h
FROM usage_events
WHERE user_id = 'alice' AND pool_id = 'gemini' AND event_ts >= '2026-12-01T02:07:13Z';

-- Q4: Single-pass covering-index calibration check for BOTH endpoint quiet margins [t1-120s,t1+120s],
-- [t2-120s,t2+120s] AND exact inner interval (t1, t2] delta_quota_usd + unpriced_count
-- Clean sample requires: quiet1_events = 0 AND quiet2_events = 0 AND unpriced_count = 0 AND delta_quota_usd > 0.
-- name: interval_pool_calibration_check
SELECT COALESCE(SUM(CASE WHEN event_ts >= '2026-12-06T11:28:00Z' AND event_ts <= '2026-12-06T11:32:00Z' THEN 1 ELSE 0 END), 0) AS quiet1_events,
       COALESCE(SUM(CASE WHEN event_ts >= '2026-12-06T12:13:00Z' AND event_ts <= '2026-12-06T12:17:00Z' THEN 1 ELSE 0 END), 0) AS quiet2_events,
       COALESCE(SUM(CASE WHEN event_ts >  '2026-12-06T11:30:00Z' AND event_ts <= '2026-12-06T12:15:00Z' THEN quota_usd ELSE 0 END), 0.0) AS delta_quota_usd,
       COALESCE(SUM(CASE WHEN event_ts >  '2026-12-06T11:30:00Z' AND event_ts <= '2026-12-06T12:15:00Z' THEN is_unpriced ELSE 0 END), 0) AS unpriced_count
FROM usage_events
WHERE pool_id = 'gemini' AND event_ts >= '2026-12-06T11:28:00Z' AND event_ts <= '2026-12-06T12:17:00Z';

-- Q5: Authenticate DeviceBearerAuth token AND verify member is not removed
-- name: auth_device_by_token
SELECT d.device_id, d.user_id, d.status AS device_status, m.status AS member_status, m.role
FROM devices d
JOIN members m ON m.user_id = d.user_id
WHERE d.token_hash = 'tok_a'
  AND d.status = 'active'
  AND m.status != 'removed';

-- Q6: Authenticate WebSessionCookieAuth cookie AND verify member is not removed (returns current role)
-- name: auth_web_session
SELECT s.user_id, s.auth_method, s.expires_at, m.status AS member_status, m.role
FROM web_sessions s
JOIN members m ON m.user_id = s.user_id
WHERE s.session_hash = 'sess_a'
  AND s.expires_at > '2026-12-06T12:00:00Z'
  AND m.status != 'removed';

-- Q7: Active device health & logs_flushed_until watermark scan (covering index)
-- name: active_devices_health
SELECT user_id, last_seen_at, logs_flushed_until
FROM devices
WHERE status = 'active'
ORDER BY last_seen_at DESC;

-- Q8: Fetch quota window row by primary key (pool_id, window_type)
-- name: get_quota_window
SELECT cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
FROM quota_windows
WHERE pool_id = 'gemini' AND window_type = '5h';

-- Q9: Single-row config_kv lookup (state_version / state_cache / group_config / model_rates / enroll:<hash>)
-- name: get_config_kv
SELECT value_json, updated_at
FROM config_kv
WHERE key = 'state_version';

-- Q10: Indexed batched retention prune on usage_events (loop in daily Cron until meta.changes < 500)
-- name: prune_old_events_batch
DELETE FROM usage_events
WHERE rowid IN (
    SELECT rowid FROM usage_events
    WHERE event_ts < '2026-11-06T00:00:00Z'
    LIMIT 500
);

-- Q11: Daily indexed cleanup of expired browser sessions
-- name: prune_expired_sessions
DELETE FROM web_sessions
WHERE expires_at <= '2026-12-06T12:00:00Z';
