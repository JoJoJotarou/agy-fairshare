# Changelog

All notable changes to `agy-fairshare` will be documented in this file.

## [v0.1.0-beta.1] - 2026-12-11

First public beta release of `agy-fairshare` for 2–6 member Google Antigravity family groups.

### Highlights

- **Single Operator Hub (Cloudflare Workers + D1)**:
  - Host `1..N` independent Google Family Groups on a single free-tier Worker + D1 instance (`apps/server/migrations/0001_initial.sql`).
  - Three-layer identity model (`persons` → `person_emails` → `members`) aligned with Google Family Group constraints (max 6 seats per group, 1 Google email per active family group, single permanent global personal link per person).
  - Segmented UTC hourly storage (`usage_segments`) paired with integer `nano-USD` rollups (`usage_rollups`), `±2h` cross-hour deduplication, monotonic group CAS guard, and daily retention cleanup cron.
- **Fairness & Quota Calibration**:
  - Dual-track USD valuation (`api_usd` and `quota_usd = api_usd * quota_multiplier`) across `gemini` and `3p` pools and `5h` / `7d` windows.
  - Plan-tier presets (`pro_1x`, `ultra_5x`, `ultra_20x`) with 3-sample median calibration and isolated unexplained `%` reporting.
  - 7D-first water-filling fair share with optional opt-in 7D tail surplus sharing (5H never borrows), multi-threshold pool-low alerts, and tiered overspend reminders via WeCom, Feishu, Telegram, and Generic Webhook.
- **Bilingual Web Dashboard (`apps/web/`)**:
  - Chinese / English UI with light/dark theme and profile-synced preferences.
  - Quota Overview, official 7D-cycle Breakdown (Day 1–Day 7 trends & period-over-period comparison), Recent Events, Model Rates, My Devices, Profile, Group Settings, and global People management.
- **Zero-Log Cross-Platform Go Collector (`collector/`) & Native Plugin (`plugin/`)**:
  - Zero-CGO static Go binary supporting macOS, Windows, and Linux/SSH (`scripts/install.sh` and `scripts/install.ps1`).
  - Structured zero-log-scraping attribution across Antigravity App, Antigravity IDE, Antigravity CLI (`agy`), and T3 Code, plus `install-plugin` SHA-256 `turn-accounts.jsonl` bookmarks for same-window account switching.
  - Full CLI lifecycle tooling: `enroll`, `run`, `service`, `proxy`, `doctor` (with `--redact`), `trust`, `status`, `backfill` (with `--dry-run`, `--list`, `--rollback`), and `uninstall`.
