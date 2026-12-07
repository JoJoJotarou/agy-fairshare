# ADR-0006: 轻量权限、全 4 端无凭证门控、T3 Code 自动发现与中途接入

- **状态**: Accepted
- **日期**: 2026-12-06（2026-12-07 修订）

## 背景（Context）
1. 同机多号场景下，必须分辨当前流量属于家庭组 Gmail 还是公司/个人号，且**未验明身份的事件绝不能静默丢失**。
2. T3 Code 支持同时绑定多个 Antigravity 账号，每账号各自隔离在一个目录中；人工从一堆哈希目录里挑选家庭组实例极为繁琐，需依据 `pingdotgg/t3code` 的真实配置文件结构全自动发现并过滤。
3. 需明确 macOS（含 APFS 大小写不敏感实况）、Windows 与 Linux 的默认路径、Web 会话安全边界与防坑细节。

## 决策（Decision）
### 1. 零手动 T3 Code 多账号自动发现与筛选（4 步流水线）

假设成员 Alice 在 T3 Code 里同时配了 3 个提供方：
- `antigravity`（登录了公司号 `alice.work@company.com`）
- `antigravity_family`（登录了家庭组号 `alice@gmail.com`）
- `custom_proxy`（第三方代理网关，使用 `driver: "acpRegistry"` + `GEMINI_API_KEY`）

Go 后台服务全自动通过 **4 步** 完成筛选，用户全程无需挑选：
- **第 1 步（读配置 map 筛驱动）**：读取 `<t3_userdata>/settings.json` 中的 `providerInstances` **键值映射表（JSON Object，键为 `instanceId`）**，保留 `driver == "antigravity" && enabled !== false`（注意：启用实例常省略 `enabled` 键，不能写死 `enabled === true`）的条目，同时检查内置默认实例 `antigravity` 目录是否存在（当 `settings.json` 未显式覆盖默认实例时也纳入候选），**自动排除** `acpRegistry` 及 `environment` 中含代理或外部 API/GCP 变量（对齐 T3 清理清单：`GEMINI_API_KEY`、`GOOGLE_API_KEY`、`GOOGLE_APPLICATION_CREDENTIALS`、`GOOGLE_CLOUD_PROJECT`、`GOOGLE_CLOUD_LOCATION`、`GOOGLE_CLOUD_QUOTA_PROJECT`、`GOOGLE_GENAI_USE_VERTEXAI`、`GCLOUD_PROJECT`、`CLOUDSDK_CORE_PROJECT`、`AGY_ACP_CCPA_PROJECT`、`GOOGLE_GEMINI_BASE_URL`、`AGY_ACP_ENABLE_OAUTH`）的实例 → 自动缩窄为候选 `["antigravity", "antigravity_family"]`。
- **第 2 步（算隔离目录与绑定校准源）**：按 T3 公开约定为每个候选计算 `sha256(instanceId)`，确定性定位到 `<t3_userdata>/providers/antigravity/<sha256(instanceId)>/antigravity-acp/brain`；校准源优先只读 `~/.t3/caches/<instanceId>.json` 中的 `usageLimits`（缓存新鲜时零子进程开销，注：T3 缓存的 `auth.label` 不含邮箱，因此第 3 步仍不可替代）；若缓存缺失/过期且 `<instance_dir>/usage-home/` 存在，则自动降级绑定为零复制 `calibration_probe`（`HOME=<usage-home>`）。
- **第 3 步（逐实例匹配是否家庭账号）**：对每个候选实例目录，支持两种匹配模式：
  1. **`auto_id_token_email`（默认零手选）**：仅在内存中读取该实例目录下 `<instance_dir>/antigravity-acp/antigravity-oauth-token`（或旧版 `acp_token.json`）中的 `id_token_email` 字段，立即用群密钥计算 `HMAC-SHA256(group_hmac_key, lower(email))` 并释放句柄：
     - `alice.work@company.com` → HMAC 不在 `family_email_hmacs` 中 → **自动跳过**；
     - `alice@gmail.com` → HMAC 命中 `family_email_hmacs` → **自动启用并纳管**；
     - **红线承诺**：绝不读取、缓存、打印或上传 `access_token`、`refresh_token`、`client_secret` 或原始 JWT，也绝不触碰系统 Keychain 或 `~/.t3/userdata/secrets/`。
  2. **`instance_id_allowlist`（企业零触碰认证文件模式）**：完全不打开任何认证文件，仅按 `device-config.json` 中人类可读的 `include_instance_ids` / `exclude_instance_ids`（如 `["antigravity_family"]`）过滤。
- **第 4 步（监听热更新）**：持续监听 `settings.json` 与实例认证文件改动时间；在 T3 Code 里新增、停用或切换账号时，采集器自动增删监听根目录。

