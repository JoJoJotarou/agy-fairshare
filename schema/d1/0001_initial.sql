-- Cloudflare D1 (SQLite) Initial Schema for agy-fairshare
-- Supports 2-6 member Google One Family Groups across N devices.
-- Two-tier retention + hourly materialized summary:
--   1) usage_events: 30-day raw event log (active detection & recent audit)
--   2) usage_hourly: fast O(1) bucket read for 5h/7d state computation (max 6*2*168 rows)
--   3) usage_daily_rollups: permanent aggregated analytics (client_app, model, pool breakdown)
-- IMPORTANT: Every hot query in queries.sql MUST hit SEARCH ... USING [COVERING] INDEX (zero SCAN).

PRAGMA foreign_keys = ON;

-- 1. Family group members (2-6 members: 1+ 'admin' and 'member's; soft-deleted via status='removed')
-- email_hmac stores group-keyed HMAC-SHA256(group_hmac_key, lowercase_email).
-- oauth_email is optional and only populated when admin enables Web Dashboard Google OAuth.
CREATE TABLE IF NOT EXISTS members (
    user_id          TEXT PRIMARY KEY,
    display_name     TEXT NOT NULL,
    role             TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'removed')),
    share_weight     REAL NOT NULL CHECK (share_weight >= 0.0 AND share_weight <= 1.0),
    email_hmac       TEXT UNIQUE,
    oauth_email      TEXT UNIQUE,
    member_joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- 2. Single-use device enrollment invite codes issued by group admin (minimum 128-bit entropy)
