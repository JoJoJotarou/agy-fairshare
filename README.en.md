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

When **2–6 family members** share a Google One Antigravity subscription across multiple machines and all four surfaces (**Antigravity App**, **Antigravity IDE**, **Antigravity CLI**, and **T3 Code ACP** including Subagents & Cron):

- One heavy session early in a 5-hour cycle can drain the shared pool for everyone else;
- Standard UI shows only raw `%` remaining with no visibility into per-member share, client mix, or API equivalent value (`$`);
- Work GCP accounts often coexist with the family Gmail, and manual T3 Code instance selection is tedious;
- Source code, prompts, and OAuth secrets must **never** leave a member's device.

`agy-fairshare` runs a **headless Go daemon + optional `agy` Plugin + single Cloudflare Workers + D1 Hub hosting the API and PC/Mobile Web Dashboard** (see [ADR-0001](./docs/adr/0001-serverless-cloudflare-d1.md)).

---

## Core Architecture & Features

- **Go Background Service + Local Snapshot (`~/.agy-fairshare/state.json`)**: Runs quietly (`<20MB` RAM), parses finalized `transcript.jsonl` logs (ignoring `transcript_full.jsonl` & `logs/chunks/`), atomically writes the resolved absolute `state_cache_path` (overridable via `AGY_FAIRSHARE_STATE`), and lets optional Plugin hooks render in `<50ms` (`1s` Fail-Open).
- **Activation-Triggered Fairness & 7d Exhaustion Re-Allocation (`min(5h, 7d)`)**:
  - **5h Cycle (`idle` → `provisional_active` → `calibrated_active`)**: Does not start counting down while nobody uses the pool; activates on the first group request. Re-normalizes weights exclusively over members with remaining 7d base quota (a 7d-exhausted member receives `$0` new 5h budget with `weekly_limit_reached` and locks zero 5h reserve), protects only offline members' remaining unused shares capped by their 7d remainder, and converges smoothly by active weights when multiple members are active (`share_weight == 0` pauses).
  - **7d Cycle**: Protects weighted bases for days 1–6 and opens a tail surplus pool in the final 24–36h. Borrowing ledgers and paid AI Credits are explicitly excluded ([ADR-0007](./docs/adr/0007-window-semantics-and-fairness-math.md)).
- **First-Party Official Price Feed & Zero-Copy T3 Calibration**:
  - Daily GitHub Actions job compiles `<30KB` `resolved-prices.json` strictly from official first-party provider buckets (`google`, `anthropic`, `openai`) in `models.dev/api.json`, supporting extended suffix stripping (`-n`, `-agent`, `-orchestrator`, etc.), `model_aliases`, `>200k` tiered input rates, optional `cache_creation_tokens`, and `*BYOM*` exemption.
  - Compliant `calibration_probe` instances (including T3 instances reusing `<instance_dir>/usage-home/` with zero token copying) verify active family email HMAC before running `agy usage --json` (`>= 1.5.22`); Hub settles EWMA capacity via 30-minute delayed differential estimation over high-precision float `remaining_fraction`.
- **Zero-Manual T3 Code Multi-Account Auto-Discovery**: Reads T3 `settings.json` (`driver == "antigravity"`), skips proxies/API-key instances, computes `<sha256(instanceId)>` directories, and automatically identifies family-owned vs. work Antigravity instances via in-memory `id_token_email` HMAC matching (or strict `instance_id_allowlist` without touching auth files). Unverified events surface via `unverified_events_24h` instead of silent drops.
- **Post-Expiry Context Re-Prefill Warning**: Warns once on `invocationNum == 1` when a same-model long session (`≥ 50k`, skipping `auto`) is already past empirical cache TTL, showing re-prefill USD impact before continuing.
- **Built-in Web Dashboard (`GET /`), `usage_hourly` & Notifiers**: Bounded D1 reads, minute-bucketed ETag caching, optional Google OAuth (`openid email` Testing mode), soft-deleted members preserving `usage_daily_rollups`, and WeCom / Server酱 / PushPlus / Feishu / Telegram alerts.

---

## Contracts & Validation

- Contracts & Indexed Queries: [`schema/README.md`](./schema/README.md) · [`scripts/validate-contracts.py`](./scripts/validate-contracts.py)
- Design, ADRs & Governance: [`docs/DESIGN.md`](./docs/DESIGN.md), [`docs/adr/README.md`](./docs/adr/README.md), [`docs/PRIVACY.md`](./docs/PRIVACY.md), [`SECURITY.md`](./SECURITY.md), [`CONTRIBUTING.md`](./CONTRIBUTING.md), [`DISCLAIMER.md`](./DISCLAIMER.md), [`LICENSE`](./LICENSE)
