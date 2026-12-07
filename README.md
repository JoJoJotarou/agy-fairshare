<div align="center">

# agy-fairshare

**面向 2~6 人 Google Antigravity 家庭组的零费用、零隐私泄露分布式公平配额协同系统**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Schema Spec](https://img.shields.io/badge/Contract--First-JSON%20Schema%20%2B%20OpenAPI-success.svg)](./schema/README.md)
[![Zero Server Cost](https://img.shields.io/badge/Backend-Cloudflare%20Workers%20%2B%20D1-F38020.svg)](./docs/adr/0001-serverless-cloudflare-d1.md)

[架构设计](./docs/DESIGN.md) · [体验指南](./docs/USER_GUIDE_CONCEPT.md) · [数据契约](./schema/README.md) · [隐私边界](./docs/PRIVACY.md) · [English README](./README.en.md)

</div>

---

## 为什么做 `agy-fairshare`？

多人共享同一份 **Google One (2~6 人)** Antigravity 订阅，跨越多台电脑、SSH 服务器，以及 **Antigravity App、Antigravity IDE、Antigravity CLI（`agy`）、T3 Code（ACP）** 四套客户端并发跑任务（含 Subagent 与 Cron），常见以下痛点：

- 单个成员在周期前半程跑满全池，后上线的家人整窗无可用额度；
- 各自只能看到“剩余 %”，不清楚彼此占用比例、各客户端分布与等效 API 价值；
- 同机常同时登录工作 GCP 号与家庭组号，且 T3 Code 隔离实例目录众多，手工挑选极为繁琐；
- 团队协作绝不允许上传源码、Prompt 或 Google 登录秘钥。

`agy-fairshare` 采用 **「核心 Go 后台服务 + 可选 agy Plugin + Cloudflare Workers + D1 Hub（含内置 PC/手机 Web 看板）」** 架构（设计依据见 [ADR-0001](./docs/adr/0001-serverless-cloudflare-d1.md)）。

---

## 核心架构与工作机制

<div align="center">
  <img src="./docs/assets/architecture-flow.svg" alt="agy-fairshare 分布式星型架构" width="840"/>
</div>

1. **核心 Go 后台服务 + 绝对路径状态快照**：轻量纯静态服务常驻设备（`<20MB` 内存），增量读取终态 `transcript.jsonl`、通过 `t3_auto_discovery` 自动扫描 T3 Code 实例，并将 Hub 下发的最新状态原子写入本地 **`~/.agy-fairshare/state.json`**（可选插件 Hook 直接本地只读，零网络延迟；支持 `AGY_FAIRSHARE_STATE` 环境变量覆盖）。
2. **可选 Antigravity Plugin（命名空间隔离）**：按原生插件规范放置于插件根目录 `hooks.json`，对话首步 `<50ms`（`1s` 超时 Fail-Open）0-Token 渲染团队状态卡片；不装插件时记账、Web 看板和群通知依然完整可用。
3. **内置 Web 看板与群通知**：Workers 托管 `GET /` 响应式看板与管理控制台，支持专用 `web_login` 链接 / 管理员口令或可选 Google OAuth（`openid email` Testing 模式），支持企业微信、Server酱/PushPlus、飞书与 Telegram 推送。

---

## 四大核心特性

| 维度 | 核心设计 | 详情文档 |
| :--- | :--- | :--- |
| **激活式双窗缓释 + 加权注水公平** | **5 小时周期由首条请求激活**（没人用时不计时）；本周 7d 已耗尽成员不再占新 5h 保底，仅在仍有周额度成员间重归一化权重；多活跃成员采用 **加权注水算法（Weighted Water-Filling）** 严格保证守恒 $\le 100\%$；7 天前 6 天互保、尾期开放，真实上限取 `min(5h, 7d)`。明确排除借用区与付费 AI Credits。 | [ADR-0007](./docs/adr/0007-window-semantics-and-fairness-math.md) · [5h 曲线](./docs/assets/fairness-5h-dynamic.svg) · [7d 动画](./docs/assets/fairness-7d-week-release.svg) |
| **可用模型正价流水线与 Hub 权威归池** | GitHub Actions 每日从 `models.dev` 仅抽取 `google`/`anthropic` 官方一等桶中 **Antigravity 实际可用模型** 正价（`<10KB`），由 Hub 单一事实源完成后缀剥离、`model_aliases`、`*BYOM*` 豁免、归池（`gemini` / `3p`）与冻结 `api_equiv_usd`；客户端零维护价格表，等效 `$` 仅作回本参考。 | [`model-prices.schema.json`](./schema/json/model-prices.schema.json) |
| **统一账户验真、T3 缓存优先与冷启动 EWMA** | 统一采用内存 `id_token_email` HMAC 验真（CLI/T3 均支持零触碰认证文件模式）；T3 优先只读新鲜 `~/.t3/caches/<instanceId>.json`（零子进程），过期再降级调用 `HOME=<usage-home> agy usage --json`（`>= 1.5.22`）；Hub 采用 **冷启动直跳 + 30 分钟延迟差分 EWMA**，快速适配 AI Pro / AI Ultra。 | [ADR-0003](./docs/adr/0003-transcript-hooks-calibration.md) · [`device-config.schema.json`](./schema/json/device-config.schema.json) |
| **全 4 端与 T3 多账号自动识别** | 覆盖 **App / IDE / CLI / T3 Code**。读取 T3 `settings.json` `providerInstances` map（`enabled !== false` 及内置默认实例）并排除代理/API Key，按 `sha256(id)` 定位目录并自动比对家庭邮箱 HMAC（或实例名白名单）；不可验明流量显式计入 `unverified_events_24h`。 | [PRIVACY.md](./docs/PRIVACY.md) · [ADR-0006](./docs/adr/0006-midstream-adoption-and-multi-account.md) |

---

## 隐私红线与契约规范

<div align="center">
  <img src="./docs/assets/privacy-boundary.svg" alt="隐私边界防火墙" width="840"/>
</div>

- 所有上传事件强制 `"additionalProperties": false` 且**不含 `user_id`/`device_id`/`pool_id`**（身份由 Hub 从 `DeviceBearerAuth` 反推，配额池由 Hub 从 `model` 推导），源码、对话原文、文件路径与 OAuth 秘钥绝不外泄。
- **数据体系**：`usage_events`（30 天明细，精确 5h 查询 + `AFTER INSERT` 原子防重触发器）+ `usage_hourly`（7d 快查）+ `usage_daily_rollups`（永久分析，软删成员不丢失）+ `member_pool_state`（降级迟滞），全 16 条热查询均经 `EXPLAIN QUERY PLAN` 零全表 `SCAN` 断言。

---

## 文档导航 / Documentation Map

- **概念预览与体验流**：[`docs/USER_GUIDE_CONCEPT.md`](./docs/USER_GUIDE_CONCEPT.md)
- **完整架构规范**：[`docs/DESIGN.md`](./docs/DESIGN.md)
- **数学模型与校验规范**：[`docs/adr/0007-window-semantics-and-fairness-math.md`](./docs/adr/0007-window-semantics-and-fairness-math.md) · [`docs/adr/README.md`](./docs/adr/README.md)
- **隐私边界 & 合规声明**：[`docs/PRIVACY.md`](./docs/PRIVACY.md) · [`docs/COMPLIANCE.md`](./docs/COMPLIANCE.md) · [`SECURITY.md`](./SECURITY.md)
- **数据契约与一键校验**：[`schema/README.md`](./schema/README.md) · [`scripts/validate-contracts.py`](./scripts/validate-contracts.py)
- **开源治理**：[`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) · [`DISCLAIMER.md`](./DISCLAIMER.md) · [`LICENSE`](./LICENSE)
