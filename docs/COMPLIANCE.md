# 合规与边界说明

`agy-fairshare` 面向 Google One 家庭组（2~6 人）亲友间的合法共享订阅协同与透明计量：

## 1. 全 4 端本地只读边界

- **日志来源**：只读解析 4 种本地客户端的 `.system_generated/logs/transcript.jsonl`（严格跳过 `transcript_full.jsonl` 与 `logs/chunks/`，仅统计 `source=MODEL, status=DONE, tokens>0`）。
- **状态识别与校准**：主要依托官方 CLI `agy usage --json` 与 T3 新鲜 `usageLimits` 缓存（仅在核验命中家庭账号后提交）与可选链式 `statusLine`；对桌面端 `app_storage.json`、IDE `state.vscdb`、CLI/T3 `id_token_email`（均可切至零触碰模式 `statusline_only` / `instance_id_allowlist`）及 T3 Code `settings.json` 等未公开文档化的本地辅助状态仅作只读识别（版本迭代时可通过配置热适配），绝不逆向私人后台 RPC、不代理 HTTPS 流量、不绕过限流。
- **可观测透明性**：未验明身份的消耗计数（`unverified_events_24h`）直接体现在状态与看板上，不做静默屏蔽或误记他人。

## 2. 通知渠道、权限与订阅范围

- 企业微信、飞书 Webhook（建议开签名）、Telegram Bot API 与 Server酱/PushPlus 全部使用官方开放 HTTP 接口。
- 设备接入使用单次高熵邀请码与可吊销/可轮换设备 Bearer Token；支持管理员软删成员与吊销设备。
- 明确排除商业转租、多租户拼车及付费 AI Credits 计量（建议管理员在 Google 账户中关闭 AI Credit 超额开关）。
