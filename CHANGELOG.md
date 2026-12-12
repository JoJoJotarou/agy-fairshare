# Changelog

All notable changes to `agy-fairshare` will be documented in this file.

## [Unreleased]

## [v0.1.0-beta.2] - 2026-12-12

### Calibration v3

- **Trust-Start + Relearn-Every-Cycle Calibration**: Replaced v2's cross-cycle Kalman fusion, live drift reset, partial-coverage one-sided lower bound, and 5H↔7D `ρ` coupling with the v3 trust model (`apps/server/src/calEstimator.ts`, `apps/server/src/calibration.ts`): each cycle starts from the previous finalized cycle's cap (inflated prior `rel_sd`: `0.20` for 7D, `0.12` for 5H; `0.50` for presets), locks a per-cycle trust start after all active members have enrolled devices, selects the latest official reading at or before `now - 2m` (`FLUSH_SAFETY_MARGIN_MS`) with spend aligned to the exact same timestamp, recomputes from scratch on post-trust `(U_post, ΔP_post)`, immediately finalizes the closing cycle's latest estimate into `cap_cycles` on cycle rollover so the next cycle inherits it from second 1, evaluates stateless `> 8%` deviation alerts, and splits gaps into `pre_trust_gap_pct`, `syncing_pct`, and `not_joined_count`.
- **Collector Idle Sync Heartbeat**: Added a lightweight 15-minute collector watermark heartbeat (`POST /v1/ingest` with `events: []`) when the local scan succeeds cleanly and the upload queue is empty so online sync indicators stay green without blocking group calibration on idle machines.
- **Database Migration (`0002_calibration.sql`)**: Added [`apps/server/migrations/0002_calibration.sql`](./apps/server/migrations/0002_calibration.sql) introducing nullable `quota_windows.cap_rel_sd REAL` and `WITHOUT ROWID` tables `cap_cycles` (per-cycle prior/estimate/finalized ledger) and `cap_points` (bucketed 1h/10m intra-cycle curves), with 0-SCAN PK-prefix cron retention cleanup and lazy cleanup of legacy `cal:*` / `cal2:*` KV keys.
- **Admin Calibration API & Member Payload Privacy**: Added `GET /v1/admin/calibration` (`AdminCalibrationResponseSchema` in `packages/shared`) returning current estimates, gap breakdowns, deviation alert status, current-cycle curve points, and the last ≤12 finalized cycles; updated `POST /v1/admin/windows/:pool/:win/recalibrate` to restart the current cycle's trust start at the next settled reading; added gap breakdown fields to member `/v1/state` & `/v1/dashboard` while omitting `rel_sd` from member payloads.
- **Calibration v3 Visual Documentation**: Added illustrated guide [`docs/CALIBRATION.md`](./docs/CALIBRATION.md) with 7 self-contained light/dark SVG diagrams and 4 admin/member UI screenshots under `docs/assets/` covering worked examples, trust start, weekly relearning, three-way gap breakdown, deviation alerts, operational scenarios, known trade-offs, `cap_cycles` / `cap_points` storage, and admin APIs; updated [`docs/DESIGN.md`](./docs/DESIGN.md), [`README.md`](./README.md), and [`README.en.md`](./README.en.md) and removed drift-prone table/file/version counts across docs.

### Fixes & Improvements

- **Anchor & Model Mapping**: Ignored spurious idle anchor resets on unexpired quota windows and added Flash worker model aliases (`2bd2717`).
- **Cloudflare Workers Builds & Docs**: Removed `secrets.required` from `wrangler.jsonc` to avoid first-deploy deadlocks in Workers Builds and removed `workers_dev=false` from the custom-domain deployment example (`7dfed92`, `e7e94bc`).
- **Windows Collector CI**: Fixed Windows `RegCloseKey` `errcheck` lint and made HOME, file rotation, and plugin/plist collector tests Windows-compatible (`57491e9`, `065cb53`).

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
