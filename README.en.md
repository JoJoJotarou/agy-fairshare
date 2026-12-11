<div align="center">

# agy-fairshare

**Transparent usage accounting, fair-share tracking, and alerts for 2–6 member Google Antigravity family groups**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Shared Contracts](https://img.shields.io/badge/Contracts-TypeScript%20Shared%20Package-success.svg)](./packages/shared/src/index.ts)
[![Free Hosting](https://img.shields.io/badge/Backend-Cloudflare%20Workers%20%2B%20D1-F38020.svg)](./docs/adr/0001-serverless-cloudflare-d1.md)

[Quick Start](#-5-minute-quick-start) · [Deployment Guide](./docs/DEPLOYMENT.md) · [User Guide](./docs/USER_GUIDE_CONCEPT.md) · [Design (ZH)](./docs/DESIGN.md) · [Privacy](./docs/PRIVACY.md) · [简体中文](./README.md)

</div>

---

## What Problem Does It Solve?

When 2–6 people share a Google One (AI Pro / AI Ultra) Antigravity subscription, everyone draws from the same shared pools (**Gemini** and **3P Claude**, each with a **5-hour** and **7-day** window). The official UI only shows total remaining `%`, not who used how much.

`agy-fairshare` runs a zero-CGO static single-file Go binary on each member's computer (no Node / Python runtime required, organized cleanly into 5 items under `~/.agy-fairshare/`: `config.json`, `tokens.json`, `state/`, `spool/`, `logs/`) that reads only numeric usage stats (timestamp, client, model, token counts) and sends them to a private Cloudflare Workers + D1 dashboard (free tier, **9 D1 tables, 0 triggers**) so everyone sees the exact same numbers.

---

## 5-Minute Quick Start

### Admin (1 Cloudflare Workers + D1 deployment per group)

1. **Create D1 & Apply Migrations**: Inside `apps/server/`, copy `wrangler.toml.example` to `wrangler.toml` (never commit your personal `database_id`), create D1 via `npx wrangler d1 create agy-fairshare`, paste the `database_id`, and run `npx wrangler d1 migrations apply agy-fairshare --remote`.
2. **Set Admin Secret & Deploy**: In the same directory run `npx wrangler secret put ADMIN_TOKENS` (>= 16 chars, comma-separated for zero-downtime rotation), then back at the repository root run `pnpm install --frozen-lockfile && pnpm run deploy`.
3. **Initialize Group**: Open the deployed Web UI (bilingual **EN / 中文** toggle), sign in with `ADMIN_TOKENS` (single platform-admin model), create your group and set the required **Family Manager** (Google Family Groups support up to 6 seats: **1 manager + up to 5 invited members**; the manager can choose to use quota or hold their seat at 0% unused), invite up to 5 members with their Google emails, and share each invited member's personal dashboard link (`/#token=...`) & device enroll code.

> Full deployment, backup & clean reset guide (if upgrading from legacy `usage_events`): [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md)

### Member (3 steps per computer)

1. **Install the collector**:
   - macOS / Linux / Remote SSH:
     ```sh
     curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh
     ```
   - Windows (PowerShell):
     ```powershell
     irm https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.ps1 | iex
     ```
2. **Enroll this device**:
   ```sh
   agy-fairshare enroll --hub "https://your-family.workers.dev" --code "ENROLL_CODE_FROM_ADMIN"
   ```
3. **Install plugin, background service, and run diagnostics**:
   ```sh
   agy-fairshare install-plugin    # Recommended for same-window account switching & inline quota warnings
   agy-fairshare service install   # Enable auto-start on login and start daemon
   agy-fairshare doctor            # 8-item diagnostic check (add --redact when sharing output)
   ```

---

## How It Works (Plain Rules)

1. **Dual-Track USD Valuation**:
   - **Estimated Spend (`api_usd`)**: converts tokens using public API list prices so everyone has an intuitive dollar measure.
   - **Quota Spend (`quota_usd`)**: multiplies `api_usd` by each model's platform quota weight (e.g., `3.0x` for `gemini-4-carbon`, `1.0x` for others, editable by admin).
2. **Estimated Pool Baseline (`C`) + 3-Sample Auto-Median Calibration**:
   - Google only reports remaining `%`, not dollar caps. `C` is always an estimated reference baseline: it starts from built-in tier estimates (Pro `1x`, Ultra `5x`, Ultra `20x`), then auto-locks to the median of 3 clean official-snapshot intervals — no noisy online EWMA drift.
   - Missing/unmonitored devices never inflate honest members' `%`; any gap appears separately as **unexplained `%`**.
3. **Dual-Window Fair Share (7d-First)**:
   - Compute 7-day remaining share first, then cap 5-hour allowance strictly by 7-day remaining (anyone who finishes their weekly share gets `$0` in new 5-hour cycles).
   - **7d tail surplus sharing is opt-in (7d only, default OFF)** in Group Settings (`1–72` hours before 7d reset; 5h windows do not do tail borrow).
   - Outside active 7d tail surplus sharing, strict reminders fire at **80%**, **95%**, **100%**, and repeat every **+3% personal share** (or every **10 minutes**) if overspending continues.
4. **Why It Stays Comfortably Within Cloudflare's Free Tier (`usage_segments` + `usage_rollups`)**:
   - Instead of writing 6+ index/table rows per event (`usage_events`), events are packed by UTC hour into `usage_segments` (~**8 total D1 writes** for a 30-event live batch — **>22× fewer writes**) alongside a zero-secondary-index hourly ledger (`usage_rollups`) in integer nano-USD.
   - Time-range queries splice **exact-second edge hours (`usage_segments`) + whole interior hours (`usage_rollups`)** for **100% second-exact results**, storing everything in UTC (zero `group_timezone` config) and bucketing `daily[]` into official 7D-cycle Day 1–Day 7 24h slots in Worker memory.
   - Verified on real Miniflare D1: a 6-member heavy Ultra 20x group (18,000–36,000 events/day) uses only **10.4%–17.6%** of D1's 100k `rows_written`/day limit and **5.8%–6.3%** of the 5M `rows_read`/day limit (full breakdown in [`docs/DESIGN.md`](./docs/DESIGN.md)).
5. **Bilingual UI & Detailed Breakdown**: Web dashboard supports **EN / 中文** switching (CLI supports `--lang zh|en`), **Overview**, **Breakdown** (official 7D-cycle pagination with Day 1–Day 7 trends & period-over-period comparison, cursor-paginated **Recent Calls**, and **Model Rates**), and **My Devices**, with hidden-tab poll suppression (`refreshWhenHidden: false`) and auto-poll disabled on historical cycles (`cycle < 0`).

---

## 4-Client Zero-Log-Scraping Architecture

`agy-fairshare` **never scrapes plain-text CLI or ACP runtime logs**. Every client is attributed using structured local state or explicit single-account trust:

- **Antigravity App**: reads `app_storage.json` (structured JSON with torn-write retry) + `~/.gemini/antigravity/brain`.
- **Antigravity IDE**: pure-Go read-only SQLite parser on `state.vscdb` (`google.google-antigravity` + `-wal` overlay + torn-write retry; never borrows App credentials). Do not launch the desktop App from an IDE integrated terminal (it inherits `VSCODE_*` env vars).
- **Antigravity CLI (`agy`) & T3 Code**:
  - On macOS (Keychain), Windows (Credential Manager), and Linux Desktop (Secret Service), `agy` defaults to the global OS keyring and shares login state with App/IDE without writing token files (only headless Linux / SSH / Docker falls back to file storage automatically).
  - **Multi-account / isolated convention (Recommended)**: Set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` (in T3 instance Environment Variables, or `~/.zshrc` / `~/.bashrc` / Windows User Env for CLI) and re-login once. Each client/instance writes its own isolated `0600` `antigravity-oauth-token` — zero conflict between CLI and T3.
  - **Single-account dedicated convention (Zero env var needed)**: Interactive `agy-fairshare enroll` auto-detects T3 instances (showing UI `displayName`) and CLI and writes `t3_instances` or `trusted_clients: ["antigravity-cli"]` on confirmation. Manage anytime with `agy-fairshare trust --t3 <id>` / `--cli` (`--untrust`).
- **Same-window switching**: `agy-fairshare install-plugin` writes SHA-256 hashed path & email byte-offset bookmarks to `0600` `~/.agy-fairshare/state/turn-accounts.jsonl` (auto-compacted, zero plaintext emails/paths on disk).

The per-client attribution rules and the single authoritative tested-version baseline live in one place: [docs/ACCOUNT_ATTRIBUTION.md](./docs/ACCOUNT_ATTRIBUTION.md) (baseline verified on macOS; Windows and Linux paths & service managers — Task Scheduler / `systemd --user` — are cross-platform compiled and unit-tested, pending live OS testing).

---

## CLI Lifecycle Commands

| Command                                                                                            | Purpose                                                                                                              |
| :------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------- |
| `agy-fairshare [--lang zh\|en] <cmd>`                                                                | Switch CLI output language (`zh` / `en`, or via `AGY_FAIRSHARE_LANG`)                                              |
| `agy-fairshare enroll --hub <URL> --code <CODE>`                                                   | Enroll device (`--non-interactive`, `--trust-cli`); install the plugin and service with the dedicated commands below |
| `agy-fairshare install-plugin` / `uninstall-plugin`                                                | Install or remove the native Antigravity PreInvocation plugin (macOS / Linux / Windows)                              |
| `agy-fairshare service <install\|uninstall\|start\|stop\|restart\|status\|logs>`                   | Manage background daemon & auto-start on login                                                                       |
| `agy-fairshare doctor [--redact] [--json]`                                                         | Run 8-item diagnostic check (use `--redact` to mask emails when sharing)                                             |
| `agy-fairshare trust [--t3 <id>] [--cli] [--untrust]`                                              | Trust or untrust single-account T3 instances / CLI                                                                   |
| `agy-fairshare status [--group <id>] [--json]`                                                     | Inspect locally cached 5h / 7d quotas & personal progress                                                            |
| `agy-fairshare backfill [--days N \| --since <RFC3339>] [--until ...] [--source ...] [--owned-only] [--dry-run]` | Backfill historical usage; use `--list` or `--rollback <id>` to inspect/revert                                       |
| `agy-fairshare uninstall [--purge] [--yes]`                                                        | Stop service, remove plugin, and optionally purge local data                                                         |

---

## Documentation

- [Cloudflare Workers + D1 Deployment Guide (ZH)](./docs/DEPLOYMENT.md)
- [Setup, 4-Client Guide, Service & Uninstall (ZH)](./docs/USER_GUIDE_CONCEPT.md)
- [4-Client Attribution & Zero-Log Architecture (ZH)](./docs/ACCOUNT_ATTRIBUTION.md)
- [Architecture & Fairness Rules (ZH)](./docs/DESIGN.md)
- [Native Plugin (`plugin/`)](./plugin/README.md)
- [Privacy & Security](./docs/PRIVACY.md) · [Compliance](./docs/COMPLIANCE.md) · [SECURITY.md](./SECURITY.md)
- [ADRs](./docs/adr/README.md) · [Shared Contracts](./packages/shared/src/index.ts) · repo-wide check: `pnpm check`
