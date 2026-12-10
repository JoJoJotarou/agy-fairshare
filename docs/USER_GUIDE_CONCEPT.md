# 成员上手、4 端配置、后台自启与完全卸载指南

这份指南面向所有家庭成员：无论你只用单一客户端还是同时开 **Antigravity App / IDE / CLI / T3 Code**，都能在几分钟内完成安装、接入、后台常驻，以及日后的排查、补账与彻底卸载。

> 如果你是负责搭 Cloudflare 后台的家庭组管理员，请先看 [管理员部署指南（DEPLOYMENT.md）](./DEPLOYMENT.md)。

---

## 0. 30 秒对号入座：选对你的使用方式

不同成员的使用习惯不同，只需先确认自己属于哪一类：

| 你的情况                                                  | 推荐做法                                                                                                  | 需要设环境变量吗？     | 需要装对话插件吗？                         |
| :-------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- | :--------------------- | :----------------------------------------- |
| **电脑里只登这 1 个家庭号**（单账号专用）                 | 正常安装并运行 `agy-fairshare enroll`，遇到 CLI / T3 实例询问时回答 `y` 即可                              | **不需要（零配置）**   | 可选（装了可在对话前看本地超额提示）       |
| **同一台电脑既用家庭号，又用个人号/公司号**（多账号切换） | 为 CLI / T3 设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 并重登一次；同时执行 `agy-fairshare install-plugin` | **需要（防跨端顶号）** | **强烈建议安装**（防同一聊天窗口切号串账） |
| **T3 Code 里建了多个实例**（如 `家庭` + `个人`）          | 为各个 T3 实例分别设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`（或只对家庭专用实例在 `enroll` 时回答 `y`）   | **多账号实例推荐设置** | T3 本身按实例物理隔离                      |

---

## 1. 安装与升级采集程序

采集程序是一个零 CGO 静态单文件 Go 二进制 `agy-fairshare`（不依赖 Node / Python 运行时）。

### macOS / Linux / Remote SSH

```sh
# 从 GitHub Release 自动下载对应架构并校验 SHA-256（安装到 ~/.local/bin/agy-fairshare）
curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh
```

如果本地克隆了仓库并希望直接从源码编译（需要 Go 1.26+）：

```sh
./scripts/install.sh --from-source
```

> **PATH 提示**：若终端提示 `agy-fairshare: command not found`，请确认 `~/.local/bin` 已加入 `~/.zshrc` 或 `~/.bashrc`：
>
> ```sh
> export PATH="$HOME/.local/bin:$PATH"
> ```

### Windows（PowerShell）

```powershell
# 自动下载对应架构并校验 SHA-256（安装到 %LOCALAPPDATA%\agy-fairshare\bin\agy-fairshare.exe 并自动加入用户 PATH）
irm https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.ps1 | iex
```

从本地仓库源码编译：

```powershell
.\scripts\install.ps1 -FromSource
```

### 日常升级

重复执行上面的安装命令即可：**升级脚本会自动检测并暂停正在运行的后台服务，替换并校验新版本后自动重启服务**；若已安装原生插件，还会同步刷新插件脚本。

---

## 2. 设备注册（`enroll`）与可信客户端设置

在网页看板向管理员拿到 **Hub 网址** 和 **一次性注册码** 后运行：

```sh
agy-fairshare enroll --hub "https://your-family.workers.dev" --code "ENROLL_CODE_FROM_ADMIN"
```

注册完成后，再按下面的顺序执行两条独立命令（每一步都可单独排查，无需一次性合并）：

```sh
agy-fairshare install-plugin      # 可选但推荐：同窗口切号防串账 + 对话内本地超额提醒
agy-fairshare service install     # 注册开机/登录自启并立即运行
agy-fairshare doctor              # 8 项健康体检（分享截图可加 --redact 脱敏邮箱）
```

### 注册时会发生什么？

1. **自动匹配家庭邮箱**：Hub 会在注册响应中返回你在该家庭组登记的 Google 邮箱，自动写入本机 `~/.agy-fairshare/config.json` 的 `family_emails` 白名单（仅存本机，不写入运行日志、绝不再上传）；设备 Bearer Token 单独保存在 `0600` 权限的 `~/.agy-fairshare/tokens.json` 中。
   本机数据目录始终保持整洁的 **5 项结构**（`~/.agy-fairshare/`）：
   - `config.json`：设备配置、本地白名单与单账号信任名单（及可选 `"lang": "zh" | "en"`）
   - `tokens.json`：`0600` 设备鉴权密钥（与配置分离）
   - `state/`：本机额度缓存 `quota-*.json`、扫描游标 `scan.json`、同步水印 `sync.json`、补账历史 `backfills.json`、插件书签 `turn-accounts.jsonl` 等
   - `spool/`：断网离线队列与异常隔离目录 `spool/quarantine/`
   - `logs/`：后台常驻运行日志 `collector.log`
2. **交互式单账号引导（无需手改 JSON）**：如果本机还没有生成 CLI 或 T3 实例的本地 OAuth token 文件，`enroll` 会自动探测到：
   - 本机 **T3 Code** 中的各 Antigravity 实例（直接显示你在 T3 界面里命名的友好名称，例如 `Antigravity` / `Ultra`）
   - 本机 **Antigravity CLI**（`~/.gemini/antigravity-cli/brain`）
     并向你确认是否仅在这些端里使用当前家庭账号（`[y/N]`）。回答 `y` 后会自动写入 `t3_instances` 或 `trusted_clients: ["antigravity-cli"]`。
3. **非交互 / 脚本化注册**：CI 或脚本环境可加 `--non-interactive`，按需配合 `--trust-cli` 或 `--t3-instance <id>`。
4. **CLI 中英双语切换**：任意子命令均支持 `--lang zh` 或 `--lang en`（例如 `agy-fairshare --lang en doctor`），也可通过环境变量 `AGY_FAIRSHARE_LANG=zh|en` 或 `config.json` 中的 `"lang"` 字段固定语言，未指定时自动跟随系统区域设置。

### 注册后随时调整信任名单（`trust`）

后续新增了 T3 实例、或从单账号改为多账号时，无需编辑配置文件，随时用 CLI 增删：

```sh
# 信任或取消信任 Antigravity CLI（单账号专用模式）
agy-fairshare trust --cli
agy-fairshare trust --cli --untrust

