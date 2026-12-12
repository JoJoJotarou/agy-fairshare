-- Calibration v3: pool cap uncertainty, cycle ledger, and intra-cycle curve tables.
-- Additive and backward-compatible with 0001_initial.sql (0 triggers, 0-SCAN PK-prefix access).
--
-- Design choices:
--   * `cap_cycles` stores one row per (group_id, pool_id, window_type, cycle_start_at).
--     While a cycle is active, a live row is upserted on each settle with `finalized_at IS NULL`;
--     at cycle close (after device logs flush / grace elapses), `finalized_at` is stamped with the
--     UTC ISO timestamp and the row becomes the immutable prior for the next cycle.
--   * `cap_points` stores intra-cycle curve buckets (7d -> 1 hour, 5h -> 10 minutes), upserting
--     the latest settlement snapshot per bucket.
--   * Retention is enforced by cron via WITHOUT ROWID PK-prefix range deletes:
--     cap_points 7d = 8 cycles (56d), cap_points 5h = 48h,
--     cap_cycles 7d = 400d, cap_cycles 5h = 14d.

ALTER TABLE quota_windows ADD COLUMN cap_rel_sd REAL;

CREATE TABLE IF NOT EXISTS cap_cycles (
    group_id          TEXT NOT NULL REFERENCES groups(group_id) ON DELETE RESTRICT,
    pool_id           TEXT NOT NULL CHECK (pool_id IN ('gemini', '3p')),
    window_type       TEXT NOT NULL CHECK (window_type IN ('5h', '7d')),
    cycle_start_at    TEXT NOT NULL,
    cycle_end_at      TEXT,
    trust_start_at    TEXT,
    p_trust_pct       REAL CHECK (p_trust_pct IS NULL OR (p_trust_pct >= 0 AND p_trust_pct <= 100)),
    prior_cap_usd     REAL NOT NULL CHECK (prior_cap_usd > 0),
    prior_rel_sd      REAL NOT NULL CHECK (prior_rel_sd > 0),
    prior_source      TEXT NOT NULL DEFAULT 'preset' CHECK (prior_source IN ('prev_cycle', 'preset')),
    cap_usd           REAL NOT NULL CHECK (cap_usd > 0),
    rel_sd            REAL NOT NULL CHECK (rel_sd > 0),
    u_post_usd        REAL NOT NULL DEFAULT 0 CHECK (u_post_usd >= 0),
    p_post_pct        REAL NOT NULL DEFAULT 0 CHECK (p_post_pct >= 0 AND p_post_pct <= 100),
    pre_trust_gap_pct REAL CHECK (pre_trust_gap_pct IS NULL OR (pre_trust_gap_pct >= 0 AND pre_trust_gap_pct <= 100)),
    deviation_pct     REAL,
    finalized_at      TEXT,
    updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    PRIMARY KEY (group_id, pool_id, window_type, cycle_start_at)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS cap_points (
    group_id          TEXT NOT NULL REFERENCES groups(group_id) ON DELETE RESTRICT,
    pool_id           TEXT NOT NULL CHECK (pool_id IN ('gemini', '3p')),
    window_type       TEXT NOT NULL CHECK (window_type IN ('5h', '7d')),
    cycle_start_at    TEXT NOT NULL,
    point_at          TEXT NOT NULL,
    cap_usd           REAL NOT NULL CHECK (cap_usd > 0),
    rel_sd            REAL NOT NULL CHECK (rel_sd > 0),
    p_used_pct        REAL NOT NULL CHECK (p_used_pct >= 0 AND p_used_pct <= 100),
    p_post_pct        REAL NOT NULL DEFAULT 0 CHECK (p_post_pct >= 0 AND p_post_pct <= 100),
    u_post_usd        REAL NOT NULL DEFAULT 0 CHECK (u_post_usd >= 0),
    syncing_pct       REAL CHECK (syncing_pct IS NULL OR (syncing_pct >= 0 AND syncing_pct <= 100)),
    pre_trust_gap_pct REAL CHECK (pre_trust_gap_pct IS NULL OR (pre_trust_gap_pct >= 0 AND pre_trust_gap_pct <= 100)),
    alert             INTEGER NOT NULL DEFAULT 0 CHECK (alert IN (0, 1)),
    not_joined_count  INTEGER NOT NULL DEFAULT 0 CHECK (not_joined_count >= 0),
    PRIMARY KEY (group_id, pool_id, window_type, cycle_start_at, point_at)
) WITHOUT ROWID;
