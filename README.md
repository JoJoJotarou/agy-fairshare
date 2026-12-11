<div align="center">

# agy-fairshare

**给 2~6 人 Google Antigravity 家庭组用的透明记账、公平分额与越界提醒工具**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Shared Contracts](https://img.shields.io/badge/Contracts-TypeScript%20Shared%20Package-success.svg)](./packages/shared/src/index.ts)
[![Free Hosting](https://img.shields.io/badge/Backend-Cloudflare%20Workers%20%2B%20D1-F38020.svg)](./docs/adr/0001-serverless-cloudflare-d1.md)

[5 分钟快速开始](#-5-分钟快速开始) · [管理员部署](./docs/DEPLOYMENT.md) · [完整使用手册](./docs/USER_GUIDE_CONCEPT.md) · [它是怎么算的](./docs/DESIGN.md) · [隐私说明](./docs/PRIVACY.md) · [English](./README.en.md)

</div>

---

## 这个工具解决什么问题？

2~6 个人合用一份 Google One（AI Pro / AI Ultra）家庭组订阅时，大家共享同一个 Antigravity 额度池（分 **Gemini 池** 和 **Claude 3P 池**，各自都有 **5 小时** 和 **7 天** 两个周期）。

官方界面只显示「全家一共还剩多少 `%`」，不显示每个人各用了多少。于是很容易出现两种尴尬：

- 额度提前见底，谁也说不清是谁用超了；
- 有人一直用耗额更高的模型（比如 `Gemini 4 Carbon`），光看请求次数根本看不出差距。

`agy-fairshare` 做的事很简单：**在每人电脑上装一个零 CGO 静态单文件 Go 程序（不依赖 Node / Python 运行时），只读取模型名和 Token 数量，汇总到你们自己部署在免费 Cloudflare Workers + D1 上的网页看板，算清楚每人用了多少、还剩多少，快超额时提前提醒。**

---

## 5 分钟快速开始

### 管理员（只需部署 1 份，免费 Cloudflare Workers + D1）

1. **创建 D1 并建表**：克隆仓库后进入 `apps/server/`，复制 `wrangler.toml.example` 为 `wrangler.toml`（勿提交含个人 `database_id` 的配置），运行 `npx wrangler d1 create agy-fairshare` 并填入 `database_id`，执行 `npx wrangler d1 migrations apply agy-fairshare --remote`。
2. **设置口令并上线**：在同一目录运行 `npx wrangler secret put ADMIN_TOKENS` 设置至少 16 位的管理员口令，再回到仓库根目录执行 `pnpm install --frozen-lockfile && pnpm run deploy`。
3. **初始化家庭组**：打开部署好的网页输入 `ADMIN_TOKENS` 管理员口令登录（平台管理员统一用该口令管理所有家庭组）→ 创建家庭组并填写**家庭组组长**邮箱（Google 家庭组最多 6 席：**1 位必选组长 + 最多邀请 5 位成员**；组长可选择参与使用配额，或「仅作组长、不使用」以 0% 份额占位）→ 邀请最多 5 位家庭成员并绑定 Google 邮箱 → 把自动生成的**成员个人看板链接**和**设备注册码**发给家人。

> 完整图文/命令步骤（含从旧版 `usage_events` 干净重置升级、Webhook 通知、D1 备份）：[管理员部署指南（DEPLOYMENT.md）](./docs/DEPLOYMENT.md)

### 家庭成员（每台电脑 3 步接入）

1. **安装采集程序**：
   - macOS / Linux / Remote SSH：
     ```sh
     curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh
     ```
   - Windows（PowerShell）：
     ```powershell
     irm https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.ps1 | iex
     ```
2. **注册本机（自动匹配邮箱与引导 CLI / T3 实例）**：
   ```sh
   agy-fairshare enroll --hub "https://your-family.workers.dev" --code "ENROLL_CODE_FROM_ADMIN"
   ```
3. **启动后台自启服务，并按需装插件 + 一键体检**：
   ```sh
   agy-fairshare install-plugin    # 同窗口切号防串账 + 对话内本地超额提醒（推荐）
   agy-fairshare service install   # 注册开机/登录自启并立即运行
   agy-fairshare doctor            # 8 项健康体检（分享截图可加 --redact 脱敏邮箱）
   ```

> 详细 4 端配置（单账号零配置 vs 多账号 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`）、SSH 保活与卸载步骤：[完整使用手册](./docs/USER_GUIDE_CONCEPT.md)

---

## 核心规则与架构

<div align="center">
  <img src="./docs/assets/architecture-flow.svg" alt="agy-fairshare 工作流程" width="840"/>
</div>

1. **只传数字，不传内容**：后台程序只读取本地记录里的「时间、客户端、模型名、Token 数」，绝不上传聊天内容、代码、文件路径、Token 凭证或邮箱明文。
2. **双轨美元估值（`api_usd` + `quota_usd`）**：
   - **估算金额（`api_usd`）**：按公开 API 单价折算出的直观用量金额；
   - **计额金额（`quota_usd`）**：乘以平台扣额倍率（例如 `Gemini 4 Carbon` 按 `3×` 计入池消耗，其它模型按 `1×`，管理员随时可调）。
3. **估算满池基准 `C` + 3 样本自动中位数校准**：
   - Google 官方只提供剩余 `%`，不公布美元额度。满池基准 `C` 始终是用于公平分摊的估算尺子：初始按套餐档位（Pro `1×` / Ultra `5×` / Ultra `20×`）给经验初值，攒够 **3 段干净官方快照样本** 自动取中位数锁定 `C`，不随单次抖动乱飘；
   - 官方已用与全组账本之间的差值单独展示为 **「未上报差额 `%`」**，绝不平摊到已装机成员头上。
4. **先守 7 天，再分 5 小时**：
   - 平时每人守住自己的约定份额；**7 天份额用完的成员，新 5 小时不再分新额度**，剩余物理额度留给还有 7 天额度的家人；
   - **7 日末期余量共享默认关闭**（仅作用于 7 天周期，5 小时窗口不开放末期借用）；管理员可在 Web UI「组设置」按需开启 7 天重置前最后 `1~72` 小时共享，避免到期浪费。
5. **梯度提醒，不放任超额**：
   - `80% ≤ 进度 < 95%` 提前预警 → `95% ≤ 进度 < 100%` 临近红线 → `≥ 100%` 立刻告警 → 超额后每多用 **3% 个人份额**（或每 **10 分钟**）追告一次，支持企业微信 / 飞书 / Telegram / 通用 Webhook。

6. **为什么免费版 Cloudflare D1 绝对用不爆（分段存储 + 实测裕量）**：
   - D1 用 **`usage_segments`（按小时装袋的原始明细）+ `usage_rollups`（按小时累计账本，0 二级索引）** 替代单条流水表：实时上传 30 条记录只需 **8 次数据库写入**（旧版需 180+ 次，暴降 **>22 倍**）；
   - 全库统一按 **UTC** 存算（零群时区配置），查任意 7 天周期只拆首尾及跨 24h 槽位边界的少量零头小时、中间整小时直接读汇总账本，**100% 秒级精确**；
   - 本地真实 Miniflare D1 实测推算：6 人重度满载（每日 18k~36k 次调用）仅占用 Cloudflare 免费版每日写入上限的 **10.4%~17.6%**（详见 [DESIGN.md §5~6](./docs/DESIGN.md#5-存储与查询设计为什么-cloudflare-免费版绝对用不爆)）。
7. **中英双语看板 & 明细拆解**：Web UI 支持右上角切换 **中文 / EN**（CLI 支持 `--lang zh|en`）；支持 **总览**、**消费明细**（按官方 7 天重置周期翻页、Day 1–Day 7 趋势与上周期同进度环比 + **最近调用 Recent Calls** + 模型费率）及 **我的设备**。

---

## 整体组成与 4 端采集来源

| 部分                          | 装在哪                                                                     | 核心职责                                                                                                                                                    |
| :---------------------------- | :------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **本机采集程序（Go 单文件）** | 每位成员电脑（macOS / Windows / Linux / SSH）                              | **零文本日志抓取（Zero Log Scraping）**，本机 `~/.agy-fairshare/` 收敛为 5 项整洁目录（`config.json` / `tokens.json` / `state/` / `spool/` / `logs/`）；断网休眠自动补传；支持 `backfill` 补账与 `--rollback` 撤回 |
| **云端 Hub + 网页看板**       | Cloudflare Workers + D1（全组 1 份，**9 张表、0 触发器**）                 | 分段存储 + 汇总双窗额度、校准容量、推送群提醒、按保留期每日自动清理；成员打开个人链接免密查看                                                               |
| **可选原生插件（`plugin/`）** | `~/.gemini/config/plugins/agy-fairshare`（`agy-fairshare install-plugin`） | `<50ms` 本地只读，写入不可逆 SHA-256 `0600` 逐轮书签表（`state/turn-accounts.jsonl`）防同窗口切号串账，超额时在对话内本地提示                               |

### 4 端身份识别策略与采集来源

- **多账号 / 隔离规范（推荐）**：在 macOS Keychain / Windows Credential Manager / Linux 桌面密钥环下，`agy` 默认共享系统钥匙串且不写 token 文件。为 CLI 或指定 T3 实例配置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 并重登一次后，各自会在独立目录写入 `0600` 权限 `antigravity-oauth-token`，**CLI 与 T3 零冲突**。
- **单账号专用规范（零环境变量）**：`enroll` 会交互式自动识别 T3 实例（显示 UI 名称如 `Antigravity` / `Ultra`）与 CLI，确认后直接写入本地 `t3_instances` / `trusted_clients`，或随时用 `agy-fairshare trust` 管理。

4 个客户端各自的采集来源（零日志抓取）：

- **Antigravity App**：`app_storage.json`（含半写重试）+ `~/.gemini/antigravity/brain`；
- **Antigravity IDE**：纯 Go 只读 `state.vscdb`（`google.google-antigravity` + `-wal` 叠加），与 App 共用 `~/.gemini/antigravity/brain`；
- **Antigravity CLI（`agy`）**：`agy usage --json` + `~/.gemini/antigravity-cli/brain`（`antigravity-oauth-token` / `trusted_clients`）；
- **T3 Code**：`~/.t3/userdata/settings.json` + `~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/` + `~/.t3/caches/*.json`。

逐端识别原理与唯一一份实测版本基线见 [docs/ACCOUNT_ATTRIBUTION.md](./docs/ACCOUNT_ATTRIBUTION.md)（基线在 macOS 实机验证；Windows / Linux 路径与服务管理已完成跨平台编译与完整单元测试，待对应系统实机验证）。

---

## 隐私红线

<div align="center">
  <img src="./docs/assets/privacy-boundary.svg" alt="隐私边界" width="840"/>
</div>

- 本机只配置本地家庭邮箱白名单；切到个人号、公司号或自带 API Key（BYOM）时自动暂停上报，邮箱明文绝不上传服务器，也不写入运行日志。
- 详细边界见 [PRIVACY.md](./docs/PRIVACY.md)。

---

## 常用 CLI 命令速查

| 命令                                                                             | 作用                                                                                                                |
| :------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------ |
| `agy-fairshare [--lang zh\|en] <cmd>`                                            | 全 CLI 命令支持 `--lang zh` / `--lang en` 切换中英文输出（或设 `AGY_FAIRSHARE_LANG`）                               |
| `agy-fairshare enroll --hub <URL> --code <CODE>`                                 | 注册设备、匹配家庭邮箱并引导单账号信任（支持 `--trust-cli`、`--non-interactive`；插件与服务请用下面的独立命令安装） |
| `agy-fairshare install-plugin` / `uninstall-plugin`                              | 跨平台一键安装或卸载原生 Antigravity 插件                                                                           |
| `agy-fairshare service <install\|uninstall\|start\|stop\|restart\|status\|logs>` | 管理开机/登录后台常驻服务与运行日志                                                                                 |
| `agy-fairshare doctor [--redact] [--json]`                                       | 8 项本地配置、4 端识别、插件、服务与 Hub 连通性体检（加 `--redact` 脱敏邮箱）                                       |
| `agy-fairshare trust [--t3 <id>] [--cli] [--untrust]`                            | 随时增删单账号信任的 T3 实例或 CLI                                                                                  |
| `agy-fairshare status [--group <id>] [--json]`                                   | 查看本机缓存的 5h / 7d 窗口余量与个人进度                                                                           |
| `agy-fairshare backfill [--days N \| --since <RFC3339>] [--dry-run]`             | 按最近天数或时间段补报历史用量；支持 `--list` 查看批次与 `--rollback <id>` 撤回                                     |
| `agy-fairshare uninstall [--purge] [--yes]`                                      | 一键停止服务、移除插件并可选清理 `~/.agy-fairshare` 本地数据                                                        |

---

## 文档目录

- **管理员部署指南（Cloudflare Workers + D1）**：[`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md)
- **成员上手、4 端配置、后台自启与卸载指南**：[`docs/USER_GUIDE_CONCEPT.md`](./docs/USER_GUIDE_CONCEPT.md)
- **4 端账号识别与防串账原理（零日志架构）**：[`docs/ACCOUNT_ATTRIBUTION.md`](./docs/ACCOUNT_ATTRIBUTION.md)
- **核心原理、双窗算法与算例**：[`docs/DESIGN.md`](./docs/DESIGN.md)
- **原生对话插件说明**：[`plugin/README.md`](./plugin/README.md)
- **隐私、合规与安全**：[`docs/PRIVACY.md`](./docs/PRIVACY.md) · [`docs/COMPLIANCE.md`](./docs/COMPLIANCE.md) · [`SECURITY.md`](./SECURITY.md)
- **架构决策记录（ADR）**：[`docs/adr/README.md`](./docs/adr/README.md)
- **共享数据契约（类型定义与校验）**：[`packages/shared`](./packages/shared/src/index.ts) · 仓库级一键校验：`pnpm check`
