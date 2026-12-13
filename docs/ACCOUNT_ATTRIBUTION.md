# 4 端账号识别与防串账原理（确定性零日志架构）

很多家庭成员在同一台电脑上既用**家庭组账号**，又用自己的**个人号**或**公司号**，而且可能会同时用到 **Antigravity App**、**Antigravity IDE**、**Antigravity CLI（`agy`）** 和 **T3 Code** 这四个客户端。

这篇文档说明 `agy-fairshare` 如何在**完全不解析文本运行日志（Zero Log Scraping）**、**绝不触发系统钥匙串密码弹窗**的前提下，精准分辨 4 个端的账号归属，并解决同一聊天窗口反复切号的串账问题。

---

## 一、先建立 3 个基础常识

### 1. 本地对话记录像一本“不写名字的流水账”

每当你向 AI 发消息、AI 回复完一轮，客户端都会在硬盘对应的对话记录文件末尾追加一条记录，写明：

- 什么时候发生的
- 用了哪个模型
- 消耗了多少 Token

但这些结构化记录本身**只写花了多少，不写“当时登录的是哪个 Google 账号”**。

### 2. 为什么会“串账”？

如果这台电脑只用过一个家庭号，记账非常简单。但现实中常见两种混用场景：

- **跨窗口切号**：上午用家庭号开了对话 1，下午切个人号开了对话 2；
- **同窗口切号**：在**同一个聊天窗口**里，上午用家庭号聊了 3 轮，下午切个人号接着聊了 2 轮，晚上切回家庭号又聊了 2 轮。

### 3. 记账的本质是“按每一次回复算”，不是“按整个窗口算”

AI 扣额度是在**每一次模型回复**的那一瞬间发生的，扣的是**那一刻登录着的账号的额度**。做到“每一轮各算各的”，不管怎么切号，家庭账本都不会被个人用量污染。

---

## 二、最终确定性架构：4 个客户端如何识别账号（零日志抓取）

我们**不读取、不解析**任何 CLI 或 ACP 文本运行日志，而是全部基于各客户端的**结构化状态文件**或用户显式确认的**单账号信任配置**：

| 客户端                      | 实测版本基线    | 对话记录目录                                                   | 结构化身份来源（只留本机内存比对）                                                                                                                                                                                                | 关键特性                                                             |
| :-------------------------- | :-------------- | :------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------- |
| **Antigravity App**         | `2.38.0`        | `~/.gemini/antigravity/brain`                                  | 本地设置 `app_storage.json` 里的结构化邮箱与企业号标记                                                                                                                                                                            | 切号/重登立刻更新；遭遇半写撕裂自动退避重试；GCP 企业号自动跳过      |
| **Antigravity IDE**         | `2.10.0`        | 与 App 共用 `~/.gemini/antigravity/brain`                      | 纯 Go 只读 SQLite `state.vscdb`（含 `-wal` 提交帧叠加）中的 `google.google-antigravity` 键                                                                                                                                        | 切号立刻更新；永不借用 App 凭证；半写撕裂自动重试                    |
| **Antigravity CLI (`agy`)** | `1.5.26`        | `~/.gemini/antigravity-cli/brain`                              | ① 文件令牌：`antigravity-oauth-token`（设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 或无头 Linux/SSH 自动生成）<br>② 单账号专用：`enroll` 交互确认 / `trust --cli` 写入 `trusted_clients`                                            | 零钥匙串弹窗、零日志抓取；支持独立配额文件或单账号零配置             |
| **T3 Code**                 | `0.1.14 (Beta)` | `~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/` | 自动发现 `settings.json` 实例并复用 `~/.t3/caches/*.json`：<br>① 实例配置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 读专属 `0600` `antigravity-oauth-token`<br>② 单账号专用：`enroll` 交互确认 / `trust --t3 <id>` 写入 `t3_instances` | 按实例物理分目录，天然不串账；自动跳过代理和自带 API Key（BYOM）实例 |

> [!NOTE]
> 上表是本文档**唯一**的实测版本基线（macOS `15.7.2` Apple Silicon，`launchd` 用户级常驻服务 `com.agy-fairshare.collector`）。**Windows 与 Linux 路径及服务管理（`schtasks` / `systemd --user`）均已完成跨平台编译与完整单元测试，待对应系统实机进一步验证**。

### 为什么 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 很关键？

在 **macOS（Keychain）**、**Windows（Credential Manager）** 和 **Linux 桌面版（GNOME Keyring / KWallet 等 Secret Service）** 下，`agy` 底层默认把 OAuth 凭证存进**全局系统钥匙串**。这会导致两个现象：

