# ADR-0004: 跨平台 Go 单文件采集端与可选原生 Plugin

- **状态**: Accepted（v2 极简重构）
- **日期**: 2026-12-07

## 背景
成员设备覆盖 macOS、Windows、Linux 和远程 SSH 服务器，且很多人并不想为了一个记账工具额外装 Node.js 22 或 Python。此外，电脑随时可能合盖休眠，T3 Code 会改写隔离实例的 `HOME` 环境变量，可选的对话内插件又要求 `<50ms` 启动且永不阻塞对话。

## 决策
1. **核心 Go 后台服务（`agy-fairshare`，`CGO_ENABLED=0` 静态单二进制）**：
   - 零外部依赖、常驻内存 `<20MB`，提供统一子命令：`run`、`enroll`、`status`、`backfill`、`install-plugin`、`hook pre-invocation`。
   - **停 2 秒防抖上报 + 休眠断网不丢单**：模型结束一轮后停 `2 秒` 没有新步即开始发送（连续高频时每 `15 秒` 批量发），避免刚用完合盖来不及传；同时本地持久化每个日志文件的 `(inode, byte_offset)` 游标与 `queue.jsonl` 离线队列，下次开盖联网后约 5 秒开始尝试按原始 `event_ts` 自动补传。
   - **防打爆免费层熔断**：设备被管理员吊销收到 `401/403` 后立刻停止轮询并在本地 `state.json` 标记失效；网络或 `5xx` 错误采用指数退避 + 随机抖动（上限 `15 分钟`），绝不死循环刷爆 Workers 每日 10 万次免费请求额度。
   - **绝对路径状态快照**：每 `60 秒`（及刚上报后）带 ETag 拉取 `/v1/state`，用临时文件 + 原子 `rename`（含 Windows 文件锁退避重试）写入绝对路径 `state_cache_path`（禁写 `~`，支持 `AGY_FAIRSHARE_STATE` 环境变量覆盖）。
2. **可选 Antigravity 原生 Plugin**：
   - 全局装在 `~/.gemini/config/plugins/agy-fairshare/`，T3 隔离实例装在 `<instance_dir>/config/plugins/agy-fairshare/`，`plugin.json` 与 `hooks.json` 置于插件根目录。
   - `PreInvocation` Hook 直接调用同一个 Go 二进制的 `agy-fairshare hook pre-invocation` 子命令（纯本地快速读取 `<50ms`，`hooks.json` 配置 `5s` 超时且由宿主 Fail-Open 放行），只读 `state.json` 通过非阻断的原生 `injectSteps[].errorMessage` 在 App/IDE 对话中直接展开零 Token 配额提醒（不设 `terminationBehavior` 绝不中断回复；同时规避 Antigravity 2.38.0 `ScrubInternalFields` 对 `metadata` 字典的上游 panic 以及裸 `systemMessage` 被折叠隐藏的问题；CLI 端自动跳过以免影响 `-p` 退出码），并在本地 `turn-accounts.jsonl` 记录 SHA-256 脱敏的逐轮账号书签。单账号使用时可不装插件；但在同一对话窗口反复切换家庭号/个人号时，安装插件是实现精确逐轮防串账的关键能力。
