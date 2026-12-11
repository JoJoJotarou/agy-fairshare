<div align="center">

# agy-fairshare

**Transparent usage accounting, fair-share tracking, and alerts for 2–6 member Google Antigravity family groups**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Shared Contracts](https://img.shields.io/badge/Contracts-TypeScript%20Shared%20Package-success.svg)](./packages/shared/src/index.ts)
[![Free Hosting](https://img.shields.io/badge/Backend-Cloudflare%20Workers%20%2B%20D1-F38020.svg)](./docs/DEPLOYMENT.md)

[Quick Start](#5-minute-quick-start) · [Deployment Guide (ZH)](./docs/DEPLOYMENT.md) · [4-Client Attribution (ZH)](./docs/ACCOUNT_ATTRIBUTION.md) · [Design (ZH)](./docs/DESIGN.md) · [Privacy (ZH)](./docs/PRIVACY.md) · [简体中文](./README.md)

</div>

---

## What Problem Does It Solve?

When 2–6 people share a Google One (AI Pro / AI Ultra) Antigravity subscription, everyone draws from the same shared pools (**Gemini** and **3P**, each with a **5-hour** and **7-day** window). The official UI only shows total remaining `%`, not who used how much.

`agy-fairshare` runs a zero-CGO static single-file Go binary on each member's computer (no Node or Python runtime required) that reads only structured local state and numeric token/model stats, then syncs them to a self-hosted **Cloudflare Workers + D1** dashboard (**Single Operator Hub**: 1 deployment hosts `1..N` independent family groups) so everyone sees the same numbers and gets warned before overspending.

---

## 5-Minute Quick Start

### Operator Hub Setup (1 Cloudflare Workers + D1 deployment hosts N groups)

> Prerequisites: **Node.js ≥ 22.13.0**, **pnpm 10**, and a free Cloudflare account.

1. **Install dependencies & prepare config**: Clone the repository, run `pnpm install --frozen-lockfile` at the repo root, and copy `cp apps/server/wrangler.toml.example apps/server/wrangler.toml` (never commit your personal `database_id`).
2. **Create D1, migrate & set secret**: Inside `apps/server/`, run `pnpm exec wrangler d1 create agy-fairshare`, paste the `database_id` into `wrangler.toml`, run `pnpm exec wrangler d1 migrations apply agy-fairshare --remote`, and set an admin secret (`>= 16` chars) with `pnpm exec wrangler secret put ADMIN_TOKENS`.
3. **Deploy & initialize**: Back at the repository root, run `pnpm run deploy`. Sign in with `ADMIN_TOKENS` (Single Operator model) → create a family group and set the **Family Manager** email (Google Family Groups allow up to 6 seats: 1 manager + up to 5 members; the manager can optionally hold 0% unused) → add members and emails → share each person's **single global personal dashboard link** (`/#token=...` from **People** management, which lets them switch across all active groups they belong to) and device enroll code.

> Full deployment, custom domain / TLS 1.3 troubleshooting, backup & routine upgrade guide: [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md)

### Member Setup (3 steps per computer, `v0.1.0`)

1. **Install the collector** (set `AGY_FAIRSHARE_VERSION=v0.1.0` or PowerShell `-Version v0.1.0` to pin a release; defaults to latest):
   - macOS / Linux / Remote SSH (if `agy-fairshare` is not found right after install, run `export PATH="$HOME/.local/bin:$PATH"` or open a new shell):
     ```sh
     curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh
     ```
   - Windows (PowerShell):
     ```powershell
     irm https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.ps1 | iex
     ```
2. **Enroll this device (auto-matches family emails & interactive CLI/T3 trust)**:
   ```sh
   agy-fairshare enroll --hub "https://your-family.workers.dev" --code "ENROLL_CODE_FROM_ADMIN"
   ```
3. **Install optional plugin, start background service & run diagnostics**:
   ```sh
   agy-fairshare install-plugin    # Recommended for same-window account switching & inline warnings
   agy-fairshare service install   # Enable auto-start on login and start daemon
   agy-fairshare doctor            # Verify local config, 4-client attribution, plugin, service & Hub (add --redact to share)
   ```

---

## Core Rules & Architecture

1. **Numbers Only, Never Content (Privacy Boundary)**: The collector checks a local-only `family_emails` allowlist (or user-confirmed single-account trust lists) and automatically excludes personal, work/enterprise, and BYOM sessions. Source code, prompts, file paths, OAuth credentials, and plaintext emails **never leave your computer** or enter logs (see [`docs/PRIVACY.md`](./docs/PRIVACY.md)).
2. **Single Operator Hub & Three-Layer Identity**: One Hub hosts `1..N` independent family groups using a `persons` (global people + single permanent magic link) → `person_emails` (global email vault, at most 1 active family group per Google email) → `members` (per-group seats) model aligned with Google Family Group rules.
3. **Dual-Track USD Valuation & 3-Sample Auto-Median Calibration**: Tracks both intuitive list-price spend (`api_usd`) and pool-weighted spend (`quota_usd = api_usd * quota_multiplier`). Estimated pool baseline `C` starts from plan-tier presets (`pro_1x`, `ultra_5x`, `ultra_20x`) and locks to the median of 3 clean official-snapshot intervals; any gap between official remaining `%` and reported member spend is isolated as **unexplained `%`** rather than inflating active members.
4. **Dual-Window Fair Share (7D-First, No Borrowing Debt)**: Computes 7-day remaining share first (protecting non-overspending members via water-filling redistribution), then caps 5-hour allowances strictly by 7-day remaining (`$0` in new 5h cycles once weekly share is exhausted). 5h windows never borrow; 7d tail surplus sharing is opt-in (default OFF) in Group Settings.
5. **Tiered Alerts & Multi-Channel Notifiers**: Configurable personal warning/near-limit/overspend/repeat reminders and pool-low alerts via **WeCom**, **Feishu**, **Telegram**, and **Generic Webhook**.
6. **UTC Segmented Storage & Bilingual Web UI**: Stores and computes everything in UTC and integer `nano-USD` (`usage_segments` + `usage_rollups` edge-spliced queries within Cloudflare's Free Tier). The bilingual **EN / 中文** dashboard includes **Quota Overview**, **Usage Summary** (official 7D-cycle pagination with Day 1–Day 7 trends & period-over-period comparison), **Recent Events**, **Model Rates**, **My Devices**, **Profile**, and **People**.

---

## Components & 4-Client Zero-Log-Scraping Attribution

| Component | Where It Runs | Responsibility |
| :--- | :--- | :--- |
| **Local Collector (Static Go Binary)** | Each member's machine (macOS / Windows / Linux / SSH) | **Zero Log Scraping**; clean 5-item layout under `~/.agy-fairshare/` (`config.json`, `tokens.json`, `state/`, `spool/`, `logs/`); offline spooling, `backfill`, and `proxy` management |
| **Cloudflare Workers + D1 Hub & Web UI** | Self-hosted Cloudflare Worker + D1 (1 per Hub) | Segmented storage, dual-window fairness, calibration, group notifications, daily retention cleanup; passwordless member access via global personal link |
| **Optional Native Plugin ([`plugin/`](./plugin/README.md))** | `~/.gemini/config/plugins/agy-fairshare` | `<50ms` read-only `PreInvocation` hook; writes irreversible SHA-256 `0600` bookmarks to `~/.agy-fairshare/state/turn-accounts.jsonl` for same-window account switching and inline warnings |

All 4 clients are attributed via structured local state or explicit single-account trust (details in [`docs/ACCOUNT_ATTRIBUTION.md`](./docs/ACCOUNT_ATTRIBUTION.md)):

- **Antigravity App**: `app_storage.json` (with torn-write retry & enterprise account skip) + `~/.gemini/antigravity/brain`.
- **Antigravity IDE**: pure-Go read-only `state.vscdb` (`google.google-antigravity` + `-wal` overlay), sharing `~/.gemini/antigravity/brain`.
- **Antigravity CLI (`agy`)**: `agy usage --json` + `~/.gemini/antigravity-cli/brain` (isolated file token via `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` or single-account trust via `enroll` / `trust`).
- **T3 Code**: `~/.t3/userdata/settings.json` + `~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/` + `~/.t3/caches/*.json` (automatically skips proxy and BYOM instances).

---

## CLI Command Reference

Run `agy-fairshare --help` or `agy-fairshare <cmd> --help` for full flags and usage:

| Command | Purpose |
| :--- | :--- |
| `agy-fairshare [--lang zh\|en] <cmd>` | Switch CLI output language (`zh` / `en`, or set `AGY_FAIRSHARE_LANG`) |
| `agy-fairshare enroll --hub <URL> --code <CODE>` | Enroll device, match family emails, and configure trust (`--proxy`, `--trust-cli`, `--non-interactive`) |
| `agy-fairshare install-plugin` / `uninstall-plugin` | Install or remove the native Antigravity `PreInvocation` plugin (macOS / Linux / Windows) |
| `agy-fairshare service <install\|uninstall\|start\|stop\|restart\|status\|logs>` | Manage background daemon & auto-start on login |
| `agy-fairshare proxy [status\|set <url\|direct>\|clear]` | Inspect, set, or clear an explicit Hub proxy for the collector (`--json`) |
| `agy-fairshare doctor [--redact] [--json]` | Diagnose local config, 4-client attribution, plugin, service & Hub connectivity (`--redact` masks sensitive values) |
| `agy-fairshare trust [--t3 <id>] [--cli] [--untrust]` | Trust or untrust single-account T3 instances or CLI |
| `agy-fairshare status [--group <id>] [--json]` | Inspect locally cached 5h / 7d quotas & personal progress |
| `agy-fairshare backfill [--days N \| --since <RFC3339>] [--until <RFC3339>] [--source <id>] [--owned-only] [--dry-run]` | Backfill historical usage; use `--list` or `--rollback <id>` to inspect/revert |
| `agy-fairshare uninstall [--purge] [--yes]` | Stop service, remove plugin, and optionally purge local `~/.agy-fairshare` data |

---

## Documentation & Code Sources of Truth

- **Release Notes**: [`CHANGELOG.md`](./CHANGELOG.md)
- **Deployment Guide (Cloudflare Workers + D1, ZH)**: [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md)
- **4-Client Attribution & Zero-Log Architecture (ZH)**: [`docs/ACCOUNT_ATTRIBUTION.md`](./docs/ACCOUNT_ATTRIBUTION.md)
- **Architecture & Fairness Overview (ZH)**: [`docs/DESIGN.md`](./docs/DESIGN.md)
- **Native Plugin (`plugin/`)**: [`plugin/README.md`](./plugin/README.md)
- **Privacy, Security & Disclaimer**: [`docs/PRIVACY.md`](./docs/PRIVACY.md) · [`SECURITY.md`](./SECURITY.md) · [`DISCLAIMER.md`](./DISCLAIMER.md)
- **Code Sources of Truth**: [`packages/shared/src/schemas.ts`](./packages/shared/src/schemas.ts) · [`packages/shared/src/constants.ts`](./packages/shared/src/constants.ts) · [`apps/server/migrations/0001_initial.sql`](./apps/server/migrations/0001_initial.sql) · [`apps/server/src/fairness.ts`](./apps/server/src/fairness.ts)
- **Contributing & Repo Gate**: [`CONTRIBUTING.md`](./CONTRIBUTING.md) · `pnpm check && pnpm check:go`
