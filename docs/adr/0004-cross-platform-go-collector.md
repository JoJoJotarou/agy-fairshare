# ADR-0004: 运行形态——核心 Go 后台服务与可选 agy Plugin

- **状态**: Accepted
- **日期**: 2026-12-06（2026-12-07 修订）

## 背景（Context）
Antigravity Plugin Hook 是对话轮次触发的短生命周期进程，无法维持断点队列、定时探针调度及 T3 Code 目录扫描。同时，由于 T3 Code 会重写隔离实例的 `env.HOME`，Hook 若在命令行写 `~` 会误读 `<instance_dir>/.agy-fairshare/state.json`。

## 决策（Decision）
采用 **「Go 后台服务 + 可选 Antigravity Plugin + Cloudflare 内置 Web 看板」** 架构：
1. **核心 Go 服务（`agy-fairshare`）**：零 CGO 静态编译（`<20MB` 内存），负责 4 端增量监听（含 T3 Code 自动发现）、账号过滤、本地断点队列、校准探针与原子状态写入（`tmp + rename` 临时文件原子替换，含 Windows 文件锁退避重试）。v1 不包含 `cache_ttl_guard` 状态机，保持端侧极简。
2. **绝对路径状态快照 + 环境变量覆盖**：`device-config.json` 与 `hooks.json` 在 `enroll`/安装插件时必须展开为**绝对路径 `state_cache_path`**（禁用 `~`），同时支持 `AGY_FAIRSHARE_STATE` 环境变量覆盖，确保 T3 Code 重写 `HOME` 时 Hook 依然读取同一份快照。
3. **可选 Plugin 安装路径与 Hook SLA**：
   - 全局安装至 `~/.gemini/config/plugins/agy-fairshare/`；T3 Code 隔离实例安装至 `<instance_dir>/config/plugins/agy-fairshare/`；
   - 按 Antigravity 原生插件规范，须将 `plugin.json` 与 `hooks.json` **直接放在插件根目录**（`<plugin_dir>/hooks.json`）；
   - `PreInvocation` Hook 每次对话拉起进程，目标延迟 **`<50ms`、默认 `1s` 超时 Fail-Open**，仅读取本地快照通过 `metadata.user_markdown` 零 Token 渲染多语言团队配额卡片（或执行用户自选的 `opt_in_soft_gate`）。
4. **内置 Web 看板（`GET /`）**：Workers 同域名托管 PC/手机看板与管理员控制台。

## 后果（Consequences）
- **正面**：SSH 无头环境、T3 隔离实例与桌面环境行为完全一致，插件部署路径完全符合 Antigravity 原生插件规范。
- **约束**：不安装可选 Plugin 时仅缺少对话内卡片，采集、Web 看板和群通知不受影响。
