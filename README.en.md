<div align="center">

# agy-fairshare

**Transparent usage accounting and fair-share alerts for 2–6 member Google Antigravity family groups**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Schema Spec](https://img.shields.io/badge/Contracts-JSON%20Schema%20%2B%20OpenAPI-success.svg)](./schema/README.md)
[![Free Hosting](https://img.shields.io/badge/Backend-Cloudflare%20Workers%20%2B%20D1-F38020.svg)](./docs/adr/0001-serverless-cloudflare-d1.md)

[Design](./docs/DESIGN.md) · [User Guide](./docs/USER_GUIDE_CONCEPT.md) · [Privacy](./docs/PRIVACY.md) · [Schemas](./schema/README.md) · [简体中文](./README.md)

</div>

---

## What Problem Does It Solve?

When 2–6 people share a Google One (AI Pro / AI Ultra) Antigravity subscription, everyone draws from the same shared pools (**Gemini** and **3P Claude**, each with a **5-hour** and **7-day** window). The official UI only shows total remaining `%`, not who used how much.

`agy-fairshare` runs a tiny zero-dependency Go binary on each member's computer that reads only numeric usage stats (timestamp, client, model, token counts) and sends them to a private Cloudflare Workers + D1 dashboard (free tier) so everyone sees the exact same numbers.

---

## How It Works (Plain Rules)

1. **Dual-Track USD Valuation**:
   - **Estimated Spend (`api_usd`)**: converts tokens using public API list prices so everyone has an intuitive dollar measure.
   - **Quota Spend (`quota_usd`)**: multiplies `api_usd` by each model's platform quota weight (e.g., `3.0x` for `gemini-4-carbon`, `1.0x` for others, editable by admin).
2. **Fixed Pool Capacity (`C`) + 3-Sample Auto-Median Calibration**:
   - Starts from official tier presets (Pro `1x`, Ultra `5x`, Ultra `20x`), then auto-locks to the median of 3 clean official-snapshot intervals — no noisy online EWMA drift.
   - Missing/unmonitored devices never inflate honest members' `%`; any gap appears separately as **unexplained `%`**.
3. **2-Parameter Dual-Window Fair Share**:
   - Compute 7-day remaining share first, then cap 5-hour allowance strictly by 7-day remaining (anyone who finishes their weekly share gets `$0` in new 5-hour cycles).
   - Unused pool opens for shared borrowing only during the last **1 hour** of 5h and last **24 hours** of 7d.
   - Outside tail borrow windows, strict reminders fire at **80%**, **95%**, **100%**, and repeat every **+3% personal share** (or every **10 minutes**) if overspending continues.
4. **4 Clients + Zero Privacy Leaks**:
   - Covers Antigravity App, Antigravity IDE, `agy` CLI, and T3 Code (auto-discovers instances and reuses `~/.t3/caches/*.json` 15-decimal float quota snapshots).
   - Local plaintext family email allowlist pauses uploads when switched to personal/work/BYOM accounts. No prompts, code, file paths, emails, or tokens ever leave the machine.
   - Supports offline resume after sleep/disconnect and explicit manual `agy-fairshare backfill --since <time>`.

---

## Documentation

- [Architecture & Rules (Chinese)](./docs/DESIGN.md)
- [Setup & Daily Guide](./docs/USER_GUIDE_CONCEPT.md)
- [Privacy & Security](./docs/PRIVACY.md) · [SECURITY.md](./SECURITY.md)
- [ADRs](./docs/adr/README.md) · [Contracts & Validator](./schema/README.md)