### 2. 全 4 端局部状态适配与跨 OS 路径表
- **首见绑定与可观测未归属**：会话（`conversation_id`）首次出现时即绑定当时验明的账号身份并持久化游标，防止切号导致积压事件串判；任何无法验明归属的记录转为本地计数并在 `heartbeat` 中上报 `unverified_events_24h`（于看板显示 `unverified_account_events`），绝不静默黑洞丢弃。
- **`antigravity-cli`（与 T3 统一验真机制）**：因实测 `agy usage --json` 不返回邮箱，默认采用与 T3 相同的 **`auto_id_token_email`** 模式——仅在内存中读取 `~/.gemini/antigravity-cli/antigravity-oauth-token` 中的 `id_token_email` 做群密钥 HMAC 核对并立即释放句柄（严禁读取任何 Token）；高合规环境可切换 **`statusline_only`**（完全不触碰认证文件，仅消费链式 `statusLine` 传入的 `email`，无头 `agy -p` 计入 `unverified_events_24h`）。
- **`antigravity-app` vs `antigravity-ide`**：macOS 下默认 APFS 大小写不敏感，因此 `Antigravity` 与 `antigravity` 同指一个应用支持目录；端侧独立支持配置可读的非凭证文件（App 0644 `app_storage.json`）与 IDE `state.vscdb`（JSON/Protobuf `antigravityUnifiedStateSync.userStatus` 只提取邮箱子串）。

| 客户端 (`client_app`) | macOS 默认路径 | Windows 默认路径 | Linux 默认路径 |
| :--- | :--- | :--- | :--- |
| `antigravity-app` (状态/日志) | `~/Library/Application Support/antigravity/app_storage.json` · `~/.gemini/antigravity/brain` | `%APPDATA%\antigravity\app_storage.json` · `%USERPROFILE%\.gemini\antigravity\brain` | `~/.config/antigravity/app_storage.json` · `~/.gemini/antigravity/brain` |
| `antigravity-ide` (状态/日志) | `~/Library/Application Support/Antigravity IDE/User/globalStorage/state.vscdb` · `~/.gemini/antigravity-ide/brain` | `%APPDATA%\Antigravity IDE\User\globalStorage\state.vscdb` · `%USERPROFILE%\.gemini\antigravity-ide\brain` | `~/.config/Antigravity IDE/User/globalStorage/state.vscdb` · `~/.gemini/antigravity-ide/brain` |
| `antigravity-cli` | `~/.gemini/antigravity-cli/brain` | `%USERPROFILE%\.gemini\antigravity-cli\brain` | `~/.gemini/antigravity-cli/brain` |
| `t3-code` (自动扫描) | `~/.t3/userdata` (`settings.json`) | `%USERPROFILE%\.t3\userdata` | `~/.t3/userdata` |
| 快照缓存 (`state_cache_path`) | `/Users/<user>/.agy-fairshare/state.json` | `%LOCALAPPDATA%\agy-fairshare\state.json` | `/home/<user>/.agy-fairshare/state.json` |

### 3. 成员识别哈希、Web 登录安全边界与中途接入
- **加盐 HMAC 替代裸哈希**：邮箱哈希统一采用群组密钥 `HMAC-SHA256(group_hmac_key, lowercase_email)`（`group_hmac_key` 存放于 Worker Secret，仅在已鉴权的 `/v1/devices/enroll` 与 `/v1/config/client` 下发给成员设备），杜绝字典撞库还原成员邮箱。
- **邀请码用途隔离与 Web CSRF 防护**：
  - `invites` 表以 `purpose IN ('device_enroll', 'web_login')` 严格隔离设备接入邀请码与 Web 看板一次性登录链接（兑换后颁发长期 HttpOnly `web_sessions` Cookie），互不可混用；
  - 所有接受 `WebSessionCookieAuth` 的非 GET/HEAD 写接口强制校验 `Origin` / `Sec-Fetch-Site: same-origin`，阻断跨站伪造请求；
  - 启用可选 Google OAuth `Testing` 模式时，**仅申请 `openid email`（禁止离线 refresh scope 以避开测试应用 7 天强制过期限制）**，前端提示允许「未验证应用」弹窗，回调强制校验 PKCE、`state`、`aud` 与 `email_verified: true`（Family Link 监管青少年账号可用 `web_login` 链接登录）。
- **接入时间字段解耦与基线复位**：区分为 `group_adopted_at`（全组启用时间，`backfill_mode: "none"`）、`member_joined_at`（成员加入时间）、`device_enrolled_at`（设备注册时间）。5h 基线在每次 5h 重置清零，7d 基线在每周重置清零。

## 后果（Consequences）
- **正面**：T3 Code 与 CLI 验真机制统一且零手选目录；设备码与 Web 登录链接严格隔离，跨平台路径与安全边界清晰无歧义。
- **约束**：部分非文档化本地结构（`app_storage.json`、`state.vscdb`、`settings.json`）可能随官方客户端升级变动，支持热修改配置键名与只读提取器。
