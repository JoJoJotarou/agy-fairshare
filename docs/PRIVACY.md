# 隐私边界与数据流说明

`agy-fairshare` 的核心红线是：**源码、对话文本与登录秘钥（Refresh/Access Token、Keychain、Cookie、`secrets/`）绝不持久化、不上传、不外泄**。

## 1. 全 4 端白名单边界与最小化读取

所有上传事件受 [`usage-event.schema.json`](../schema/json/usage-event.schema.json) 的 `"additionalProperties": false` 约束，**不含** `user_id`、`device_id`、`pool_id`、`conversation_id` 或本地目录；用户与设备身份统一由 Hub 从 `DeviceBearerAuth` 反推，配额池与等效正价由 Hub 从 `model` 权威推导。

为区分家庭组 Gmail 与同机公司/个人账号，端侧按客户端类型采用最小化局部核验：
1. **Antigravity CLI（`antigravity-cli`）**：支持两种模式（因 `agy usage --json` 不返回邮箱）：
   - **`auto_id_token_email`（默认统一模式）**：仅在内存中解析 `~/.gemini/antigravity-cli/antigravity-oauth-token` 的 `id_token_email` 字段计算群密钥 HMAC 后立即释放句柄，绝不读取/日志输出/传输任何 Token；
   - **`statusline_only`（零触碰认证文件模式）**：完全不打开认证文件，仅通过链式 `statusLine` 获取当前会话 `email`（兼容用户现有脚本）。
2. **Antigravity App（`antigravity-app`）**：只读 `0644` 的 `app_storage.json`（核对可配置用户名与 GCP ToS 标志）。
3. **Antigravity IDE（`antigravity-ide`）**：只读配置指定的 `User/globalStorage/state.vscdb`（仅提取邮箱同步字段，严禁读取 Token 键）。
4. **T3 Code（`t3-code`）**：监听 `<t3_userdata>/settings.json` 的 `providerInstances` map 自动发现启用（`enabled !== false`）的 `antigravity` 实例并排除代理/API Key 实例，提供两种可选邮箱识别模式：
   - **`auto_id_token_email`（默认零手选）**：仅在内存中解析 `<instance_dir>/antigravity-acp/antigravity-oauth-token`（或旧版 `acp_token.json`）的 `id_token_email` 字段并立即计算群密钥 HMAC 后关闭，绝不读取/日志输出/传输 `access_token`、`refresh_token` 或 `client_secret`；
   - **`instance_id_allowlist`（零触碰认证文件模式）**：严格合规环境下完全不打开任何认证文件，改用人类可读的实例名称白名单过滤。

> **本地状态快照**：后台服务写入绝对路径 `state_cache_path`（默认 `~/.agy-fairshare/state.json`，可通过 `AGY_FAIRSHARE_STATE` 覆盖），可选 Plugin Hook 仅本地只读该快照，不连外网。

## 2. 群内元数据可见性、加盐 HMAC 与双层留存

- **邮箱标识加盐保护**：`email_hmac` 使用家庭组共享秘钥计算 `HMAC-SHA256`（`group_hmac_key` 存放在 Worker Secret，不入明文配置表），防止字典逆推邮箱；`oauth_email` 仅在管理员可选开启 Google OAuth 登录 Web 看板时存储于 `members` 表供登录校验。
- **群内可见统计边界**：同组家庭成员在 Web 看板与汇总中可彼此查看聚合层面统计（UTC 时间戳、使用模型、客户端类型 `client_app`、Token 总量与等效 API 估值），但**看不到**任何代码内容、对话主题、文件路径或 `conversation_id`。
- **无法验明事件的可观测处理**：当某些会话暂无法核验账号归属时，端侧不上报具体内容，仅通过心跳递增 `unverified_events_24h` 暴露给群看板，提示检查配置。
- **双层留存与软删除**：原始 `usage_events` 在 D1 保留 30 天（驱动精确 5h 统计与 `AFTER INSERT` 触发器更新 `usage_hourly`）；`usage_daily_rollups` 永久留存。移除成员采用 `status = 'removed'` **软删除**，不破坏历史统计。
