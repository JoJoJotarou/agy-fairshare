-- Cloudflare D1 (SQLite) Schema for agy-fairshare (v2 Minimalist High-Stability Architecture)
-- Built for 2-6 member Google One Family Groups across N devices.
-- D1 Free tier constraints respected by design:
--   * 500 MB per database (5 GB account total), 5M rows read/day, 100k rows written/day
--   * 50 queries per Worker invocation (use db.batch()) & max 100 bound params per statement
-- Design principles:
--   * 6 tables, 0 triggers, 6 secondary indexes (every hot query hits SEARCH ... USING INDEX, zero SCAN)
--   * Single covering index on usage_events computes BOTH 7d and 5h windows in ONE query
--   * Per-user covering index supports instant strict-alert checks on ingest without busting group cache
--   * Group-level state snapshot cached in config_kv (min 5m cooldown, capped at next reset/tail boundary)
--   * Dual-track valuation frozen at ingest: api_usd (official API list $) & quota_usd (api_usd * quota_multiplier)

PRAGMA foreign_keys = ON;

-- 1. Family group members (2-6 members; single runtime source of truth for status & weights)
-- Soft-deleted via status='removed' so current-window spent quota stays in physical pool totals.
CREATE TABLE IF NOT EXISTS members (
    user_id        TEXT PRIMARY KEY,
    display_name   TEXT NOT NULL,
    role           TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'removed')),
    share_weight   REAL NOT NULL CHECK (share_weight >= 0.0 AND share_weight <= 1.0),
    web_token_hash TEXT UNIQUE,
    joined_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- 2. Registered N devices per member (scoped DeviceBearerAuth token hash + sync watermark)
-- logs_flushed_until records the UTC watermark up to which local logs have been scanned & uploaded.
CREATE TABLE IF NOT EXISTS devices (
    device_id          TEXT PRIMARY KEY,
    user_id            TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    token_hash         TEXT NOT NULL UNIQUE,
    status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    os                 TEXT NOT NULL CHECK (os IN ('macos', 'windows', 'linux')),
    agent_version      TEXT NOT NULL,
    enrolled_at        TEXT NOT NULL,
    last_seen_at       TEXT NOT NULL,
    logs_flushed_until TEXT NOT NULL,
    clock_skew_ms      INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_devices_user_seen
    ON devices (user_id, status, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_devices_status_seen
    ON devices (status, last_seen_at DESC, user_id, logs_flushed_until);

-- 3. Built-in Web Dashboard browser sessions (admin_token or passwordless member_link; CSRF-protected)
CREATE TABLE IF NOT EXISTS web_sessions (
    session_hash TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    auth_method  TEXT NOT NULL CHECK (auth_method IN ('admin_token', 'member_link')),
    expires_at   TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_web_sessions_expires
    ON web_sessions (expires_at ASC);

-- 4. Strictly anonymized, finalized (source='MODEL', status='DONE') raw usage events
-- Retained for group_config.retention_days (default 30, range 7-90), pruned in indexed 500-row loops.
-- NOTE: Zero source code, prompts, filesystem paths, conversation IDs, or emails are stored.
-- 16 columns -> ingest batches chunked at <= 5 rows/statement (80 params <= D1 100-param limit) in 1 db.batch().
CREATE TABLE IF NOT EXISTS usage_events (
    event_id              TEXT PRIMARY KEY,
    user_id               TEXT NOT NULL REFERENCES members(user_id) ON DELETE RESTRICT,
    device_id             TEXT NOT NULL REFERENCES devices(device_id) ON DELETE RESTRICT,
    client_app            TEXT NOT NULL CHECK (client_app IN ('antigravity-app', 'antigravity-ide', 'antigravity-cli', 't3-code', 'acp-other')),
    model                 TEXT NOT NULL,
    pool_id               TEXT NOT NULL CHECK (pool_id IN ('gemini', '3p')),
    input_tokens          INTEGER NOT NULL CHECK (input_tokens >= 0),
    cache_read_tokens     INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_creation_tokens >= 0),
    output_tokens         INTEGER NOT NULL CHECK (output_tokens >= 0),
    api_usd               REAL NOT NULL CHECK (api_usd >= 0),
    quota_multiplier      REAL NOT NULL DEFAULT 1.0 CHECK (quota_multiplier > 0),
    quota_usd             REAL NOT NULL CHECK (quota_usd >= 0),
    is_unpriced           INTEGER NOT NULL DEFAULT 0 CHECK (is_unpriced IN (0, 1)),
    event_ts              TEXT NOT NULL,
    ingested_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- Single covering index computes BOTH 7d and 5h pool sums + post-snapshot spend in ONE SQL query
CREATE INDEX IF NOT EXISTS idx_events_pool_ts
    ON usage_events (pool_id, event_ts DESC, user_id, quota_usd, api_usd, is_unpriced);

-- Covering index for instant per-user strict alert checks on POST /v1/ingest
CREATE INDEX IF NOT EXISTS idx_events_user_pool_ts
    ON usage_events (user_id, pool_id, event_ts DESC, quota_usd);

-- Supports indexed batched retention pruning without full-table scan
CREATE INDEX IF NOT EXISTS idx_events_ts
    ON usage_events (event_ts ASC);

-- 5. Official quota windows (fixed 4 rows: ('gemini','5h'), ('gemini','7d'), ('3p','5h'), ('3p','7d'))
-- Stores latest official remaining_pct (float64), official reset_at, decoupled accounting_started_at,
-- and fixed pool capacity cap_usd (tier preset -> 3-sample auto-median lock -> admin override).
CREATE TABLE IF NOT EXISTS quota_windows (
    pool_id               TEXT NOT NULL CHECK (pool_id IN ('gemini', '3p')),
    window_type           TEXT NOT NULL CHECK (window_type IN ('5h', '7d')),
    cap_usd               REAL NOT NULL CHECK (cap_usd > 0),
    cap_source            TEXT NOT NULL DEFAULT 'preset' CHECK (cap_source IN ('preset', 'auto_median', 'admin_override')),
    remaining_pct         REAL CHECK (remaining_pct >= 0 AND remaining_pct <= 100),
    reset_at              TEXT,
    accounting_started_at TEXT,
    source                TEXT CHECK (source IN ('t3_cache', 'agy_cli', 'admin_override')),
    observed_at           TEXT,
    updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    PRIMARY KEY (pool_id, window_type)
);

-- 6. Key-value store for group_config, model_rates, per-window calibration state ('cal:<pool>:<win>'),
--    group state_cache (with valid_until + CAS version), state_version, alert_state, and
--    per-code single-use enroll entries ('enroll:<sha256_code>').
CREATE TABLE IF NOT EXISTS config_kv (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
