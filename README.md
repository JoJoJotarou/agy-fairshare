<div align="center">

<a href="#界面预览">
  <img src="./docs/assets/hero-zh.svg" alt="agy-fairshare — Google Antigravity 家庭组配额透明统计与公平份额工具" width="100%" />
</a>

<br />

[![Release](https://img.shields.io/github/v/release/JoJoJotarou/agy-fairshare?include_prereleases&label=Release&color=111111)](./CHANGELOG.md) [![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Linux%20%7C%20Windows-1a5fd4)](./scripts/install.sh) [![Self-Host](https://img.shields.io/badge/Self--Host-Cloudflare%20Workers%20%2B%20D1-F38020)](./docs/DEPLOYMENT.md) [![Community: LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-e5a00d)](https://linux.do) [![License: MIT](https://img.shields.io/badge/License-MIT-52525b)](./LICENSE)

<br />

[界面预览](#界面预览) · [主要功能](#主要功能) · [数据与隐私](#数据与隐私) · [快速开始](#快速开始) · [文档索引](#文档索引) · [English](./README.en.md)

</div>

> [!NOTE]
> 当前处于公开 **Beta** 阶段（最新版本见上方 Release 徽章或 [`CHANGELOG.md`](./CHANGELOG.md)），核心功能已完整可用，欢迎试用并通过 [Issues](https://github.com/JoJoJotarou/agy-fairshare/issues) 反馈问题。

---

## 背景

在 2~6 人的 Google One（AI Pro / AI Ultra）家庭组里，所有成员共用同一套 Antigravity 额度池。官方 `Usage` 面板会分别显示 **Gemini Models** 和 **Claude and GPT models** 两个池的 `Weekly limit` 与 `5h limit` 剩余百分比（例如 `46% left`、`90% left`）及重置倒计时，但不会显示每位成员各自消耗了多少。

日常使用中通常会出现几个实际问题：
- 看到剩余额度下降时，难以判断各自用了多少、还剩多少可用；
- 成员往往会在多台设备和多款客户端之间切换，且同时登录个人号或工作号，很难靠手工核对；
- 缺少预警机制，容易在不知情的情况下用超本周份额，影响同组其他人的正常使用。

`agy-fairshare` 在每位成员的电脑上运行一个静态单文件 Go 采集器，仅读取本地结构化统计数据（模型与 Token 计数），同步到家庭自己部署在 Cloudflare Workers + D1 上的网页看板，按约定比例计算每个人的消耗与剩余额度，并在接近或超出份额时发出提醒。

---

## 界面预览

> 看板支持 **中文 / English** 与 **浅色 / 深色主题**，下方截图会随 GitHub 当前主题自动切换（数据均为本地模拟生成的演示数据）。

### 配额总览

展示个人当前可用额度、全池水位、未同步差额（单独列出，不摊派给已上报成员）以及组内每位成员在 5H / 7D 窗口下的进度与状态：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/dashboard-overview-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/dashboard-overview-zh-light.png" />
    <img alt="agy-fairshare 配额总览看板" src="./docs/assets/dashboard-overview-zh-light.png" width="100%" />
  </picture>
</p>

### 消费汇总

按官方 7 天重置周期翻页查看，对比上一周期同阶段消耗，并按模型、客户端（App / IDE / CLI / T3 Code）和成员拆分明细：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/dashboard-summary-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/dashboard-summary-zh-light.png" />
    <img alt="agy-fairshare 消费汇总与 7D 趋势" src="./docs/assets/dashboard-summary-zh-light.png" width="100%" />
  </picture>
</p>

---

## 主要功能

| 模块 | 说明 |
| :--- | :--- |
| **均分与自定义比例** | 支持 **平均分配** 和 **自定义比例** 两种模式，可为 2~6 名成员灵活配置权重；暂不使用或仅作管理占位的账号可设为暂停 / `0%`。 |
| **7D 优先的双窗公平算法** | 先计算 7 天周期份额（超额成员归零提醒，守规成员的剩余份额不受影响），再用 7 天余量封顶 5 小时窗口；官方剩余 `%` 与上报总和之间的差值单独显示为「未同步差额 `%`」。 |
| **多家庭组单点自托管** | 后端部署在免费 Cloudflare Workers + D1，一套服务可管理 `1..N` 个独立 Google 家庭组；每位成员拥有一条固定的个人看板链接，换设备打开即可切换所属的全部活跃家庭组。 |
| **4 端本地采集与防串账** | 支持 **Antigravity App / IDE / CLI (`agy`) / T3 Code**。配合可选的原生 `PreInvocation` 插件（`<50ms` 本地只读），可避免同窗口切号串账，并在超额时于对话内本地提示。 |
| **双轨估算与周限自动学习** | 同时统计 API 折算金额与带模型倍率的计额消耗；采用「信任起点 + 每周重新学习」机制，全员接入后按起点后实测消耗与官方已用 `%` 每周重新估算满池基准，差额细分为「未接入 / 起点前缺口 / 同步中」，偏离超 8% 时仅在管理端亮起提醒（详见 [`CALIBRATION.md`](./docs/CALIBRATION.md)）。 |
| **多渠道阈值提醒** | 支持自定义个人预警（80%）、接近上限（95%）、超额追告与全池低水位通知，接入 **企业微信 / 飞书 / Telegram / 通用 Webhook**。 |

---

## 工作方式

```mermaid
flowchart LR
  subgraph Local["成员本机（macOS / Linux / Windows / SSH）"]
    direction TB
    C["4 端客户端<br/>App · IDE · CLI · T3 Code"] -->|"读取本地结构化计数 + 可选插件书签"| G["agy-fairshare Go 采集器<br/>按本地家庭邮箱白名单过滤"]
  end

  subgraph Hub["自托管 Hub（Cloudflare Workers + D1）"]
    direction TB
    A["HTTPS 接收脱敏计数与池水位快照"] --> F["份额计算 · 自动校准 · 分段聚合"]
  end

  G -->|"仅上传数值 / 断网自动补传"| A
  F --> W["Web 看板（中英双语 / 浅深色）"]
  F --> N["群通知提醒（企微 / 飞书 / TG / Webhook）"]
```

---

## 数据与隐私

采集器只在本地读取结构化状态与计数文件，不抓取文本日志。详细数据清单与本地路径说明见 [`docs/PRIVACY.md`](./docs/PRIVACY.md)。

| 会上传到你们自己的 Hub | 仅留在本地，不读取或不上传 |
| :--- | :--- |
| 归一化后的模型名、客户端标识（如 `antigravity-ide`） | 源代码、代码片段、Prompt 原文与模型回复 |
| Input / Output / Cache Read / Cache Creation Token 数量 | 本地文件路径、项目名、Git 仓库信息 |
| 官方池剩余百分比与周期重置时间 | Google OAuth `access_token` / `refresh_token` / Keychain / Cookie |
| 命中本地家庭邮箱白名单的会话统计 | 个人号、工作/企业号、代理及自带 API Key（BYOM）的会话 |

后端完全运行在你自己的 Cloudflare 账号中，不经过第三方服务器，历史明细按配置的保留天数每日自动清理。

---

## 快速开始

### 1. 部署 Hub（运维者只需操作一次）

#### 方式 A：Cloudflare 一键部署（推荐，无需本地环境）

点击下方按钮，按页面引导授权 GitHub、自动创建并绑定 D1 数据库，填入至少 16 位的 `ADMIN_TOKENS` 管理员口令即可完成部署：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/JoJoJotarou/agy-fairshare)

#### 方式 B：本地命令行部署

<details>
<summary>展开本地 Wrangler 手动部署步骤（需要 Node.js ≥ 22.13.0、pnpm 10）</summary>

<br />

```sh
# 1) 克隆仓库并安装依赖
git clone https://github.com/JoJoJotarou/agy-fairshare.git
cd agy-fairshare
pnpm install --frozen-lockfile

# 2) 复制本地私有配置（已被 .gitignore 忽略，避免将个人 database_id 提交到公开仓库）
cp wrangler.jsonc wrangler.local.jsonc
```

```sh
# 3) 创建 D1 数据库（把输出的 database_id 填入 wrangler.local.jsonc），应用迁移并设置管理员口令（≥16 位）
pnpm exec wrangler d1 create agy-fairshare
pnpm exec wrangler d1 migrations apply DB --remote -c wrangler.local.jsonc
pnpm exec wrangler secret put ADMIN_TOKENS -c wrangler.local.jsonc
```

```sh
# 4) 构建前端并部署上线
pnpm run build
pnpm exec wrangler deploy -c wrangler.local.jsonc
```

</details>

部署完成后打开网页，使用 `ADMIN_TOKENS` 登录：创建家庭组并填写家庭组组长邮箱（Google 家庭组最多 6 席：1 位组长 + 最多 5 位成员；组长可按需设 `0%` 占位）→ 添加成员并设置平均或自定义比例 → 在「**人员管理**」复制每位成员的**个人看板链接**发给家人即可。

> 自定义域名、TLS 1.3 排查、D1 备份与版本升级见：[管理员部署指南（DEPLOYMENT.md）](./docs/DEPLOYMENT.md)

---

### 2. 成员接入（每台电脑 3 步）

**安装采集器**（可通过 `AGY_FAIRSHARE_VERSION=vX.Y.Z` 或 PowerShell `-Version vX.Y.Z` 指定版本，默认安装最新 Release）：

- **macOS / Linux / Remote SSH**（首次安装后若提示找不到命令，请执行 `export PATH="$HOME/.local/bin:$PATH"` 或重开终端）：
  ```sh
  curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh
  ```
- **Windows（PowerShell）**：
  ```powershell
  irm https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.ps1 | iex
  ```

**注册本机**（打开管理员发来的个人看板链接，在「**我的设备**」页自助生成注册命令；执行后会自动匹配家庭邮箱并引导配置 CLI / T3 单账号信任）：

```sh
agy-fairshare enroll --hub "https://your-family.workers.dev" --code "YOUR_ENROLL_CODE"
```

**安装可选插件、启用后台自启并检查状态**：

```sh
agy-fairshare install-plugin    # 同窗口切号防串账 + 对话内本地超额提示（推荐）
agy-fairshare service install   # 注册开机/登录自启并立即运行
agy-fairshare doctor            # 检查本地配置、4 端识别、插件、服务与 Hub 连通性
```

---

### 常用 CLI 命令

| 命令 | 用途 |
| :--- | :--- |
| `agy-fairshare enroll --hub <URL> --code <CODE>` | 注册设备、匹配家庭邮箱并配置单账号信任 |
| `agy-fairshare status` | 查看本机缓存的 5H / 7D 窗口余量与个人进度 |
| `agy-fairshare doctor [--redact]` | 检查配置与连通性（发给别人排查时加 `--redact` 脱敏） |
| `agy-fairshare service <install\|status\|restart\|logs>` | 管理后台自启服务与查看运行日志 |

<details>
<summary>展开完整 CLI 命令列表与 4 端本地采集来源</summary>

<br />

#### 完整 CLI 命令

| 命令 | 用途 |
| :--- | :--- |
| `agy-fairshare [--lang zh\|en] <cmd>` | 切换 CLI 输出语言（或设环境变量 `AGY_FAIRSHARE_LANG`） |
| `agy-fairshare enroll --hub <URL> --code <CODE>` | 注册设备、匹配家庭邮箱并引导单账号信任（支持 `--proxy`、`--trust-cli`、`--non-interactive`） |
| `agy-fairshare install-plugin` / `uninstall-plugin` | 跨平台安装或卸载原生 Antigravity `PreInvocation` 插件 |
| `agy-fairshare service <install\|uninstall\|start\|stop\|restart\|status\|logs>` | 管理开机/登录后台常驻服务与运行日志 |
| `agy-fairshare proxy [status\|set <url\|direct>\|clear]` | 查看、设置或清除采集器访问 Hub 的显式代理（支持 `--json`） |
| `agy-fairshare doctor [--redact] [--json]` | 本地配置、4 端识别、插件、服务与 Hub 连通性检查（加 `--redact` 脱敏输出） |
| `agy-fairshare trust [--t3 <id>] [--cli] [--untrust]` | 增删单账号信任的 T3 实例或 CLI |
| `agy-fairshare status [--group <id>] [--json]` | 查看本机缓存的 5h / 7d 窗口余量与个人进度 |
| `agy-fairshare backfill [--days N \| --since <RFC3339>] [--until <RFC3339>] [--source <id>] [--owned-only] [--dry-run]` | 补报历史用量；支持 `--list` 查看本地批次与 `--rollback <id>` 撤回 |
| `agy-fairshare uninstall [--purge] [--yes]` | 停止服务、移除插件并可选清理 `~/.agy-fairshare` 本地数据 |

#### 组件组成与 4 端归属来源

| 组件 | 运行位置 | 职责 |
| :--- | :--- | :--- |
| **本机采集器（Go 单文件）** | 每位成员电脑（macOS / Windows / Linux / SSH） | 本地数据统一收口在 `~/.agy-fairshare/`（配置、凭证、状态、队列与日志）；断网休眠自动补传；支持 `backfill` 与 `proxy` |
| **云端 Hub + 网页看板** | Cloudflare Workers + D1（全站 1 份） | 分段存储与双窗份额计算、基准自动校准、多渠道群通知、按保留期每日自动清理；成员通过个人链接免密查看 |
| **可选原生插件（[`plugin/`](./plugin/README.md)）** | `~/.gemini/config/plugins/agy-fairshare` | `<50ms` 本地只读，写入 SHA-256 `0600` 逐轮书签（`turn-accounts.jsonl`）防同窗口切号串账，超额时对话内本地提示 |

4 个客户端均通过结构化本地状态或显式单账号信任归属（详见 [`docs/ACCOUNT_ATTRIBUTION.md`](./docs/ACCOUNT_ATTRIBUTION.md)）：
- **Antigravity App**：`app_storage.json`（含半写重试与企业号跳过）+ `~/.gemini/antigravity/brain`
- **Antigravity IDE**：纯 Go 只读 `state.vscdb`（`google.google-antigravity` + `-wal` 叠加），与 App 共用 `~/.gemini/antigravity/brain`
- **Antigravity CLI（`agy`）**：`agy usage --json` + `~/.gemini/antigravity-cli/brain`（支持 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 或 `enroll` / `trust` 单账号信任）
- **T3 Code**：`~/.t3/userdata/settings.json` + `~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/` + `~/.t3/caches/*.json`（自动跳过代理与 BYOM 实例）

</details>

---

## 文档索引

| 分类 | 链接 |
| :--- | :--- |
| **部署与变更** | [管理员部署指南](./docs/DEPLOYMENT.md) · [变更记录（CHANGELOG）](./CHANGELOG.md) |
| **设计与原理** | [架构与公平算法（DESIGN）](./docs/DESIGN.md) · [周限自动估算原理（CALIBRATION）](./docs/CALIBRATION.md) · [4 端归属与防串账原理](./docs/ACCOUNT_ATTRIBUTION.md) · [原生插件说明](./plugin/README.md) |
| **隐私与合规** | [隐私说明（PRIVACY）](./docs/PRIVACY.md) · [安全策略（SECURITY）](./SECURITY.md) · [免责声明（DISCLAIMER）](./DISCLAIMER.md) |
| **参与贡献** | [贡献规范（CONTRIBUTING）](./CONTRIBUTING.md) · 提交前校验：`pnpm check && pnpm check:go` |

---

<div align="center">

<sub>`agy-fairshare` 是面向 2~6 人 Google 家庭组协作的独立开源工具，与 Google LLC / Google Antigravity / T3 Code 无关。不支持也不追踪付费 AI Credits，统计结果仅作家庭协作参考，详见 <a href="./DISCLAIMER.md">DISCLAIMER.md</a>。</sub>

</div>