1. `agy` CLI 和 T3 Code 会与桌面 App / IDE **共享同一个系统钥匙串登录态**，且磁盘上**不会生成** `antigravity-oauth-token` 文件；
2. 只有在无头 Linux / Remote SSH / Docker 环境下，`agy` 才会自动退回文件存储。

因此针对 **CLI 和 T3 Code**，我们提供两条清晰路径，完全不用手工折腾 JSON：

- **多账号 / 隔离规范（推荐）**：
  - 给 **T3 Code**：在该 provider 实例的 **Environment Variables** 中加上 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 并重新登录一次；
  - 给 **CLI**：在 `~/.zshrc` / `~/.bashrc`（或 Windows 用户环境变量）中加上 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 并执行一次登录。
  - 开启后，CLI 与每个 T3 实例都会在各自专属目录生成独立的 `0600` 权限 `antigravity-oauth-token` 文件——**CLI 与 T3 之间零冲突**，也不再因为切换系统钥匙串而互相顶号！
- **单账号专用规范（普通用户零环境变量）**：
  - 如果这台电脑上的 CLI 或某个 T3 实例**只登家庭号**，运行 `agy-fairshare enroll` 时程序会自动探测出未落盘 token 文件的 T3 实例（直接显示你在 T3 UI 里起的名字，如 `Antigravity` / `Ultra`）和 CLI，并直接弹出 `[y/N]` 交互问答询问是否只在其中使用当前家庭号。
  - 回答 `y` 后，程序会自动写入本地 `t3_instances` 或 `trusted_clients: ["antigravity-cli"]`，**无需手改任何 JSON**。之后随时也可用 `agy-fairshare trust --t3 <id>` / `agy-fairshare trust --cli`（或加 `--untrust`）调整。

> [!NOTE]
> **App 与 IDE 共存提示**：Antigravity IDE `2.10.0` 起与桌面 App 共用 `~/.gemini/antigravity/brain`。采集端已内置安全隔离逻辑：**切勿在 IDE 的内置终端里启动桌面 App**（否则 App 会继承 IDE 的 `VSCODE_*` 环境变量而被误判）。

---

## 三、核心防串机制：用原生插件在聊天文件里“夹书签”

只看“此刻的账号状态”有两个盲区：

1. **后台关机/休眠空窗**：采集程序停掉期间，你在同一个聊天窗口里来回切了好几次号；
2. **事后补账重扫**：手动 `backfill` 重扫同一份聊天文件时，需要区分文件前半段和后半段分别是谁发的。

**解决办法：通过 `agy-fairshare install-plugin` 安装原生 Antigravity 插件，在聊天记录里“夹书签”。**

1. 每当你发出消息、AI 准备开始回复前（本地快速只读 `<50ms`，零网络请求，Fail-Open 绝不阻塞对话），插件自动检查两件事：
   - 当前对话文件已经写到了第几个字节偏移量；
   - 当前客户端的账号身份（如 `app_storage.json` / `state.vscdb` / `antigravity-oauth-token` / 单账号信任配置）。
2. **只有在这份对话第一次开写、账号或企业号状态发生变化、或者文件被截断重写时**，插件才往本机 `~/.agy-fairshare/state/turn-accounts.jsonl`（`0600` 权限，超限时自动压缩清理）追加一行书签；且落盘前对文件路径和邮箱做**不可逆 SHA-256 摘要**，硬盘上不留明文邮箱或路径。
3. 无论是后台实时采集（`run`）还是手动补报（`backfill`），每读到文件里第 `X` 字节的一条消耗时，规则都只有一句话：
   > **往前找离它最近的那一张书签，书签归属家庭号则计入，归属个人/企业号则跳过。**

---

## 四、完整判断流程（4 步看懂）

```mermaid
flowchart TD
    S0["读到一条 AI 消耗记录\n(已知所属客户端与文件字节偏移)"] --> S1{"第 1 步: 来自 T3 Code 吗?"}
    S1 -->|"是"| R1["读取该实例专属目录的 antigravity-oauth-token\n或匹配 t3_instances 信任白名单\n(房间物理独立, 天然不串)"]
    S1 -->|"否 (App / IDE / CLI)"| S2{"第 2 步: 这条记录前面\n有插件夹好的书签吗?"}

    S2 -->|"有 (装插件后的所有对话)"| R2["找离它最近的那张书签\n家庭号 -> 上报\n个人号 / 企业号 -> 跳过"]
    S2 -->|"没有 (装前老记录 / 没装插件)"| S3{"第 3 步: 现在是实时同步\n还是手动补账?"}

    S3 -->|"实时同步 (run)"| S4{"第 4 步: 读取该端结构化身份\n(app_storage.json / state.vscdb / token / trusted_clients)"}
    S4 -->|"文件半写瞬态损坏"| Wait["本轮跳过, 不推进游标\n下一轮自动重试 (防丢账)"]
    S4 -->|"当前是个人号 / 企业号 / 未绑定"| Drop["跳过不记账并推进游标"]
    S4 -->|"匹配家庭号"| Upload1["上报家庭账本"]

    S3 -->|"手动补历史 (backfill)"| BF["按 --since / --until / --source 筛选\n可选 --owned-only 仅补有归属标记的记录\n生成 backfill_id, 支持 --rollback 一键撤回"]
```

