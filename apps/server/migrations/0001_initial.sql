-- Cloudflare D1 (SQLite) Schema for agy-fairshare (v2.2 Global Persons + Multi-Group Architecture)
-- Supports 1..N independent Google One Family Groups hosted on a single Cloudflare Worker + D1.
-- D1 Free tier constraints respected by design:
--   * 500 MB per database (5 GB account total), 5M rows read/day, 100k rows written/day
--   * 50 queries per Worker invocation (use db.batch()) & max 100 bound params per statement
-- Design principles:
--   * 11 tables, 0 triggers, 15 secondary indexes (every hot & runtime query hits SEARCH ... USING INDEX, zero SCAN)
--   * Three-layer identity model: persons -> person_emails -> members (1 Google email <= 1 active family group)
--   * Strict physical isolation via group_id prefix on all primary keys, foreign keys, and indexes
--   * Segmented hourly batch storage (usage_segments) + atomic hourly rollups (usage_rollups) in integer nano-USD
--   * Zero-drift integer nano-USD (1 USD = 1_000_000_000) across rollup increments and backfill rollback rebuilds
--   * Dual-track valuation frozen at ingest: api_nano_usd & quota_nano_usd (api_usd * quota_multiplier)

PRAGMA foreign_keys = ON;

-- 1. Family groups hosted by this Hub (enables multi-family group isolation on a single Worker + D1)
CREATE TABLE IF NOT EXISTS groups (
    group_id          TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    plan_tier         TEXT NOT NULL DEFAULT 'ultra_20x' CHECK (plan_tier IN ('pro_1x', 'ultra_5x', 'ultra_20x', 'custom')),
    status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    usage_version     INTEGER NOT NULL DEFAULT 0,
    usage_write_token TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_groups_status_created
    ON groups (status, created_at ASC, group_id ASC);

-- 2. Global natural persons directory (built-in 'operator' + invited real people across N family groups)
-- Single permanent personal magic login link (web_token_hash) + cross-group preferences (prefs_json).
CREATE TABLE IF NOT EXISTS persons (
    person_id       TEXT PRIMARY KEY,
    display_name    TEXT NOT NULL,
    is_operator     INTEGER NOT NULL DEFAULT 0 CHECK (is_operator IN (0, 1)),
    name_customized INTEGER NOT NULL DEFAULT 0 CHECK (name_customized IN (0, 1)),
    web_token_hash  TEXT UNIQUE,
    prefs_json      TEXT NOT NULL DEFAULT '{}',
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_persons_list
    ON persons (is_operator DESC, created_at ASC, person_id ASC);

INSERT OR IGNORE INTO persons (person_id, display_name, is_operator, name_customized, web_token_hash, prefs_json)
VALUES ('operator', '管理员', 1, 0, NULL, '{}');

-- 3. Global Google email vault owned by persons (each email belongs to 1 person, active in <= 1 family group)
CREATE TABLE IF NOT EXISTS person_emails (
    email      TEXT PRIMARY KEY,
    person_id  TEXT NOT NULL REFERENCES persons(person_id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_person_emails_person
    ON person_emails (person_id, created_at ASC, email ASC);

-- 4. Family group members (2-6 members per group; single runtime source of truth for status & weights)
-- Soft-deleted via status='removed' so current-window spent quota stays in physical pool totals.
CREATE TABLE IF NOT EXISTS members (
    group_id     TEXT NOT NULL REFERENCES groups(group_id) ON DELETE RESTRICT,
    user_id      TEXT NOT NULL,
    person_id    TEXT NOT NULL REFERENCES persons(person_id) ON DELETE RESTRICT,
    display_name TEXT NOT NULL,
    google_email TEXT,
    role         TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'removed')),
    share_weight REAL NOT NULL CHECK (share_weight >= 0.0 AND share_weight <= 1.0),
    joined_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    PRIMARY KEY (group_id, user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_members_group_person
    ON members (group_id, person_id)
    WHERE status != 'removed';

CREATE UNIQUE INDEX IF NOT EXISTS idx_members_group_email
    ON members (group_id, google_email)
    WHERE google_email IS NOT NULL AND status != 'removed';

CREATE INDEX IF NOT EXISTS idx_members_email
    ON members (google_email)
    WHERE google_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_members_person_status
    ON members (person_id, status, group_id);

-- 5. Registered N devices per member per group (scoped DeviceBearerAuth token hash + sync watermark)
-- logs_flushed_until records the UTC watermark up to which local logs have been scanned & uploaded.
CREATE TABLE IF NOT EXISTS devices (
    group_id           TEXT NOT NULL,
    device_id          TEXT NOT NULL,
    device_name        TEXT,
    user_id            TEXT NOT NULL,
    token_hash         TEXT NOT NULL UNIQUE,
    status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    os                 TEXT NOT NULL CHECK (os IN ('macos', 'windows', 'linux')),
    agent_version      TEXT NOT NULL,
    enrolled_at        TEXT NOT NULL,
    last_seen_at       TEXT NOT NULL,
    logs_flushed_until TEXT NOT NULL,
    clock_skew_ms      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (group_id, device_id),
    FOREIGN KEY (group_id, user_id) REFERENCES members(group_id, user_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_devices_group_user_seen
    ON devices (group_id, user_id, status, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_devices_group_status_seen
    ON devices (group_id, status, last_seen_at DESC, user_id, logs_flushed_until);

-- 6. Built-in Web Dashboard browser sessions (member_link bound to person_id; admin_token bound to 'operator')
CREATE TABLE IF NOT EXISTS web_sessions (
    session_hash    TEXT PRIMARY KEY,
    person_id       TEXT REFERENCES persons(person_id) ON DELETE CASCADE,
    group_id        TEXT,
    user_id         TEXT,
    auth_method     TEXT NOT NULL CHECK (auth_method IN ('admin_token', 'member_link')),
    credential_hash TEXT NOT NULL DEFAULT '',
    expires_at      TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    CHECK (auth_method = 'admin_token' OR person_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_web_sessions_expires
    ON web_sessions (expires_at ASC);

CREATE INDEX IF NOT EXISTS idx_web_sessions_person
    ON web_sessions (person_id);

-- 7. Strictly anonymized, finalized (source='MODEL', status='DONE') segmented usage batches + hourly rollups
-- Retained for group_config.retention_days (default 30, range 7-90), pruned via WITHOUT ROWID PK prefix chunks.
-- NOTE: Zero source code, prompts, filesystem paths, conversation IDs, or emails are stored.
CREATE TABLE IF NOT EXISTS usage_segments (
    group_id       TEXT NOT NULL,
    bucket_hour    TEXT NOT NULL, -- 'YYYY-MM-DDTHH:00:00Z'
    batch_id       TEXT NOT NULL, -- server-scoped '<device_id>:<raw_or_hashed_batch_id>'
    user_id        TEXT NOT NULL,
    device_id      TEXT NOT NULL,
    os             TEXT NOT NULL CHECK (os IN ('macos', 'windows', 'linux')),
    min_ts         TEXT NOT NULL,
    max_ts         TEXT NOT NULL,
    event_count    INTEGER NOT NULL CHECK (event_count > 0),
    events_json    TEXT NOT NULL, -- compact UsageSegmentEvent[] JSON
    ingested_nonce TEXT NOT NULL, -- per-tx random hex guarding atomic rollup upsert
    ingested_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    backfill_id    TEXT,
    PRIMARY KEY (group_id, bucket_hour, batch_id),
    FOREIGN KEY (group_id, user_id) REFERENCES members(group_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (group_id, device_id) REFERENCES devices(group_id, device_id) ON DELETE RESTRICT
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_segments_group_user_hour
    ON usage_segments (group_id, user_id, bucket_hour DESC, batch_id DESC);

CREATE INDEX IF NOT EXISTS idx_segments_group_device_hour
    ON usage_segments (group_id, device_id, bucket_hour DESC);

-- Supports indexed per-backfill rollback without indexing live segments (backfill_id IS NULL)
CREATE INDEX IF NOT EXISTS idx_segments_group_backfill
    ON usage_segments (group_id, backfill_id)
    WHERE backfill_id IS NOT NULL;

-- Hourly pre-aggregated rollups in integer nano-USD (1 USD = 1_000_000_000) for zero-drift arithmetic
CREATE TABLE IF NOT EXISTS usage_rollups (
    group_id              TEXT NOT NULL REFERENCES groups(group_id) ON DELETE RESTRICT,
    pool_id               TEXT NOT NULL CHECK (pool_id IN ('gemini', '3p')),
    bucket_hour           TEXT NOT NULL, -- 'YYYY-MM-DDTHH:00:00Z'
    user_id               TEXT NOT NULL,
    client_app            TEXT NOT NULL,
    model                 TEXT NOT NULL,
    input_tokens          INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens         INTEGER NOT NULL DEFAULT 0,
    api_nano_usd          INTEGER NOT NULL DEFAULT 0,
    quota_nano_usd        INTEGER NOT NULL DEFAULT 0,
    step_count            INTEGER NOT NULL DEFAULT 0,
    unpriced_count        INTEGER NOT NULL DEFAULT 0,
    updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    PRIMARY KEY (group_id, pool_id, bucket_hour, user_id, client_app, model)
) WITHOUT ROWID;

-- 8. Official quota windows (4 rows per group: ('gemini','5h'), ('gemini','7d'), ('3p','5h'), ('3p','7d'))
CREATE TABLE IF NOT EXISTS quota_windows (
    group_id              TEXT NOT NULL REFERENCES groups(group_id) ON DELETE RESTRICT,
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
    PRIMARY KEY (group_id, pool_id, window_type)
);

-- 9. Per-group key-value store for group_config, model_rates, calibration state ('cal:<pool>:<win>'),
--    state_cache (with valid_until + CAS version), state_version, alert_state, and
--    per-code single-use enroll entries ('enroll:<sha256_code>').
CREATE TABLE IF NOT EXISTS config_kv (
    group_id   TEXT NOT NULL REFERENCES groups(group_id) ON DELETE RESTRICT,
    key        TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    PRIMARY KEY (group_id, key)
);

CREATE INDEX IF NOT EXISTS idx_config_kv_key
    ON config_kv (key, group_id);

-- 10. Hub-wide key-value store (e.g. global default model_rates shared across all family groups)
CREATE TABLE IF NOT EXISTS global_kv (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
