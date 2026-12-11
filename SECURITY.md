# 安全策略 / Security Policy

## 支持的边界与安全承诺

`agy-fairshare` 遵循 **最小权限（Least Privilege）** 与 **默认失效放行（Fail-Open）** 原则：

1. **绝不泄露或收集 Google 登录秘钥**：采集端绝不读取系统 Keychain、浏览器 Cookie 或 `~/.t3/userdata/secrets/`，也绝不读取、缓存、日志输出或上传 `access_token`、`refresh_token` 或 `client_secret`。账号过滤仅在本机内存中比对登录邮箱与本地 `family_emails` 白名单（邮箱明文绝不上传，T3 也支持直接用 `t3_instances` 实例白名单完全不打开认证文件）。
2. **严格的数据白名单与服务端身份防伪造**：单条上传事件受 [`packages/shared/src/schemas.ts`](./packages/shared/src/schemas.ts) 中 `UsageEventInputSchema`（`strictObject`）约束，不含 `user_id`、`device_id`、`pool_id`、源码、Prompt 或路径；Server 一律从 `DeviceBearerAuth` 反推身份并验证成员未退组（`status != 'removed'`），再从 `model` 权威归池与计价。
3. **Hook 零阻塞与原子快照**：可选 Antigravity `PreInvocation` Hook 只读本地绝对路径快照（默认 `~/.agy-fairshare/state/quota-*.json`，支持 `AGY_FAIRSHARE_STATE`）并在本地 `~/.agy-fairshare/state/turn-accounts.jsonl`（`0600`，仅存 SHA-256 摘要，无明文邮箱/路径）记录逐轮书签，本地读取预算 `<50ms`、`hooks.json` 配置 `5s` 超时且 Fail-Open。
4. **原子注册、CSRF 防护与可轮换凭证**：设备使用可单台吊销的 `Bearer Token`，单次设备注册码（`enroll:<sha256>`）在单一 D1 事务内完成校验、删除与建设备（并发仅成功一次，设备 ID 冲突不烧码）；运维者支持 `ADMIN_TOKENS` 多令牌轮换；每位自然人（`persons`）持有**唯一的全局个人看板链接**（`persons.web_token_hash`，可在「人员管理」中随时重置轮换），打开后换取 `HttpOnly; SameSite=Lax; Secure` 会话 Cookie 并切换查看其加入的全部活跃家庭组；所有 Cookie 写接口强制 `Origin` / `Sec-Fetch-Site: same-origin` CSRF 校验，飞书 Webhook 支持可选签名校验。

## 报告安全漏洞（Reporting a Vulnerability）

如发现安全漏洞或隐私泄露风险，**请勿直接公开提交 GitHub Issue**，请通过仓库主页 **Security -> Advisories -> Report a vulnerability** 提交私密报告。本项目由开源维护者个人业余维护，看到报告后会尽快核实并跟进修复，在修复发布前请协助保密。

## 不在安全范围内的项目
- 官方 Antigravity 客户端自身的配额计算规则或官方服务可用性；
- 用户自行开启付费 AI Credits，或主动泄露自部署的 Cloudflare / 群机器人 Webhook URL 所致问题。