---

## 五、常见场景速查表

| 你遇到什么情况                                    | 实际怎么处理                                                                                       | 会不会串账 / 丢账？                          |
| :------------------------------------------------ | :------------------------------------------------------------------------------------------------- | :------------------------------------------- |
| **平时只用家庭号（App / IDE / CLI / T3）**        | `enroll` 时按提示确认单账号信任即可，无需额外环境变量                                              | 正常记账，无串账                             |
| **同一台电脑混用家庭号与个人号（尤其 CLI / T3）** | 设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 并重登一次，配合 `install-plugin`                        | **CLI 与 T3 各自独立文件、零冲突**           |
| **同一个聊天窗口：家庭 ↔ 个人反复切号**           | 安装插件后每次切号自动夹书签，实时同步与补账都按书签逐轮切分                                       | **不串账、不漏账**                           |
| **刚装工具，想补安装前几天的记录**                | 装前老记录没有书签，用 `agy-fairshare backfill --since ... --until ... --source ...` 分段补        | 补错随时 `backfill --rollback <id>` 精准撤回 |
| **切号/写入瞬间刚好撞上轮询扫盘**                 | `app_storage.json` 与 IDE `state.vscdb`（含 `-wal`）遇到瞬态半写损坏时本轮跳过、不推游标，下轮重试 | **不丢账**                                   |
| **只安装了新版 IDE `2.10.0`（没装桌面 App）**     | 共用的 `~/.gemini/antigravity/brain` 在找不到 `app_storage.json` 时自动回退读 IDE 的 `state.vscdb` | 正常识别并记账                               |

---

## 六、T3 Code 5 种部署模式支持说明

T3 Code 采用 Server / Client 架构，Antigravity 对话日志（`transcript.jsonl`）与配额缓存（`caches/*.json`）始终落在**运行 T3 Server 的那台机器**对应数据目录下：

|  #  | T3 Code 部署/使用模式                                                                                                                      | 日志与缓存落盘位置                              | `agy-fairshare` 支持与配置方式                                                                                                                                                                                                                                  |
| :-: | :----------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  1  | **Desktop 托管本地 Server**（默认 `~/.t3`）                                                                                                | 本机 `~/.t3/{userdata,caches}`                  | 开箱即用，自动发现                                                                                                                                                                                                                                              |
|  2  | **独立 `t3 serve` / `t3 up` 后台服务**（默认 `~/.t3`）                                                                                     | 跑 Server 机器的 `~/.t3/{userdata,caches}`      | 在跑 Server 的机器上安装并注册 `agy-fairshare` 即可                                                                                                                                                                                                             |
|  3  | **自定义 `T3CODE_HOME` / `--base-dir` 或同机多套 Home**                                                                                    | `<custom_base>/{userdata,caches}`               | 自动识别环境变量 `T3CODE_HOME`，并支持通过 `agy-fairshare enroll --t3-home <path>` 或在 `config.json` 的 `t3_auto_discovery.extra_homes` 登记多套目录；Hook 已针对自定义路径与 `/providers/antigravity/.../antigravity-acp/` 精准识别为 T3 Code，不再误判为 App |
|  4  | **Windows Desktop + WSL 后端**（`desktop-settings.json` 中 `wslBackendEnabled` / `wslOnly`）                                               | WSL Linux 发行版内的 `~/.t3/{userdata,caches}`  | Windows 侧 `doctor` 与 `enroll` 会自动检测并输出醒目提示；请在 WSL Linux 内单独安装并注册 Linux 版 `agy-fairshare`（作为独立 Linux 设备同步）                                                                                                                   |
|  5  | **纯 Client / 远程 SSH / LAN / T3 Connect / Linked Environments**（`localEnvironmentEnabled: false` 或 `linkedEnvironmentsEnabled: true`） | 远端 T3 Server 机器的 `~/.t3/{userdata,caches}` | 本机 `doctor` 与 `enroll` 会检测并提示；请在每台实际运行 T3 Server 的远端机器上安装并注册 `agy-fairshare`                                                                                                                                                       |
