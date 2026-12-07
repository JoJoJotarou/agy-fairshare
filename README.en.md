<div align="center">

# agy-fairshare

**Zero-Cost, Privacy-First Distributed Quota Fair-Share Hub for 2–6 Member Google Antigravity Family Groups**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Schema Spec](https://img.shields.io/badge/Contract--First-JSON%20Schema%20%2B%20OpenAPI-success.svg)](./schema/README.md)
[![Zero Server Cost](https://img.shields.io/badge/Backend-Cloudflare%20Workers%20%2B%20D1-F38020.svg)](./docs/adr/0001-serverless-cloudflare-d1.md)

[Architecture Spec (ZH)](./docs/DESIGN.md) · [User Guide (ZH)](./docs/USER_GUIDE_CONCEPT.md) · [Contracts](./schema/README.md) · [Privacy](./docs/PRIVACY.md) · [中文版 README](./README.md)

</div>

---

## Why `agy-fairshare`?

When **2–6 family members** share a Google One (AI Pro / AI Ultra) Antigravity subscription across multiple machines and all four surfaces (**Antigravity App**, **Antigravity IDE**, **Antigravity CLI**, and **T3 Code ACP** including Subagents & Cron):

- One heavy session early in a 5-hour cycle can drain the shared pool for everyone else;
- Standard UI shows only raw `%` remaining with no visibility into per-member share, client mix, or API equivalent value (`$`);
- Work GCP accounts often coexist with the family Gmail, and manual T3 Code instance selection is tedious;
- Source code, prompts, and OAuth secrets must **never** leave a member's device.

`agy-fairshare` runs a **headless Go daemon + optional `agy` Plugin + single Cloudflare Workers + D1 Hub hosting the API and PC/Mobile Web Dashboard** (see [ADR-0001](./docs/adr/0001-serverless-cloudflare-d1.md)).

---

## Core Architecture & Features

- **Go Background Service + Local Snapshot (`~/.agy-fairshare/state.json`)**: Runs quietly (`<20MB` RAM), parses finalized `transcript.jsonl` logs (ignoring `transcript_full.jsonl` & `logs/chunks/`), atomically writes the resolved absolute `state_cache_path` (overridable via `AGY_FAIRSHARE_STATE`), and lets optional native Plugin hooks (`<plugin_dir>/hooks.json`) render in `<50ms` (`1s` Fail-Open). v1 intentionally excludes stateful `cache_ttl_guard` to keep clients minimal and reliable.
- **Activation-Triggered Fairness, Weighted Water-Filling & 7d Exhaustion Re-Allocation (`min(5h, 7d)`)**:
  - **5h & 7d Cycles (`idle` → `provisional_active` → `calibrated_active`)**: Do not count down while nobody uses the pool; activate on the first group request. Re-normalizes weights over members with remaining effective 7d quota (a 7d-exhausted member receives `$0` new 5h budget with `weekly_limit_reached` and locks zero 5h reserve), protects only offline members' remaining unused shares, and uses **Weighted Water-Filling** across active members so total allocated + reserved share strictly never exceeds `100%` (`share_weight == 0` pauses).
  - **7d Cycle**: Protects weighted bases for days 1–6 and opens a shared tail surplus pool in the final 24–36h. Borrowing ledgers and paid AI Credits are explicitly excluded ([ADR-0007](./docs/adr/0007-window-semantics-and-fairness-math.md)).
- **Usable-Models-Only Official Price Feed & Hub-Derived Pool Mapping**:
  - Daily GitHub Actions job compiles `<10KB` `resolved-prices.json` strictly from `models.dev/api.json` first-party buckets (`google`, `anthropic`) for **Antigravity-usable models only** (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, `claude-opus-5-5`, `claude-sonnet-5-5`, plus `antigravity-default` & `gemini-pro-orchestrator*` aliases, `cache_write`, and full long-context tiers when applicable).
  - Hub authoritatively derives `pool_id` and `api_equiv_usd` from `model` on ingest (clients ship only `model` + token counts).
- **Unified Account Verification, Cache-First T3 Calibration & Cold-Start EWMA**:
  - Because `agy usage --json` (`>= 1.5.22`) emits no email field, both CLI and T3 unify around in-memory `id_token_email` HMAC verification (or zero-touch `statusline_only` / `instance_id_allowlist`).
  - Family-matched T3 instances read fresh `~/.t3/caches/<instanceId>.json` `usageLimits` first (zero subprocess) and fall back to `HOME=<usage-home> agy usage --json` (zero token copying). Hub bootstraps directly on cold start (fast convergence for AI Ultra 5x–20x) and settles steady-state EWMA over exact `usage_events` intervals.
- **Zero-Manual T3 Code Auto-Discovery**: Reads T3 `settings.json` `providerInstances` map (`driver == "antigravity" && enabled !== false`, plus built-in default `antigravity`), skips proxies/API-key instances, computes `<sha256(instanceId)>`, and surfaces unverified events via `unverified_events_24h` instead of silent drops.
- **D1 Free-Safe Hub & Built-in Web Dashboard (`GET /`)**: Exact 5h reads on `usage_events` + 7d `usage_hourly`/boundary hybrid, `AFTER INSERT` trigger preventing retry double-counting, chunked `db.batch()` (respecting D1's 100-param / 50-query limits), per-user time-bucketed ETags, CSRF-protected `WebSessionCookieAuth`, separated `device_enroll` vs `web_login` invites, optional Google OAuth (`openid email` Testing mode), and WeCom / ServerChan / PushPlus / Feishu / Telegram alerts.

---

## Contracts & Validation

- Contracts & Indexed Queries: [`schema/README.md`](./schema/README.md) · [`scripts/validate-contracts.py`](./scripts/validate-contracts.py)
- Design, ADRs & Governance: [`docs/DESIGN.md`](./docs/DESIGN.md), [`docs/adr/README.md`](./docs/adr/README.md), [`docs/PRIVACY.md`](./docs/PRIVACY.md), [`SECURITY.md`](./SECURITY.md), [`CONTRIBUTING.md`](./CONTRIBUTING.md), [`DISCLAIMER.md`](./DISCLAIMER.md), [`LICENSE`](./LICENSE)
