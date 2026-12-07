# 安全策略 / Security Policy

## 支持的边界与安全承诺

`agy-fairshare` 遵循 **最小权限（Least Privilege）** 与 **默认失效放行（Fail-Open）** 原则：

1. **绝不泄露或收集 Google 登录秘钥**：采集端绝不读取系统 Keychain、浏览器 Cookie 或 `~/.t3/userdata/secrets/`，也绝不读取、缓存、日志输出或上传 `access_token`、`refresh_token` 或 `client_secret`（CLI 与 T3 Code 默认 `auto_id_token_email` 模式仅在内存中读取 `id_token_email` 做群密钥 HMAC 核对并立即丢弃句柄，高合规环境可切换 `statusline_only` / `instance_id_allowlist` 完全不读取认证文件）。
2. **严格的数据白名单与服务端身份防伪造**：上传事件受 [`usage-event.schema.json`](./schema/json/usage-event.schema.json) 的 `"additionalProperties": false` 约束，不含 `user_id`、`device_id`、`pool_id`、源码、Prompt 或路径；Hub 一律从 `DeviceBearerAuth` 反推身份并从 `model` 权威归池，声明不符即返 `403`。
3. **Hook 零阻塞与原子快照**：可选 Antigravity `PreInvocation` Hook 只读本地绝对路径快照（如 `~/.agy-fairshare/state.json`，支持 `AGY_FAIRSHARE_STATE`），预算 `<50ms`、默认 `1s` 超时 Fail-Open。
4. **作用域隔离、CSRF 防护与可轮换凭证**：设备使用可轮换/可单台吊销的 `Bearer Token`，管理员支持 `ADMIN_TOKENS` 多令牌轮换，`invites` 按 `purpose` 严格隔离 `device_enroll` 与 `web_login`（要求 `>=128-bit` 熵值且单次原子核销），所有 Cookie 写接口强制 `Origin`/`Sec-Fetch-Site: same-origin` CSRF 校验，飞书 Webhook 建议开启 `HMAC-SHA256` 签名校验。

## 报告安全漏洞（Reporting a Vulnerability）

如发现安全漏洞或隐私泄露风险，**请勿直接公开提交 GitHub Issue**，请通过仓库主页 **Security -> Advisories -> Report a vulnerability** 提交私密报告。本项目由开源维护者个人业余维护，看到报告后会尽快核实并跟进修复，在修复发布前请协助保密。

## 不在安全范围内的项目
- 官方 Antigravity 客户端自身的配额计算规则或官方服务可用性；
- 用户自行开启付费 AI Credits，或主动泄露自部署的 Cloudflare / 群机器人 Webhook URL 所致问题。