# 信任或取消信任指定 T3 Code 实例 ID
agy-fairshare trust --t3 <instance-id>
agy-fairshare trust --t3 <instance-id> --untrust
```

---

## 3. 后台常驻与开机自启（`service`）

采集程序支持全平台原生用户级常驻服务：

```sh
agy-fairshare service install      # 安装开机/登录自启并立即启动
agy-fairshare service status       # 查看安装状态、是否运行、PID、Unit 与日志路径
agy-fairshare service logs -n 50   # 查看最近 50 行运行日志
agy-fairshare service restart      # 重启服务
agy-fairshare service stop         # 临时停止
agy-fairshare service start        # 手动启动
agy-fairshare service uninstall    # 卸载自启服务（保留配置文件）
```

各平台实现说明（**macOS 15.7.2 已实机验证；Linux 与 Windows 路径及服务管理器已完成跨平台编译与完整单元测试，待对应系统实机进一步验证**）：

| 平台                   | 服务机制                                             | 配置/单元位置                                                 | 注意事项                                                                                                                                        |
| :--------------------- | :--------------------------------------------------- | :------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| **macOS**              | `launchd`（`com.agy-fairshare.collector`）           | `~/Library/LaunchAgents/com.agy-fairshare.collector.plist`    | 登录桌面自动启动，异常退出自动拉起                                                                                                              |
| **Linux / Remote SSH** | `systemd --user`（`agy-fairshare.service`）          | `~/.config/systemd/user/agy-fairshare.service`                | **远程 SSH 必看**：若退出 SSH 后进程被系统回收，请执行一次 `sudo loginctl enable-linger $USER`（`service install` / `status` 会自动检测并提示） |
| **Windows**            | 任务计划程序（`agy-fairshare`）+ 隐藏窗口 VBS 启动器 | `~/.agy-fairshare/state/collector-launch.vbs` + `state/collector-run.cmd` | `ONLOGON` 登录静默后台启动，不弹黑框                                                                                                            |

---

## 4. 4 大客户端深度配置与避坑指南

> **为什么我们不抓取运行日志？**
> 在 `v2.1` 确定性架构中，采集程序**完全不读取任何 CLI 或 ACP 文本运行日志**。所有客户端全部使用**结构化文件**或**显式单账号信任配置**来识别身份。

### 4.1 4 端采集来源

四个客户端各自只读取自己的结构化本地状态（零日志抓取）：

- **Antigravity App**：`~/.gemini/antigravity/brain` + `app_storage.json`；
- **Antigravity IDE**：与 App 共用 `~/.gemini/antigravity/brain`，身份读 `state.vscdb`（`google.google-antigravity` + `-wal` 叠加）；
- **Antigravity CLI (`agy`)**：`~/.gemini/antigravity-cli/brain`，身份读 `antigravity-oauth-token` 或 `trusted_clients`，配额快照来自 `agy usage --json`；
- **T3 Code**：`~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/`，身份读 `settings.json` + `~/.t3/caches/*.json` + 专属 `antigravity-oauth-token` 或 `t3_instances`。

逐端识别原理与唯一一份实测版本基线见 [ACCOUNT_ATTRIBUTION.md](./ACCOUNT_ATTRIBUTION.md)。

### 4.2 为什么 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 对多账号很重要？

在 **macOS（Keychain）**、**Windows（Credential Manager）** 和 **Linux 桌面版（GNOME Keyring / KWallet 等 Secret Service）** 下，`agy` 默认把 OAuth Token 存进**全局系统钥匙串**——这意味着：

- `agy` CLI 和 T3 Code 会直接共享同一份系统钥匙串登录态，磁盘上**不会**出现 `antigravity-oauth-token` 文件；
- 只有无头 Linux / Remote SSH / Docker 会自动退回文件存储。

**如果你只在 CLI / T3 里用家庭号**：直接用 `enroll` 交互引导或 `agy-fairshare trust` 即可，**完全不用设任何环境变量**。

**如果你需要在同一台电脑混用多个账号（强烈推荐以下隔离方式）**：

1. **为 Antigravity CLI 开启独立文件凭证**：
   - macOS / Linux：将下面这行加到 `~/.zshrc`（或 `~/.bashrc`），新开终端后运行一次 `agy` 重新登录：
     ```sh
     export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
     ```
   - Windows（PowerShell 设置当前用户环境变量），重启终端后重登一次：
     ```powershell
     [Environment]::SetEnvironmentVariable("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1", "User")
     ```
   - 登录后 CLI 会把凭证以 `0600` 权限写到 `~/.gemini/antigravity-cli/antigravity-oauth-token`。
2. **为 T3 Code 实例开启独立文件凭证**：
   - 打开 T3 Code 设置 -> 找到对应的 Antigravity Provider 实例 -> 在该实例的 **Environment Variables** 中添加：
     `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`
   - 在该实例内重新登录一次家庭号（或个人号）。
   - 每个 T3 实例会把凭证以 `0600` 权限写到自己的 `~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/antigravity-oauth-token`——**CLI 与每个 T3 实例完全独立、互不覆盖，切号零冲突**！

### 4.3 Antigravity App 与 IDE 2.10 共存避坑

- Antigravity IDE `2.10.0` 起与桌面 App 共用 `~/.gemini/antigravity/brain`，但两者登录态各自独立保存在 `state.vscdb` 与 `app_storage.json` 中，采集程序会严格按端分别校验，**永不借用 App 凭证去记 IDE 的账**。
- **重要避坑**：**不要在 Antigravity IDE 的内置终端里用命令启动桌面 App**（桌面 App 会继承 IDE 注入的 `VSCODE_*` 环境变量，影响进程环境识别）。如需同时使用，请直接从系统启动台 / 桌面快捷方式打开桌面 App。
- 如果你在同一个聊天窗口内交替登录家庭号与个人号，请务必执行一次 `agy-fairshare install-plugin` 安装原生插件，插件会在发消息前自动将当前账号摘要以 SHA-256 书签写入 `~/.agy-fairshare/state/turn-accounts.jsonl`（`0600` 权限，自动压缩清理，零明文泄露）。

---

## 5. 网页看板怎么看与公平规则

手机或电脑打开管理员发给你的**个人专属看板链接**（`/#token=...`；平台管理员则统一使用 `ADMIN_TOKENS` 登录管理）。页面右上角可随时切换 **中文 / EN** 双语界面，所有时间自动按本地时区显示倒计时，切后台隐藏标签页时自动停止轮询以节省额度：

1. **总览（Overview）**：展示 **Gemini 池** 和 **Claude 3P 池** 的 5 小时、7 天剩余 `%`、重置倒计时与 **「未上报差额 %」**，以及每位成员的**估算用量金额（`api_usd`）**、**计额金额（`quota_usd`）**和个人份额进度红绿灯：
   - 🟢 **正常（`< 80%`）** → 🟡 **提前预警（`80% ≤ 进度 < 95%`）** → 🟠 **临近红线（`95% ≤ 进度 < 100%`）** → 🔴 **触顶告警（`≥ 100%`）**（继续超额时每多超 `3%` 个人份额或每 `10` 分钟追告一次）。
   - **7 日份额硬上限**：7 天个人份额用完后，新的 5 小时周期分配额度自动降为 `$0`，把物理额度留给还有 7 天余量的家人。
   - **7 日末期余量共享（默认关闭）**：仅作用于 **7 天窗口**（5 小时窗口不开放末期借用）。管理员可在「设置 -> 组设置」按需开启（`1~72` 小时）；开启后，仅在 7 天周期重置前最后 `N` 小时内放开剩余共享且不触发 7 天超额提醒。
2. **消费明细（Breakdown）**：内置三个子视图，支持按 **`5h` / `今天` / `7天` / `30天`** 四个时间范围筛选（其中 `30天` 关闭自动轮询，切换或手动刷新即刻拉取）：
   - **汇总分析（Summary）**：每日消耗趋势柱状图 + 按「成员 × 客户端 × 模型」拆解表格；
   - **最近调用（Recent Calls）**：按时间倒序分页查看每一条脱敏后的 AI 调用（支持按成员和额度池筛选，不含任何对话内容）；
   - **模型费率（Model Rates）**：查看当前各模型的 API 单价与计额倍率（管理员可跳转修改）。
3. **我的设备（My Devices）**：自助查看已接入设备、在线状态与最近同步水印，也可自己签发新设备接入命令。

也可以随时在终端快速查看本机缓存的状态摘要：

```sh
agy-fairshare status
```

---

## 6. 历史补报与一键回滚（`backfill`）

周中刚装上采集程序，希望把前面几天确定只用家庭号产生的使用记录补算进账本时：

```sh
# 1. 先本地预览最近 7 天的条数与估算金额（不上传任何数据）
agy-fairshare backfill --days 7 --dry-run

# 2. 确认无误后补传最近 7 天（或用 --since 指定精确起始时刻）
agy-fairshare backfill --days 7
agy-fairshare backfill --since "2026-12-07T10:00:00+08:00" --until "2026-12-08T00:00:00+08:00" --source antigravity-app,t3-code

# 3. 仅补报可明确验证归属家庭号的记录（跳过无法证明归属的老记录）
agy-fairshare backfill --since "2026-12-07T10:00:00+08:00" --owned-only
```

补报会生成一个独立的批次号 `backfill_id`，且服务端自动抑制历史补报期间的群通知，不会刷屏。如果不小心补错了时间段，随时一键回滚：

```sh
# 查看本地历史补报记录与 backfill_id
agy-fairshare backfill --list

# 精准撤回某次补报（不影响正常实时记账）
agy-fairshare backfill --rollback bf_xxxxxxxx
```

---

## 7. 一键体检（`doctor`）与常见问题排查

遇到数据没上报、不确定某个端是否被正确识别时，先跑一次体检（本地默认显示完整邮箱方便核对；需要截图或贴给他人排查时可加 `--redact` 脱敏为 `a***@gmail.com`）：

```sh
agy-fairshare doctor
# 截图或求助前脱敏邮箱：
agy-fairshare doctor --redact
# 如需机器可读 JSON：
agy-fairshare doctor --json
```

`doctor` 会依次检查 8 项状态：`config`、`client_app`、`client_ide`、`client_cli`、`client_t3`、`plugin`、`service`、`hub`。

### Top 常见问题排查

1. **`client_cli` 或 `client_t3` 提示没有 OAuth token 文件且未信任**：
   - 单账号用户：运行 `agy-fairshare trust --cli` 或 `agy-fairshare trust --t3 <id>`；
   - 多账号用户：按第 4.2 节设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 并重新登录一次。
2. **Linux / Remote SSH 断开连接后后台同步停止**：
   - 运行 `sudo loginctl enable-linger $USER`，然后 `agy-fairshare service restart`。
3. **官方剩余 `%` 在 `agy-fairshare status` 里暂时没变化**：
   - 确认本机安装了 `agy` CLI（`agy usage --json` 可正常输出）或启用了 T3 Code（`~/.t3/caches/*.json`）；本机状态轮询默认 `180s`（3 分钟）、服务端全组 `state_cache` 默认 `900s`（15 分钟，新上报消耗或水位变化时会刷新 `state_version` 触发重算），离线时先记入本地 `spool/` 队列，联网后自动补传并同步最新快照。
4. **`hub` 检查返回 `401` / 设备被吊销**：
   - 管理员在 Web UI 中吊销了该设备或移除了成员。需要重新接入时，找管理员签发新的注册码重新运行 `agy-fairshare enroll`（老的异常本地队列会自动隔离，不会污染新身份）。

---

## 8. 彻底干净卸载（`uninstall`）

如果你需要完全移除 `agy-fairshare`：

```sh
# 1. 停止并卸载后台自启服务 + 移除原生插件 + 彻底删除 ~/.agy-fairshare 配置、令牌和本地队列
agy-fairshare uninstall --purge --yes
```

> 若只想卸载服务和插件但暂时保留 `~/.agy-fairshare` 里的配置文件，去掉 `--purge` 即可。

```sh
# 2. 删除可执行文件本身
# macOS / Linux:
rm -f ~/.local/bin/agy-fairshare

# Windows (PowerShell):
Remove-Item "$env:LOCALAPPDATA\agy-fairshare\bin\agy-fairshare.exe" -Force
```

3. 如果你永久退出该家庭组，请顺便提醒管理员在 Web UI 的「设备管理」或「成员与份额」中吊销对应设备 / 移除成员。
