# ADR-0003: 双轨美元计费（含 Carbon 3× 倍率）、日志采集与水位复用

- **状态**: Accepted（v2 极简重构）
- **日期**: 2026-12-07

## 背景
1. Antigravity 本地日志只记模型名和 Token 数，不记金额；且 2026 年 12 月多方实测表明，`gemini-4-carbon` 除了 API 正价恢复为 `$4/$20` 外，在 Antigravity 订阅池内还存在 **`3×` 隐藏扣额倍率**（而 `neon`/`hydrogen` 保持 `1×`）。如果只按公开 API 标价算公平占比，用 Carbon 的成员会被低估 3 倍。
2. 实测本机 `~/.t3/caches/<instanceId>.json` 已经缓存了 T3 Code 调用 `agy usage --json` 得到的 **15 位浮点精度** `usedPercent` 和 `resetsAt`，直接复用即可省去绝大多数子进程调用。
3. 家庭组经常在周中才装工具，需要一种安全的手动历史补报方式，但绝不能默认盲目回扫旧日志把个人号历史混进来。

## 决策
1. **双轨美元计费（砍掉每日价格爬虫，改内置 6 模型正价表 + 管理员可编辑）**：
   - Hub 内置 6 个 Antigravity 实际可用模型（`gemini-4-neon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-4-argon`、`claude-opus-5-5`、`claude-sonnet-5-5`）最新公开 API 正价与别名规则，管理员可在后台随时修改单价与倍率（也支持按需一键拉取最新 `models.dev` 参考价）。
   - 入库时由 Hub 权威推导 `pool_id`（`gemini` / `3p`；跳过 `*BYOM*`），同时冻结两列金额：
     - **`api_usd`**：按公开 API 标价估算的实际用量金额（`$`）；
     - **`quota_usd = api_usd × quota_multiplier`**：折算后的计额金额（`gemini-4-carbon` 默认 `3.0`，其它默认 `1.0`），用于公平占比与双窗分配。
   - 未知新模型按保守兜底价（`$2/$10/$0.10/$2`，倍率 `1.0`）入账，同时置 `is_unpriced = 1` 在看板显式提示，绝不静默丢弃。
2. **终态日志采集与防漏采**：
   - 精确匹配 `.system_generated/logs/transcript.jsonl`（绝不扫 `transcript_full.jsonl` 与 `logs/chunks/`），只报 `source == "MODEL" && status == "DONE" && tokens > 0`；
   - `fsnotify` 配每 **5~10 秒** 轻量目录兜底扫，彻底解决 macOS/Linux 非递归监听漏掉 `/swarm` 多子代理新建目录的问题；
   - `event_id = SHA-256(root_fingerprint|conversation_id|step_index|step_type)`，重装设备或重复上报均幂等不双记；所有时间统一按 `RFC3339Nano → .UTC()` 转换，禁止截取字符串。
3. **官方水位快照：账号核验门禁 + T3 缓存优先、CLI 兜底**：
   - **强制账号归属核验**：无论是读取 T3 本地缓存（`~/.t3/caches/<instanceId>.json`）还是执行 `agy usage --json`，提交 `POST /v1/anchor` 前**必须**先核对采样实例/CLI 当前登录账号命中本地 `family_emails`（或显式 T3 `include_instance_ids`），核验通过方置 `account_verified: true` 上报；归属未知或属于个人/公司号时一律跳过，绝不污染全组水位与满池容量 `C`。
   - T3 Code 命中家庭账号的实例监听 `~/.t3/caches/<instanceId>.json` 变更即上报（节流 `≥2 分钟`，零子进程）；
   - 没装 T3 或缓存已过期时，自动用 `agy usage --json`（T3 实例通过 `HOME=<usage-home>` 零复制凭证调用）兜底：常态 **15 分钟**、低水位 `<20%` 时 **5 分钟**，且全组 **10 分钟内** 已有其他设备报过则本机跳过，防多机探针风暴。
4. **手动历史补报（`agy-fairshare backfill`）**：
   - 默认首次安装将已有日志游标置到文件末尾，不回扫旧历史；普通实时上传和休眠恢复上传一律发送 `is_backfill: false`。
   - 当成员明确知道从某时刻起一直用的是家庭号，可手动运行 `agy-fairshare backfill --since <含时区时间> [--dry-run]` 补报 `retention_days`（默认 30 天，配置范围 7~90 天）以内的记录；请求带 `is_backfill: true`，幂等入账并同步推进告警基线，不触发历史告警轰炸。
