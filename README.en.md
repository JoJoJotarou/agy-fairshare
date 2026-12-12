<div align="center">

<a href="#preview">
  <img src="./docs/assets/hero-en.svg" alt="agy-fairshare — Fair, Transparent Quota Tracking for Google Antigravity Family Groups" width="100%" />
</a>

<br />

[![Release](https://img.shields.io/github/v/release/JoJoJotarou/agy-fairshare?include_prereleases&label=Release&color=111111)](./CHANGELOG.md) [![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Linux%20%7C%20Windows-1a5fd4)](./scripts/install.sh) [![Self-Host](https://img.shields.io/badge/Self--Host-Cloudflare%20Workers%20%2B%20D1-F38020)](./docs/DEPLOYMENT.md) [![Community: LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-e5a00d)](https://linux.do) [![License: MIT](https://img.shields.io/badge/License-MIT-52525b)](./LICENSE)

<br />

[Preview](#preview) · [Features](#features) · [Data & Privacy](#data--privacy) · [Quick Start](#quick-start) · [Docs](#documentation) · [简体中文](./README.md)

</div>

> [!NOTE]
> Currently in public **Beta** (see the Release badge above or [`CHANGELOG.md`](./CHANGELOG.md) for the latest version). Core features are ready for everyday use; bug reports and feedback are welcome via [Issues](https://github.com/JoJoJotarou/agy-fairshare/issues).

---

## Background

In a 2–6 member Google One (AI Pro / AI Ultra) family group, everyone shares the same Antigravity quota pools. The official `Usage` panel shows the remaining percentage and reset countdown for **Gemini Models** and **Claude and GPT models** across their `Weekly limit` and `5h limit` (for example, `46% left` and `90% left`), but it does not break usage down by member.

In practice, that leaves a few gaps:
- When remaining quota drops, it is hard to tell how much each person has used or has left.
- Members often work across multiple computers and clients while also using personal or work accounts, making manual tracking unreliable.
- Without reminders, someone can unknowingly exceed their weekly share and trigger rate limits for the rest of the group.

`agy-fairshare` runs a static single-file Go binary on each member's machine that reads only structured local model and token counts, syncs them to a self-hosted Cloudflare Workers + D1 dashboard, computes each person's share and headroom under your group's split rules, and sends alerts when usage approaches or crosses a limit.

---

## Preview

> The dashboard supports **English / 中文** and **Light / Dark mode**. The screenshots below switch automatically with your GitHub theme and use synthetic demo data.

### Quota Overview

Shows personal headroom, shared pool levels, isolated unsynced gaps (never distributed onto reporting members), and each member's 5H / 7D progress:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/dashboard-overview-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/dashboard-overview-en-light.png" />
    <img alt="agy-fairshare Quota Overview Dashboard" src="./docs/assets/dashboard-overview-en-light.png" width="100%" />
  </picture>
</p>

### Usage Summary

Pages through official 7-day reset cycles with same-pace comparison against the previous cycle, broken down by model, client (`App / IDE / CLI / T3 Code`), and member:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/dashboard-summary-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/dashboard-summary-en-light.png" />
    <img alt="agy-fairshare Usage Summary and 7D Trends" src="./docs/assets/dashboard-summary-en-light.png" width="100%" />
  </picture>
</p>

---

## Features

| Area | Details |
| :--- | :--- |
| **Equal & Custom Splits** | Supports both **equal** and **custom percentage** share modes across 2–6 members. Inactive seats or a manager-only seat can be paused or set to `0%`. |
| **7D-First Fair Share** | Computes 7-day remaining share first (overspending members drop to `$0` remaining without cutting into others' shares), then caps 5-hour windows by 7-day headroom. Any gap between official `%` and reported spend is shown separately as **Unsynced gap `%`**. |
| **Single Self-Hosted Hub for N Groups** | Runs on the free Cloudflare Workers + D1 tier. One deployment manages `1..N` independent Google Family Groups, and each member gets one permanent personal dashboard link that works across devices and switches between their active groups. |
| **4-Client Attribution** | Covers **Antigravity App / IDE / CLI (`agy`) / T3 Code**. The optional `<50ms` read-only `PreInvocation` plugin prevents misattribution when switching accounts in the same window and shows inline overspend reminders. |
| **Dual Valuation & Weekly Cap Learning** | Tracks both list-price API estimates and pool-weighted quota spend. Uses a trust-start + relearn-every-cycle estimator (`Pro 1x` / `Ultra 5x` / `Ultra 20x` presets on week 1, then relearned from post-trust spend vs. official `%` each cycle), splits gaps into not-joined / pre-trust gap / syncing, and flags `> 8%` deviations in the admin UI (see [`docs/CALIBRATION.md`](./docs/CALIBRATION.md), ZH). |
| **Multi-Channel Alerts** | Configurable personal warnings (80%), near-limit (95%), overspend repeat reminders, and pool-low notifications via **WeCom**, **Feishu**, **Telegram**, and **Generic Webhook**. |

---

## How It Works

```mermaid
flowchart LR
  subgraph Local["Each Member's Machine (macOS / Linux / Windows / SSH)"]
    direction TB
    C["4 Clients<br/>App · IDE · CLI · T3 Code"] -->|"Structured local counts + optional plugin bookmark"| G["agy-fairshare Go Collector<br/>Local family-email allowlist"]
  end

  subgraph Hub["Self-Hosted Hub (Cloudflare Workers + D1)"]
    direction TB
    A["HTTPS numeric counts & pool snapshots"] --> F["Fair-Share Engine · Auto-Calibration · Rollups"]
  end

  G -->|"Numbers only / offline spool"| A
  F --> W["Web Dashboard (EN / 中文 · Light / Dark)"]
  F --> N["Alerts (WeCom / Feishu / Telegram / Webhook)"]
```

---

## Data & Privacy

The collector reads only structured local state and numeric usage counts, without text log scraping. Full field-level details are documented in [`docs/PRIVACY.md`](./docs/PRIVACY.md).

| Sent to Your Own Hub | Stays Local (Never Read or Uploaded) |
| :--- | :--- |
| Normalized model name and client app (e.g. `antigravity-ide`) | Source code, diffs, prompts, and assistant replies |
| Input / Output / Cache Read / Cache Creation token counts | Local file paths, project names, Git repository metadata |
| Official pool remaining `%` and reset timestamps | Google OAuth `access_token`, `refresh_token`, Keychain, cookies |
| Sessions matching your local family-email allowlist | Personal, work/enterprise, proxy, and BYOM sessions |

Everything runs under your own Cloudflare account with no third-party relay, and historical usage rows are pruned daily based on your configured retention window.

---

## Quick Start

### 1. Deploy the Hub (Once per Operator)

#### Option A: One-Click Deploy to Cloudflare (Recommended)

Click below to clone the repository to your GitHub account, automatically provision and bind the D1 database, enter an `ADMIN_TOKENS` secret (`>= 16` chars), and deploy directly from the browser:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/JoJoJotarou/agy-fairshare)

#### Option B: Manual CLI Deployment

<details>
<summary>Expand local Wrangler CLI steps (requires Node.js ≥ 22.13.0 and pnpm 10)</summary>

<br />

```sh
# 1) Clone and install dependencies
git clone https://github.com/JoJoJotarou/agy-fairshare.git
cd agy-fairshare
pnpm install --frozen-lockfile

# 2) Copy a local private config (gitignored so your personal database_id is never committed)
cp wrangler.jsonc wrangler.local.jsonc
```

```sh
# 3) Create D1 (paste database_id into wrangler.local.jsonc), apply migrations, and set ADMIN_TOKENS (>= 16 chars)
pnpm exec wrangler d1 create agy-fairshare
pnpm exec wrangler d1 migrations apply DB --remote -c wrangler.local.jsonc
pnpm exec wrangler secret put ADMIN_TOKENS -c wrangler.local.jsonc
```

```sh
# 4) Build the Web UI and deploy
pnpm run build
pnpm exec wrangler deploy -c wrangler.local.jsonc
```

</details>

Open your deployed URL and sign in with `ADMIN_TOKENS`: create a family group with the Family Manager's email (Google Family Groups support up to 6 seats: 1 manager + up to 5 members; the manager can hold `0%` if unused) → add members and choose equal or custom shares → copy each member's **personal dashboard link** from **People** and share it with them.

> Custom domains, TLS 1.3 troubleshooting, D1 backups, and routine upgrades: [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md) (ZH)

---

### 2. Member Setup (3 Steps per Machine)

**Install the collector** (set `AGY_FAIRSHARE_VERSION=vX.Y.Z` or PowerShell `-Version vX.Y.Z` to pin a version; defaults to latest release):

- **macOS / Linux / Remote SSH** (if `agy-fairshare` is not found right after install, run `export PATH="$HOME/.local/bin:$PATH"` or open a new shell):
  ```sh
  curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh
  ```
- **Windows (PowerShell)**:
  ```powershell
  irm https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.ps1 | iex
  ```

**Enroll the device** (open your personal dashboard link and generate an enroll command in **My Devices**; it auto-matches family emails and walks through CLI / T3 single-account trust):

```sh
agy-fairshare enroll --hub "https://your-family.workers.dev" --code "YOUR_ENROLL_CODE"
```

**Install the optional plugin, start the background service, and verify**:

```sh
agy-fairshare install-plugin    # Same-window account switching & inline warnings (recommended)
agy-fairshare service install   # Auto-start on login and start background daemon
agy-fairshare doctor            # Check local config, 4-client attribution, plugin, service & Hub
```

---

### Common CLI Commands

| Command | Purpose |
| :--- | :--- |
| `agy-fairshare enroll --hub <URL> --code <CODE>` | Enroll device, match family emails, and configure trust |
| `agy-fairshare status` | View locally cached 5H / 7D headroom and personal progress |
| `agy-fairshare doctor [--redact]` | Run diagnostics (add `--redact` before sharing output) |
| `agy-fairshare service <install\|status\|restart\|logs>` | Manage the background daemon and inspect logs |

<details>
<summary>Expand full CLI reference and 4-client attribution details</summary>

<br />

#### Full CLI Reference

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

#### Components & 4-Client Attribution Sources

| Component | Where It Runs | Responsibility |
| :--- | :--- | :--- |
| **Local Collector (Static Go Binary)** | Each member's machine (macOS / Windows / Linux / SSH) | Unified local directory under `~/.agy-fairshare/` (config, tokens, state, spool, and logs); offline spooling, `backfill`, and `proxy` management |
| **Cloudflare Workers + D1 Hub & Web UI** | Self-hosted Cloudflare Worker + D1 (1 per Hub) | Segmented storage, dual-window fairness, auto-calibration, group notifications, daily retention cleanup; passwordless member access via global personal link |
| **Optional Native Plugin ([`plugin/`](./plugin/README.md))** | `~/.gemini/config/plugins/agy-fairshare` | `<50ms` read-only `PreInvocation` hook; writes SHA-256 `0600` bookmarks to `turn-accounts.jsonl` for same-window account switching and inline warnings |

All 4 clients are attributed via structured local state or explicit single-account trust (details in [`docs/ACCOUNT_ATTRIBUTION.md`](./docs/ACCOUNT_ATTRIBUTION.md)):
- **Antigravity App**: `app_storage.json` (with torn-write retry & enterprise account skip) + `~/.gemini/antigravity/brain`
- **Antigravity IDE**: pure-Go read-only `state.vscdb` (`google.google-antigravity` + `-wal` overlay), sharing `~/.gemini/antigravity/brain`
- **Antigravity CLI (`agy`)**: `agy usage --json` + `~/.gemini/antigravity-cli/brain` (isolated file token via `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` or single-account trust via `enroll` / `trust`)
- **T3 Code**: `~/.t3/userdata/settings.json` + `~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/` + `~/.t3/caches/*.json` (automatically skips proxy and BYOM instances)

</details>

---

## Documentation

| Category | Links |
| :--- | :--- |
| **Deployment & Releases** | [Deployment Guide (ZH)](./docs/DEPLOYMENT.md) · [Release Notes (`CHANGELOG.md`)](./CHANGELOG.md) |
| **Design & Attribution** | [Architecture & Fairness (`DESIGN.md`, ZH)](./docs/DESIGN.md) · [Weekly Cap Calibration (`CALIBRATION.md`, ZH)](./docs/CALIBRATION.md) · [4-Client Attribution (ZH)](./docs/ACCOUNT_ATTRIBUTION.md) · [Native Plugin (`plugin/`)](./plugin/README.md) |
| **Privacy & Compliance** | [Privacy (`PRIVACY.md`)](./docs/PRIVACY.md) · [Security (`SECURITY.md`)](./SECURITY.md) · [Disclaimer (`DISCLAIMER.md`)](./DISCLAIMER.md) |
| **Contributing** | [Contributing Guide (`CONTRIBUTING.md`)](./CONTRIBUTING.md) · Pre-commit gate: `pnpm check && pnpm check:go` |

---

<div align="center">

<sub>`agy-fairshare` is an independent open-source tool for 2–6 member Google family-group collaboration and is not affiliated with Google LLC, Google Antigravity, or T3 Code. Paid AI Credits tracking and commercial resale are out of scope. See <a href="./DISCLAIMER.md">DISCLAIMER.md</a>.</sub>

</div>
