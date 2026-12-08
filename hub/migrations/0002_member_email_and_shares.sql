-- Migration 0002: Member google_email, custom device_name, and global_kv for Hub-wide model_rates
-- Safe to apply incrementally on existing Cloudflare D1 databases and fresh deployments.

ALTER TABLE members ADD COLUMN google_email TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_members_group_email
    ON members (group_id, google_email)
    WHERE google_email IS NOT NULL AND status != 'removed';

ALTER TABLE devices ADD COLUMN device_name TEXT;

CREATE TABLE IF NOT EXISTS global_kv (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
