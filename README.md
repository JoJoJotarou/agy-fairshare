<div align="center">

# agy-fairshare

**给 2~6 人 Google Antigravity 家庭组用的透明记账、公平分额与越界提醒工具**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Shared Contracts](https://img.shields.io/badge/Contracts-TypeScript%20Shared%20Package-success.svg)](./packages/shared/src/index.ts)
[![Free Hosting](https://img.shields.io/badge/Backend-Cloudflare%20Workers%20%2B%20D1-F38020.svg)](./docs/DEPLOYMENT.md)

[5 分钟快速开始](#5-分钟快速开始) · [管理员部署](./docs/DEPLOYMENT.md) · [4 端归属原理](./docs/ACCOUNT_ATTRIBUTION.md) · [架构与算法](./docs/DESIGN.md) · [隐私说明](./docs/PRIVACY.md) · [English](./README.en.md)

</div>

---

## 这个工具解决什么问题？

2~6 个人合用一份 Google One（AI Pro / AI Ultra）家庭组订阅时，大家共享同一个 Antigravity 额度池（分 **Gemini 池** 和 **3P 第三方模型池**，各自都有 **5 小时** 和 **7 天** 两个周期）。官方界面只显示「全家一共还剩多少 `%`」，不显示每个人各用了多少。

`agy-fairshare` 在每位成员电脑上运行一个零 CGO 静态单文件 Go 程序（不依赖 Node / Python 运行时），只读取结构化状态与模型/Token 计数，汇总到你们自己部署在免费 **Cloudflare Workers + D1** 上的网页看板（单次部署即可托管 `1..N` 个家庭组），算清楚每人用了多少、还剩多少，并在快超额时及时提醒。

---

## 5 分钟快速开始

### 运维者部署 Hub（只需部署 1 份，免费 Cloudflare Workers + D1）

> 环境要求：**Node.js ≥ 22.13.0**、**pnpm 10**、免费 Cloudflare 账号。

1. **安装依赖并准备配置**：克隆仓库后在根目录执行 `pnpm install --frozen-lockfile`，复制 `cp apps/server/wrangler.toml.example apps/server/wrangler.toml`（切勿提交含个人 `database_id` 的配置）。
2. **建库、迁移与设置口令**：进入 `apps/server/`，运行 `pnpm exec wrangler d1 create agy-fairshare` 并填入 `database_id`，执行 `pnpm exec wrangler d1 migrations apply agy-fairshare --remote` 应用初始基线结构，再用 `pnpm exec wrangler secret put ADMIN_TOKENS` 设置至少 16 位的管理员口令。
3. **上线并初始化**：回到仓库根目录执行 `pnpm run deploy`。打开网页使用 `ADMIN_TOKENS` 登录（Single Operator 模式，统一管理所有家庭组）→ 创建家庭组并填写**家庭组组长**邮箱（Google 家庭组最多 6 席：1 位组长 + 最多 5 位成员；组长可按需设 0% 份额占位）→ 添加成员与邮箱 → 在「**人员管理**」复制每位成员**唯一的全局个人看板链接**（`/#token=...`，换设备打开一条链接即可切换其全部活跃家庭组）与设备注册码发给家人。

> 完整部署步骤、自定义域名 / TLS 1.3 排查、D1 备份与日常升级：[管理员部署指南（DEPLOYMENT.md）](./docs/DEPLOYMENT.md)

### 家庭成员接入（每台电脑 3 步，`v0.1.0`）

1. **安装采集程序**（支持通过 `AGY_FAIRSHARE_VERSION=v0.1.0` 或 PowerShell `-Version v0.1.0` 指定发布版本，默认安装最新 Release）：
   - macOS / Linux / Remote SSH（若首次安装后提示找不到命令，请先执行 `export PATH="$HOME/.local/bin:$PATH"` 或重开终端）：
     ```sh
     curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh
     ```
   - Windows（PowerShell）：
     ```powershell
     irm https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.ps1 | iex
     ```
2. **注册本机（自动匹配家庭邮箱并引导 CLI / T3 实例信任）**：
   ```sh
   agy-fairshare enroll --hub "https://your-family.workers.dev" --code "ENROLL_CODE_FROM_ADMIN"
   ```
3. **安装可选插件、启动后台自启服务并体检**：
   ```sh
   agy-fairshare install-plugin    # 同窗口切号防串账 + 对话内本地超额提醒（推荐）
   agy-fairshare service install   # 注册开机/登录自启并立即运行
   agy-fairshare doctor            # 本地配置、4 端识别、插件、服务与 Hub 连通性体检（分享可加 --redact）
   ```

---

## 核心特性与规则

1. **只传数字，不传内容（隐私红线）**：本机只配置本地 `family_emails` 白名单（或按用户确认的单账号实例白名单），切到个人号、工作/企业号或自带 API Key（BYOM）时自动排除；代码正文、Prompt 原文、本地路径、OAuth 凭证及邮箱明文**绝不上传服务器**，也不写入运行日志（详见 [PRIVACY.md](./docs/PRIVACY.md)）。
2. **Single Operator Hub 与三层身份模型**：1 个 Hub 可托管多个独立 Google 家庭组；通过「`persons`（全局自然人 + 唯一登录链接）→ `person_emails`（全局邮箱库，1 邮箱同一时刻最多绑定 1 个活跃家庭组）→ `members`（组内席位）」严格贴合 Google 家庭组约束。
3. **双轨估值与三样本中位数校准**：区分直观折算金额 `api_usd` 与计入池消耗的 `quota_usd = api_usd × quota_multiplier`；满池基准 `C` 按套餐给出初值，攒够 3 段干净官方快照样本后取中位数锁定；官方已用与全组上报之间的差额单独展示为 **「未上报差额 `%`」**，绝不摊派给已装机成员。
4. **先守 7 天，再分 5 小时**：先按 7 天份额计算可用余量（超支者归零，守规成员份额受保护），再用 7 天剩余严格封顶 5 小时周期额度；5 小时窗口永不开放末期借用，7 天末期余量共享默认关闭、可由管理员在「组设置」按需开启。
5. **分级提醒与多渠道通知**：支持可配置预警阈值、触顶与超额追告，以及池低水位告警，支持 **企业微信 Webhook / 飞书 Webhook / Telegram Bot / 通用 Webhook**。
6. **UTC 分段存储与中英双语看板**：全库统一按 UTC 与整数 `nano-USD` 存算（`usage_segments` + `usage_rollups` 三段拼接查询），网页看板支持 **中文 / EN** 与浅色/深色模式、**配额总览**、**消费汇总（按官方 7 天周期翻页 + Day 1–Day 7 周期趋势与环比）**、**最近调用**、**模型费率**、**我的设备**、**个人资料**与**人员管理**。

---

## 整体组成与 4 端采集来源

| 组件 | 部署位置 | 核心职责 |
| :--- | :--- | :--- |
| **本机采集器（Go 单文件）** | 每位成员电脑（macOS / Windows / Linux / SSH） | **零文本日志抓取（Zero Log Scraping）**，本机 `~/.agy-fairshare/` 收敛为 5 项目录（`config.json` / `tokens.json` / `state/` / `spool/` / `logs/`）；断网休眠自动补传；支持 `backfill` 与 `proxy` |
| **云端 Hub + 网页看板** | Cloudflare Workers + D1（全站 1 份） | 分段存储 + 汇总双窗额度、校准基准、推送群通知、按保留期每日自动清理；成员通过全局个人链接免密查看 |
| **可选原生插件（[`plugin/`](./plugin/README.md)）** | `~/.gemini/config/plugins/agy-fairshare` | `<50ms` 本地只读，写入 SHA-256 `0600` 逐轮书签（`~/.agy-fairshare/state/turn-accounts.jsonl`）防同窗口切号串账，超额时对话内本地提示 |

4 个客户端均通过结构化本地状态或显式单账号信任归属（详见 [docs/ACCOUNT_ATTRIBUTION.md](./docs/ACCOUNT_ATTRIBUTION.md)）：

- **Antigravity App**：`app_storage.json`（含半写重试与企业号跳过）+ `~/.gemini/antigravity/brain`；
- **Antigravity IDE**：纯 Go 只读 `state.vscdb`（`google.google-antigravity` + `-wal` 叠加），与 App 共用 `~/.gemini/antigravity/brain`；
- **Antigravity CLI（`agy`）**：`agy usage --json` + `~/.gemini/antigravity-cli/brain`（支持 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 文件令牌或 `enroll` / `trust` 单账号信任）；
- **T3 Code**：`~/.t3/userdata/settings.json` + `~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/` + `~/.t3/caches/*.json`（自动跳过代理与 BYOM 实例）。

---

## 常用 CLI 命令速查

完整参数与用法请随时执行 `agy-fairshare --help` 或 `agy-fairshare <cmd> --help`：

| 命令 | 作用 |
| :--- | :--- |
| `agy-fairshare [--lang zh\|en] <cmd>` | 切换 CLI 输出语言（或设环境变量 `AGY_FAIRSHARE_LANG`） |
| `agy-fairshare enroll --hub <URL> --code <CODE>` | 注册设备、匹配家庭邮箱并引导单账号信任（支持 `--proxy`、`--trust-cli`、`--non-interactive`） |
| `agy-fairshare install-plugin` / `uninstall-plugin` | 跨平台安装或卸载原生 Antigravity `PreInvocation` 插件 |
| `agy-fairshare service <install\|uninstall\|start\|stop\|restart\|status\|logs>` | 管理开机/登录后台常驻服务与运行日志 |
| `agy-fairshare proxy [status\|set <url\|direct>\|clear]` | 查看、设置或清除采集器访问 Hub 的显式代理（支持 `--json`） |
| `agy-fairshare doctor [--redact] [--json]` | 本地配置、4 端识别、插件、服务与 Hub 连通性体检（加 `--redact` 脱敏输出） |
| `agy-fairshare trust [--t3 <id>] [--cli] [--untrust]` | 增删单账号信任的 T3 实例或 CLI |
| `agy-fairshare status [--group <id>] [--json]` | 查看本机缓存的 5h / 7d 窗口余量与个人进度 |
| `agy-fairshare backfill [--days N \| --since <RFC3339>] [--until <RFC3339>] [--source <id>] [--owned-only] [--dry-run]` | 补报历史用量；支持 `--list` 查看本地批次与 `--rollback <id>` 撤回 |
| `agy-fairshare uninstall [--purge] [--yes]` | 一键停止服务、移除插件并可选清理 `~/.agy-fairshare` 本地数据 |

---

## 文档与代码单一事实源

- **发布变更记录**：[`CHANGELOG.md`](./CHANGELOG.md)
- **管理员部署指南（Cloudflare Workers + D1）**：[`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md)
- **4 端账号识别与防串账原理**：[`docs/ACCOUNT_ATTRIBUTION.md`](./docs/ACCOUNT_ATTRIBUTION.md)
- **架构与公平算法概述**：[`docs/DESIGN.md`](./docs/DESIGN.md)
- **原生对话插件说明**：[`plugin/README.md`](./plugin/README.md)
- **隐私、安全与免责声明**：[`docs/PRIVACY.md`](./docs/PRIVACY.md) · [`SECURITY.md`](./SECURITY.md) · [`DISCLAIMER.md`](./DISCLAIMER.md)
- **代码事实源（Contracts / Constants / DDL / Fairness）**：[`packages/shared/src/schemas.ts`](./packages/shared/src/schemas.ts) · [`packages/shared/src/constants.ts`](./packages/shared/src/constants.ts) · [`apps/server/migrations/0001_initial.sql`](./apps/server/migrations/0001_initial.sql) · [`apps/server/src/fairness.ts`](./apps/server/src/fairness.ts)
- **贡献规范与提交门禁**：[`CONTRIBUTING.md`](./CONTRIBUTING.md) · `pnpm check && pnpm check:go`