CREATE TABLE IF NOT EXISTS invites (
    invite_code_hash TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    created_by       TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    expires_at       TEXT NOT NULL,
    used_at          TEXT,
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_invites_user
    ON invites (user_id, expires_at DESC);

-- 3. Registered N devices per member (scoped Bearer token hash, expiration & diagnostics)
CREATE TABLE IF NOT EXISTS devices (
    device_id              TEXT PRIMARY KEY,
    user_id                TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    token_hash             TEXT NOT NULL UNIQUE,
    status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    os                     TEXT NOT NULL CHECK (os IN ('macos', 'windows', 'linux')),
    agent_version          TEXT NOT NULL,
    device_enrolled_at     TEXT NOT NULL,
    token_expires_at       TEXT,
    last_seen_at           TEXT NOT NULL,
    clock_skew_ms          INTEGER NOT NULL DEFAULT 0,
    unverified_events_24h  INTEGER NOT NULL DEFAULT 0 CHECK (unverified_events_24h >= 0)
);

CREATE INDEX IF NOT EXISTS idx_devices_user_seen
    ON devices (user_id, status, last_seen_at DESC);

-- 4. Built-in Web Dashboard browser sessions (admin_token, invite_link, or google_oauth)
CREATE TABLE IF NOT EXISTS web_sessions (
    session_hash TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    auth_method  TEXT NOT NULL CHECK (auth_method IN ('admin_token', 'invite_link', 'google_oauth')),
    expires_at   TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_web_sessions_user
    ON web_sessions (user_id, expires_at DESC);

-- 5. Antigravity's two quota pools ('gemini', '3p') calibrated in equivalent API USD
-- Explicitly excludes paid AI Credits.
CREATE TABLE IF NOT EXISTS model_pools (
    pool_id                 TEXT PRIMARY KEY CHECK (pool_id IN ('gemini', '3p')),
    display_name            TEXT NOT NULL,
    estimated_cap_5h_usd    REAL NOT NULL CHECK (estimated_cap_5h_usd > 0),
    estimated_cap_7d_usd    REAL NOT NULL CHECK (estimated_cap_7d_usd > 0),
    window_5h_state         TEXT NOT NULL DEFAULT 'idle' CHECK (window_5h_state IN ('idle', 'provisional_active', 'calibrated_active')),
    pool_5h_started_at      TEXT,
    pre_adoption_5h_pct     REAL NOT NULL DEFAULT 0.0 CHECK (pre_adoption_5h_pct >= 0 AND pre_adoption_5h_pct <= 100),
    pre_adoption_7d_pct     REAL NOT NULL DEFAULT 0.0 CHECK (pre_adoption_7d_pct >= 0 AND pre_adoption_7d_pct <= 100),
    pool_5h_reset_at        TEXT,
    pool_7d_reset_at        TEXT,
    last_calibrated_at      TEXT,
    last_calibration_source TEXT CHECK (last_calibration_source IN ('agy_usage_cli', 'admin_override', 'initial')),
    updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- 6. Strictly anonymized, finalized (source='MODEL', status='DONE') raw usage events (30-day retention)
-- NOTE: No source code, prompts, raw filesystem paths, or conversation IDs are stored.
CREATE TABLE IF NOT EXISTS usage_events (
    event_id          TEXT PRIMARY KEY,
    user_id           TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    device_id         TEXT NOT NULL REFERENCES devices(device_id) ON DELETE RESTRICT,
    source_root_id    TEXT NOT NULL,
    surface           TEXT NOT NULL CHECK (surface IN ('app', 'ide', 'cli', 'acp')),
    client_app        TEXT NOT NULL CHECK (client_app IN ('antigravity-app', 'antigravity-ide', 'antigravity-cli', 't3-code', 'acp-other')),
    model             TEXT NOT NULL,
    pool_id           TEXT NOT NULL REFERENCES model_pools(pool_id),
    input_tokens          INTEGER NOT NULL CHECK (input_tokens >= 0),
    cache_read_tokens     INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_creation_tokens >= 0),
    output_tokens         INTEGER NOT NULL CHECK (output_tokens >= 0),
    thinking_tokens   INTEGER NOT NULL DEFAULT 0 CHECK (thinking_tokens >= 0),
    api_equiv_usd     REAL NOT NULL CHECK (api_equiv_usd >= 0),
    is_subagent       INTEGER NOT NULL DEFAULT 0 CHECK (is_subagent IN (0, 1)),
    is_cron           INTEGER NOT NULL DEFAULT 0 CHECK (is_cron IN (0, 1)),
    cache_cliff       INTEGER NOT NULL DEFAULT 0 CHECK (cache_cliff IN (0, 1)),
    event_ts          TEXT NOT NULL,
    ingested_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_usage_pool_ts
    ON usage_events (pool_id, event_ts DESC, user_id, api_equiv_usd);

CREATE INDEX IF NOT EXISTS idx_usage_user_pool_ts
    ON usage_events (user_id, pool_id, event_ts DESC, api_equiv_usd);

CREATE INDEX IF NOT EXISTS idx_usage_event_ts
    ON usage_events (event_ts ASC);

-- 7. Hourly pre-aggregated summary updated atomically on /v1/events/ingest
-- Keeps /v1/state 7d reads within <= 2,016 rows (6 members * 2 pools * 168 hours).
CREATE TABLE IF NOT EXISTS usage_hourly (
    hour_utc      TEXT NOT NULL, -- 'YYYY-MM-DDTHH:00:00Z'
    user_id       TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    pool_id       TEXT NOT NULL REFERENCES model_pools(pool_id),
    step_count    INTEGER NOT NULL CHECK (step_count >= 0),
    api_equiv_usd REAL NOT NULL CHECK (api_equiv_usd >= 0),
    updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    PRIMARY KEY (hour_utc, user_id, pool_id)
);

CREATE INDEX IF NOT EXISTS idx_hourly_pool_hour
    ON usage_hourly (pool_id, hour_utc DESC, user_id, api_equiv_usd);

-- 8. Permanent daily rollups updated incrementally on ingest (powers Web Dashboard analytics)
CREATE TABLE IF NOT EXISTS usage_daily_rollups (
    date_utc           TEXT NOT NULL,
    user_id            TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    pool_id            TEXT NOT NULL REFERENCES model_pools(pool_id),
    surface            TEXT NOT NULL CHECK (surface IN ('app', 'ide', 'cli', 'acp')),
    client_app         TEXT NOT NULL CHECK (client_app IN ('antigravity-app', 'antigravity-ide', 'antigravity-cli', 't3-code', 'acp-other')),
    model              TEXT NOT NULL,
    step_count         INTEGER NOT NULL CHECK (step_count >= 0),
    input_tokens           INTEGER NOT NULL CHECK (input_tokens >= 0),
    cache_read_tokens      INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
    cache_creation_tokens  INTEGER NOT NULL DEFAULT 0 CHECK (cache_creation_tokens >= 0),
    output_tokens          INTEGER NOT NULL CHECK (output_tokens >= 0),
    thinking_tokens    INTEGER NOT NULL DEFAULT 0 CHECK (thinking_tokens >= 0),
    api_equiv_usd      REAL NOT NULL CHECK (api_equiv_usd >= 0),
    cache_cliff_count  INTEGER NOT NULL DEFAULT 0 CHECK (cache_cliff_count >= 0),
    updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    PRIMARY KEY (date_utc, user_id, pool_id, surface, client_app, model)
);

CREATE INDEX IF NOT EXISTS idx_rollup_user_date
    ON usage_daily_rollups (user_id, date_utc DESC, client_app, api_equiv_usd);

CREATE INDEX IF NOT EXISTS idx_rollup_date
    ON usage_daily_rollups (date_utc DESC, pool_id, client_app, api_equiv_usd);

-- 9. Official quota calibration anchors (agy usage --json or admin_override)
CREATE TABLE IF NOT EXISTS calibration_anchors (
    anchor_id                  TEXT PRIMARY KEY,
    pool_id                    TEXT NOT NULL REFERENCES model_pools(pool_id),
    window_type                TEXT NOT NULL CHECK (window_type IN ('5h', '7d')),
    reported_remaining_pct     REAL NOT NULL CHECK (reported_remaining_pct >= 0 AND reported_remaining_pct <= 100),
    reported_reset_at          TEXT,
    reporter_user_id           TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    reporter_device_id         TEXT REFERENCES devices(device_id) ON DELETE RESTRICT,
    had_active_sessions        INTEGER NOT NULL DEFAULT 0 CHECK (had_active_sessions IN (0, 1)),
    is_baseline                INTEGER NOT NULL DEFAULT 0 CHECK (is_baseline IN (0, 1)),
    source                     TEXT NOT NULL CHECK (source IN ('agy_usage_cli', 'admin_override')),
    unattributed_pct           REAL NOT NULL DEFAULT 0.0,
    observed_at                TEXT NOT NULL,
    settled_at                 TEXT,
    created_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_cal_pool_window_ts
    ON calibration_anchors (pool_id, window_type, created_at DESC);

-- 10. Notification delivery & cooldown deduplication log
CREATE TABLE IF NOT EXISTS notification_log (
    notif_id    TEXT PRIMARY KEY,
    dedupe_key  TEXT NOT NULL,
    severity    TEXT NOT NULL CHECK (severity IN ('info', 'advisory', 'warning', 'urgent')),
    category    TEXT NOT NULL,
    channel     TEXT NOT NULL,
    sent_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_notif_dedupe_ts
    ON notification_log (dedupe_key, sent_at DESC);

-- 11. Lightweight KV metadata (prices version, resolved prices hash, state_version, last purge ts)
CREATE TABLE IF NOT EXISTS config_kv (
    key         TEXT PRIMARY KEY,
    value_json  TEXT NOT NULL,
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
