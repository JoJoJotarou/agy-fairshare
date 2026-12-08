# Antigravity Fairshare 插件（`plugin/`）

这是一个原生 Antigravity 插件，通过 `PreInvocation` hook 在每次模型对话轮次发起前执行本地快速检查（`<50ms` 本地只读预算、`hooks.json` `timeout: 5` 秒、零网络请求、100% Fail-Open）。

## 插件结构

```text
plugin/
├── plugin.json              # 原生插件清单（name / version / description）
├── hooks.json               # PreInvocation hook 声明（./hooks/pre-invocation.sh，timeout: 5s）
├── hooks/
│   └── pre-invocation.sh    # 定位 agy-fairshare 并转发 stdin 至 `agy-fairshare hook pre-invocation`
└── README.md
```

## 核心功能

1. **Per-Turn 账号归属标记（`turn-accounts.jsonl`）**：
   - 在每次轮次开始前记录当前本地登录账号与当前 `transcript.jsonl` 字节偏移量，仅在账号或 `gcp_tos` 状态发生变化（或日志被截断重置）时追加一行记录；落盘仅保存路径与邮箱的不可逆 SHA-256 摘要（`0600` 权限，自动压缩上限，不存明文邮箱或原始路径）。
   - 当同一个对话中混用了家庭账号与个人/GCP ToS 账号时，后台采集与 `backfill` 可精确按轮次区分归属，避免把个人用量误记入家庭配额。
2. **本地配额内联提醒（Quota Advisory）**：
   - 只读 Go 采集端在本地缓存的状态文件（如 `state-cache-*.json` 或 `AGY_FAIRSHARE_STATE`）。
   - 仅当当前匹配家庭组状态为 `WARN_80`、`WARN_95`、`OVER_100` 或 `OVER_REPEAT` 时，返回 Antigravity 原生 `injectSteps` 提醒；正常（`OK`）或任何异常/缺失配置均静默返回 `{}` 并退出码 `0`，绝不阻塞对话。

## 安装方式

将 `plugin/` 目录复制到（或软链接至）Antigravity 插件目录：

```sh
mkdir -p ~/.gemini/config/plugins
cp -R plugin ~/.gemini/config/plugins/agy-fairshare
chmod +x ~/.gemini/config/plugins/agy-fairshare/hooks/pre-invocation.sh
```

确保 `agy-fairshare` 已安装到 `PATH` 中或位于 `~/.local/bin/agy-fairshare`。
