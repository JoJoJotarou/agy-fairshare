# ADR-0006: 4 端自动发现、纯本地家庭邮箱白名单与极简登录

- **状态**: Accepted（v2 极简重构）
- **日期**: 2026-12-07

## 背景
1. 同一台电脑上经常同时登着个人号、公司 GCP 号和家庭组账号，且用户常同时打开 App、IDE、CLI 和 T3 Code 四个端。
2. 旧版为了给邮箱做哈希比对，需要在云端维护 `group_hmac_key`、`email_hmac` 和 `unverified_events_24h` 计数；看板登录又引入了 Google OAuth（需要去 GCP Console 建项目、配 Testing Test Users）和双用途 `invites` 表——对 2~6 人家庭组属于过度设计。

## 决策
1. **默认 4 端全开，各自独立去重、合并到同一成员**：
   - `antigravity-app`（`~/.gemini/antigravity/brain`）
   - `antigravity-ide`（`~/.gemini/antigravity-ide/brain`）
   - `antigravity-cli`（`~/.gemini/antigravity-cli/brain`）
   - `t3-code`：自动读 `<t3_userdata>/settings.json` 中的 `providerInstances` map（取 `driver == "antigravity" && enabled !== false` 及内置默认 `antigravity` 实例），自动排除代理与自带 API Key 实例，通过 `sha256(instanceId)` 定位脑目录并自动发现 `~/.t3/caches/<instanceId>.json`。
   - 目录不存在则静默跳过；4 端日志目录与 `root_fingerprint` 各自独立，同时打开 4 个端不会重复记账。
2. **纯本地明文家庭邮箱白名单（零云端密钥分发）**：
   - 成员本机 `device-config.json` 保存 `account_filter.family_emails`（纯本地配置，绝不上传 Hub）；
   - **归属锁定与切号处理**：每个 `conversation_id` 在首次出现时检测当前端登录邮箱并锁定归属——中途切换账号后，新开的对话立即按新账号重新判断（非家庭号立刻停止上报），切号前已在进行的旧对话保持首次归属，若用户在切号后继续在旧对话里发消息则按新检测到的非家庭号暂停；**同时官方水位快照（`/v1/anchor`）也严格执行同一核验门禁，归属未知或非家庭号时一律不提交**：
     - App 读 `app_storage.json`（并跳过 `lastLoginIsGcpTos == true`）；
     - IDE 读 `state.vscdb` 邮箱同步键；
     - CLI 内存读 `antigravity-oauth-token` 或 `jetski-standalone-oauth-token`（支持 `go-keyring-base64:`）中的 `id_token_email`；
     - T3 Code 内存读 `<instance_dir>/antigravity-acp/antigravity-oauth-token` 中的 `id_token_email`，或改用 `include_instance_ids` 实例名白名单完全不触碰认证文件。
3. **极简登录与原子权限校验（砍掉 Google OAuth 与 `invites` 表）**：
   - **成员唯一来源**：运行期成员名单、状态和权重全部以 `members` 表（`/v1/admin/members`）为唯一事实源，变更时强制至少保留 1 名 `active` 且 `share_weight > 0` 的成员。
   - **设备原子接入**：管理员为成员生成单次 `enroll_code`（独立键 `enroll:<sha256>` 存于 `config_kv`，短 TTL）；`POST /v1/enroll` 在**同一 `db.batch()` 事务**内检查有效期与 `members.status != 'removed'`、删除注册码（`meta.changes == 1`）并插入 `devices` 行，并发请求最多成功一次，`device_id` 冲突则整批回滚且保留可用码。
   - **网页看板登录**：管理员为每位成员生成专属免密链接（`web_token_hash` 存于 `members` 表，可重置），打开即换取 `HttpOnly; SameSite=Lax; Secure` 会话 Cookie（存 `web_sessions` 表）；认证查询（`Q5`/`Q6`）一律联查 `members` 确保已退组成员（`status == 'removed'`）立刻失效，管理接口再校验 `role == 'admin'`，所有 Cookie 写接口强制校验 `Origin` / `Sec-Fetch-Site: same-origin` 防 CSRF。
