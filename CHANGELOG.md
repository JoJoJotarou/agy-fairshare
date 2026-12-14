# Changelog

All notable changes to `agy-fairshare` will be documented in this file.

## [Unreleased]

## [v0.1.0-beta.4] - 2026-12-14

### Decoupled Dual-Pool Cycles & Faster Post-Expiry 7D Refresh

- **Independent Overview & Breakdown Cycle Controls (`apps/server`, `apps/web`, `packages/shared`)**:
  - **Overview (`OverviewView`)**: Decoupled Gemini and 3P `5H`/`7D` toggles into independent per-pool state (`winByPool`), defaulting automatically to `7D` when `5H` is idle and `7D` is active.
  - **Breakdown & Recent Events (`/v1/breakdown`, `/v1/events/recent`)**: Single-pool views (`?mode=cycle&pool_id=gemini|3p&cycle=N`) now paginate and compare along each pool's independent official 7D cycle timeline with remembered per-view cycle offsets; the All-pools view (`?mode=calendar&cycle=N`) aggregates across unified hour-aligned rolling 7-day windows so staggered Gemini/3P reset schedules never misalign. Extended `/v1/events/recent` cursors with `mode` pinning and validation while preserving `pool_id` as an independent filter in both modes.
- **Post-Expiry Cycle Refresh & Syncing State (`apps/server`, `apps/web`, `collector`)**:
  - **Bounded Post-Expiry Syncing State**: `computeWindowEffectiveTiming` now emits `awaiting_new_cycle: true` on expired windows for a bounded 15-minute window (`POST_EXPIRY_REFRESH_WINDOW_MS`, clamping cache `nextBoundaryMs`), cleanly distinguishing post-expiry refresh gaps from never-anchored idle pools. Overview displays a syncing pill, polls at 15s while awaiting, and schedules a one-shot refresh shortly after upcoming reset boundaries.
  - **Collector Fast Anchor Refresh (`collector/internal/syncer`)**: During the 15-minute post-expiry window (tracked from both sent anchors and Hub state snapshots), T3 cache anchor uploads shorten their throttle floor to 15s and CLI fallback probes (`agy usage --json`) temporarily bypass `group_skip_minutes` with a 60s probe cooldown while preserving full exponential backoff on probe failures.
- **Phantom Cycle Tolerance & Calibration Orphan Cleanup (`apps/server`)**:
  - Shared `computePool7dSynthesisThreshold` with `SYNTHETIC_USAGE_TOLERANCE_MS` (60s) eliminates phantom `-2` synthetic history cycles caused by sub-minute clock jitter between earliest usage events and Google's initial anchor start.
  - `finalizePendingClosedCyclesForGroup` now deletes unlearned `finalized_at IS NULL` orphan rows in `cap_cycles` (0-SCAN PK delete inside the CAS batch) when a closing cycle has insufficient quiet/full-cycle signal to finalize.

## [v0.1.0-beta.3] - 2026-12-13

### Calibration v4 (Quiet-Median Milestones & Linked 5H Caps)

- **7D Quiet-Median 15%-Milestone Calibration (`cal4:*`)**: Replaced v3's 10-minute Bayesian micro-slice fusion, online `rel_sd` variance, and independent 5H learner (`apps/server/src/calEstimator.ts`, `apps/server/src/calibration.ts`) with a transparent direct-division model:
  - Per-device anchor snapshots are aggregated via cross-device median (immune to single-device offset/ping-pong, with `≥ 2.0pp` spread diagnostics and zero dependence on the family manager's machine).
  - Evaluates clean `(P, U)` at `15% → 30% → 45% → 60% → 75% → 90%` milestones (and same-device `ΔP` differentials during mid-week initial cycles) only after `≥ 30m` group quiet time, `≥ 2` quiet-window samples (median-smoothed against `0.4–0.8pp` replica jitter, waiting out `> 1.0pp` reservation-refund rebounds), and online collector flush alignment (`>= 0.1.0-beta.2`).
  - Protects against missed-collector cap collapse via a `> 15%` downward plunge confirmation gate (`POST /v1/admin/windows/:pool/7d/apply-measured`) and an emergency physical floor rescue preventing `cap_usd < u_total_usd` member lockout; immediately finalizes closing cycles into `cap_cycles` on rollover.
- **Linked 5H Caps & Manual Override**: 5H caps now derive automatically from 7D (`Gemini 1/4`, `3P 1/2`) unless manually locked via `PUT /v1/admin/windows/:pool/:win/cap`; fixed spurious 5H rollovers caused by idle `100%` sliding `reset_at` windows (`apps/server/src/cycleHistory.ts`) and added lazy cron cleanup for legacy `cal3:*` and `cycle_history_5h` keys.
- **Simplified Admin Calibration UI (`apps/web`)**: Updated `WindowCapsCard`, `CalibrationWindowPanel`, and `CalibrationChart` with plain-language `U ÷ P` formulas, `15%–90%` milestone progress, multi-device spread warnings, `> 15%` plunge confirmation banners, manual lock/auto controls, and compact linked 5H controls; removed superseded v3 calibration diagram assets under `docs/assets/` and synced [`docs/CALIBRATION.md`](./docs/CALIBRATION.md) and [`docs/DESIGN.md`](./docs/DESIGN.md).

### Collector: Full T3 Code Deployment Mode Support

- **Multi-Home & `T3CODE_HOME` Discovery**: Added `T3CODE_HOME` auto-discovery, `extra_homes` config support (`collector/internal/config/config.go`), collision-free `t3:<hash8>:<instance>` root IDs for extra homes, and repeatable `enroll --t3-home <path>` flags.
- **Custom T3 Home Hook Attribution Fix**: Reordered `collector/internal/cli/hook.go` matching so custom `T3CODE_HOME` paths containing `/providers/antigravity/.../antigravity-acp/` are never misclassified as `antigravity-app`.
- **WSL / Remote Client / Linked Environments Diagnostics**: `doctor` and `enroll` now inspect T3 `desktop-settings.json` / `settings.json` (`wslBackendEnabled`, `wslMode`, `wslOnly`, `wslDistro`, `localEnvironmentEnabled`, `linkedEnvironmentsEnabled`) and emit actionable guidance when the backend runs inside WSL or on remote servers, while redacting custom `extra_homes` paths in `doctor --redact`; documented all 5 T3 modes in [`docs/ACCOUNT_ATTRIBUTION.md`](./docs/ACCOUNT_ATTRIBUTION.md).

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
