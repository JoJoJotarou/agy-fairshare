# Antigravity Fairshare 插件（`plugin/`）

这是一个原生 Antigravity 插件，通过 `PreInvocation` hook 在每次模型对话轮次发起前执行本地快速检查（`<50ms` 本地只读预算、`hooks.json` `timeout: 5` 秒、零网络请求、100% Fail-Open）。

> **什么时候需要装？** 如果你的电脑平时**只在同 1 个家庭号**下聊天，不装插件也完全不影响记账与看板。如果你会在**同一个聊天窗口内来回切换家庭号与个人号/公司号**，或希望发消息前在对话内收到本地超额预警提示，建议安装本插件。

## 安装与卸载（推荐一键命令）

已完成采集程序安装后，直接运行内置跨平台命令（自动适配 macOS、Linux 与 Windows）：

```sh
# 一键安装或升级（macOS / Linux 生成 pre-invocation.sh，Windows 生成 pre-invocation.cmd）
agy-fairshare install-plugin

# 一键卸载
agy-fairshare uninstall-plugin
```

建议在完成设备绑定后安装本插件与后台服务：

```sh
agy-fairshare enroll --hub "https://your-family.workers.dev" --code "ENROLL_CODE"
agy-fairshare install-plugin
agy-fairshare service install
```

### 可选：手动安装方式

如果希望从源码目录手动安装到 `~/.gemini/config/plugins/agy-fairshare`（Linux/macOS）：

```sh
mkdir -p ~/.gemini/config/plugins
cp -R plugin ~/.gemini/config/plugins/agy-fairshare
chmod +x ~/.gemini/config/plugins/agy-fairshare/hooks/pre-invocation.sh
```

手动安装时需确保 `agy-fairshare` 已在 `PATH` 中，或位于 `~/.local/bin/agy-fairshare`（Windows 默认在 `%LOCALAPPDATA%\agy-fairshare\bin\agy-fairshare.exe`）。使用 `agy-fairshare install-plugin` 会自动写入当前二进制的绝对路径，更稳妥。

## 插件结构

```text
plugin/
├── plugin.json              # 原生插件清单（name / version / description）
├── hooks.json               # PreInvocation hook 声明（timeout: 5s）
├── hooks/
│   └── pre-invocation.sh    # 定位 agy-fairshare 并转发 stdin 至 `agy-fairshare hook pre-invocation`
└── README.md
```

（通过 `agy-fairshare install-plugin` 安装时，Windows 会自动生成对应的 `hooks/pre-invocation.cmd` 并在 `hooks.json` 中指向它。）

## 核心功能

1. **Per-Turn 账号归属标记（`~/.agy-fairshare/state/turn-accounts.jsonl`）**：
   - 在每次轮次开始前记录当前本地登录账号与对应 `transcript.jsonl` 字节偏移量，仅在账号或 `gcp_tos` 状态发生变化（或日志被截断重置）时追加一行记录；落盘仅保存文件路径与邮箱的不可逆 SHA-256 摘要（`0600` 权限，自动压缩上限，不存明文邮箱或原始路径）。
   - 当同一个对话中混用了家庭账号与个人/GCP ToS 账号时，后台采集与 `backfill` 可精确按轮次区分归属，避免把个人用量误记入家庭配额。
2. **本地配额内联提醒（Quota Advisory）**：
   - 只读 Go 采集端在本地缓存的状态文件（如 `~/.agy-fairshare/state/quota-*.json` 或 `AGY_FAIRSHARE_STATE`）。
   - 仅当当前匹配家庭组状态为 `WARN_80`、`WARN_95`、`OVER_100` 或 `OVER_REPEAT` 时，返回 Antigravity 原生 `injectSteps` 提醒；正常（`OK`）或任何异常/缺失配置均静默返回 `{}` 并退出码 `0`，绝不阻塞对话。
