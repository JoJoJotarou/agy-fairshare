# 隐私边界与数据流说明

使用家庭组共享工具最担心的就是隐私泄露。`agy-fairshare` 的底线很明确：**你的代码、聊天记录、文件路径、Google 登录凭证和邮箱明文，永远不会离开你的电脑。**

<div align="center">
  <img src="./assets/privacy-boundary.svg" alt="隐私边界示意图" width="840"/>
</div>

---

## 1. 哪些数据会上传？哪些绝对不会？

| 会上传到你们自己的 Cloudflare（仅纯数字和标签） | 绝对不上传（只留在本机） |
| :--- | :--- |
| 去重哈希 `event_id` 与批次号 `batch_id`（无法反推对话内容） | 对话提示词（Prompt）与 AI 回复正文 |
| 客户端类型（`app` / `ide` / `cli` / `t3-code`）与系统类型 | 源代码、终端命令输出、截图或附件 |
| 模型名（如 `gemini-4-neon-high`） | 本地文件夹路径、项目名、`conversation_id` |
| 4 类 Token 数量（输入 / 缓存读取 / 缓存写入 / 输出） | Google OAuth Token、Cookie、系统钥匙串 |
| 发生时间（UTC 秒级时间戳） | 个人或家庭 Gmail 邮箱地址 |
| 官方剩余百分比与重置时间（4 个窗口快照） | 切到个人号、公司号或 BYOM 时产生的一切记录 |

服务端对所有上报接口启用了严格字段白名单（`"additionalProperties": false`），多传任何未定义字段都会直接拒绝。

---

## 2. 本机怎么判断「现在登的是不是家庭号」？

为了避免把同一台电脑上的个人号、公司号混算进家庭账本，本机程序只使用**结构化本地账号状态或用户显式授权的单账号信任列表**与本地配置的 `family_emails` 白名单比对，**绝不抓包、不触发系统钥匙串弹窗、不解析运行日志、也不将邮箱明文上传或写入运行日志**：

1. **Antigravity App**：只读本地 `app_storage.json` 里的结构化登录邮箱与企业号标记（检测到 GCP 企业号自动跳过；读取遭遇半写时静默退避重试）。
2. **Antigravity IDE**：通过纯 Go 只读方式解析本地 `state.vscdb`（含可选 `-wal` 提交帧）里的 `google.google-antigravity` 登录状态键，不读取任何 Token 键，也不借用 App 凭证。
3. **Antigravity CLI（`agy`）**：
   - 在无头 Linux / Remote SSH / Docker 或用户设置了 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 的环境中，只读结构化本地凭证文件（`antigravity-oauth-token` 或 `jetski-standalone-oauth-token`）中的邮箱与企业号字段（不读取、不传输任何 `access_token` / `refresh_token`）；
   - 在 macOS / Windows / Linux 桌面默认系统钥匙串模式下，CLI 不产生本地 token 文件，程序**既不弹窗读钥匙串，也不抓取 CLI 文本日志**；仅当用户在 `enroll` 交互提示或 `agy-fairshare trust --cli` 中明确确认该客户端只用家庭号（写入本地 `trusted_clients: ["antigravity-cli"]`）时才纳入记账。
4. **T3 Code**：
   - 自动读取 `~/.t3/userdata/settings.json` 里已启用的 `antigravity` 实例，自动跳过代理和自带 API Key（BYOM）的实例；
   - 支持两种零弹窗归属方式：① 为该 T3 实例配置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`，读取其专属目录下的 `antigravity-oauth-token` 邮箱字段并与 `family_emails` 核对；② 单账号专用时通过 `enroll` 交互确认或 `agy-fairshare trust --t3 <id>` 将实例 ID 加入本地 `t3_instances` 白名单（连认证文件都不需要打开）。
5. **插件逐轮书签表（`~/.agy-fairshare/state/turn-accounts.jsonl`）**：安装 `plugin/`（通过 `agy-fairshare install-plugin`）后，为区分同一聊天窗口内反复切号，插件会以 `0600` 权限在本地保存偏移量书签并自动压缩上限；**落盘内容仅包含文件路径与邮箱的不可逆 SHA-256 摘要及字节偏移量**，不含明文邮箱、原始路径或对话内容，且永远不上传。
6. **本地诊断按需脱敏**：`agy-fairshare doctor` 仅在本机终端输出且从不上传；默认展示完整邮箱便于核对本地账号绑定，如需截图求助或分享诊断报告，可加上 `--redact` 将输出中的邮箱一键脱敏（如 `a***@gmail.com`）。

---

## 3. 家庭成员之间能看到什么？

- 同组 2~6 位成员打开私有网页看板后，可以通过 `/v1/dashboard`、`/v1/breakdown` 和 `/v1/events/recent`（「最近调用 / Recent Calls」）查看**汇总及脱敏后的数字**：每人各用了多少估算美元、占共享池百分之几、5h/今天/7天/30天各客户端与模型汇总、最近每步调用的耗时点/模型/Token/金额、以及设备最近一次在线与日志同步时间。
- 彼此**看不到**对方在写什么项目、聊了什么内容、用了哪个文件夹。

---

## 4. 数据保留多久？退出家庭组怎么办？

- 原始分段记录（`usage_segments`）与按小时汇总账本（`usage_rollups`）在 D1 数据库中按群配置 `retention_days`（默认 **30 天**，允许 `7~90 天`）保留，由每日定时任务按 `WITHOUT ROWID` 主键前缀分批清理；手动 `backfill` 也只接受该保留期内的历史记录。
- 如果有成员退出家庭组，管理员将其状态改为 `removed`（软删除）：该成员的所有设备和网页会话**立刻在认证查询中被拒**，但他在当前 5 小时 / 7 天周期里已经花掉的额度仍会准确计入物理总消耗，避免剩余成员看到虚高的假额度；下个周期刷新后自动归零。
- 如果某台电脑丢失，管理员在后台一键吊销（`Revoke`）该设备 Token，设备收到 `401` 后立即停止轮询。
