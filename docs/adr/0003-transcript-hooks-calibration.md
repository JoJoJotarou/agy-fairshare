# ADR-0003: 自动正价流水线、账户验真校准与已过期上下文提醒

- **状态**: Accepted
- **日期**: 2026-12-06

## 背景（Context）
1. Antigravity 日志实测使用带推理/环境后缀的模型名（如 `gemini-4-neon-xhigh`、`gemini-3.8-flash-n`、`claude-opus-5-5-high`），直接查上游 ID 无法命中；且 Workers Free 仅 10ms CPU，不适合在线解析 `models.dev/api.json` 原表。
2. 实测本机 `transcript.jsonl`：字段为 `input_tokens`、`cache_read_tokens`、`output_tokens`、`model`、`step_index`、`type`（而非 `step_type`）、`created_at`，无独立 `thinking_tokens` 字段；`GENERIC` 步的 `source` 也是 `MODEL`（靠 `tokens > 0` 过滤）；日志目录下还存在 `logs/chunks/transcript*/NNNN.jsonl` 分片。
3. 若只凭「未过期前提示 `/compact`」不仅无助于省钱，且 `PreInvocation` 会在同一回合内工具循环重复触发。

## 决策（Decision）
1. **预处理正价流水线（仅采信官方一等正价）+ 模型后缀与别名**：
   - GitHub Actions 每日仅从 `models.dev/api.json` 抽取官方一等提供商桶（`first_party_providers_only: true`、`allowed_providers: ["google", "anthropic", "openai"]`），天然隔离云转售/加价渠道且单位直接为 USD/1M tokens（`cost.input`、`cost.output`、`cost.cache_read`、`cost.cache_write`、`cost.tiers` / `context_over_200k`）；
   - 结合扩展的 `effort_suffix_regex`（剥离 `-(extra-low|low|medium|high|xhigh|max|tiered|control|thinking|agent|orchestrator|trial|n|r)$` 等后缀）、`model_aliases`（含 `gemini-pro-orchestrator*`、`gemini-3-flash-agent-*`、`claude-4-5-sonnet*` 等）及可选 `>200k` 阶梯/缓存写入单价，产出紧凑 `<30KB` 的 `resolved_prices` 供 Workers 拉取；
   - 严格按顺序求值：`ignored_models`（先豁免 `*BYOM*`）→ `overrides` → 去后缀 + `model_aliases` → `resolved_prices` → `pool_rules`（大小写不敏感 glob）+ `default_fallback`。未命中 `pool_rules` 触发 `unpriced` 告警，不盲目归入 `gemini`。事件入库即按当时单价冻结 `api_equiv_usd`。
   - 组内公平对比仍看同池 `%`，等效 `$` 仅作非扣费订阅回本参考。
2. **日志解析硬规则（含 Phase 2 SQLite 备选路线）**：
   - 只精确匹配 `.system_generated/logs/transcript.jsonl`，明文禁止通配 `*.jsonl` 或扫描 `logs/chunks/`；采用 `(inode, size)` 检测截断或重写并复位游标；
   - `GENERIC` 等零消耗步以 `source == "MODEL" && status == "DONE" && (input_tokens + cache_read_tokens + output_tokens) > 0` 过滤；支持可选 `cache_creation_tokens`（默认 `0`），并用 `min(output_tokens, thinking_tokens)` 约束防思考 Token 翻倍重复计算。Phase 2 可选保留 `conversations/<uuid>.db`（SQLite + protobuf）作为无 `transcript.jsonl` 场景备选路线。
3. **账户验真探针、T3 `usage-home` 零复制隔离与高精度差分 EWMA**：
   - **要求 `agy >= 1.5.22`**（首个内置 `usage --json` 的版本）；`agy usage --json` 精确结构为 `status=="SUCCESS"`、`command.name=="usage"`、`command.data.groups[].buckets[]`（`id` 为 `gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly`；`remaining_fraction` 为高精度浮点，换算 `remaining_pct = remaining_fraction * 100`；`reset_time` 为 `""` 或 `<= epoch 0` 时归一化为 `null` 即 `idle` 态）。
   - **T3 Code 零复制隔离探针**：由于 `agy usage` 只读 `$HOME/.gemini/antigravity-cli/antigravity-oauth-token` 而忽略 `GEMINI_HOME` 与 `--gemini-dir`，当 T3 实例已授权 `usageAccess` 生成 `<instance_dir>/usage-home/` 时，采集器可直接以 `HOME=<usage-home>`、`USERPROFILE=<usage-home>`、`AGY_ACP_FORCE_FILE_STORAGE=1`、`AGY_CLI_DISABLE_AUTO_UPDATE=true`、`SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0`（并清除代理/API Key 环境变量）直接调用，**零额外复制凭证**；同时支持只读参考 `~/.t3/caches/<instanceId>.json` 中的 `usageLimits`。
   - 所有探针在提交 [`CalibrationAnchorBatch`](../../schema/json/calibration-anchor.schema.json) 前**必须验证探针所测账号匹配 `family_email_hmacs`**（`account_email_verified: true`）；仅支持 `agy_usage_cli` 与管理员专属 `admin_override`（移除 `429` 校准）；采用 30 分钟延迟差分 EWMA（因实测返回高精度浮点百分比，默认最小步差下调至 `3.0%`；详见 [ADR-0007](./0007-window-semantics-and-fairness-math.md)）。
4. **已过期上下文重算提醒（`post_expiry_reprefill_warning`）**：
   - 仅当同模型长会话（`>= 50k` 且忽略 `auto` 模型）**已超过本机统计的经验 TTL** 时，只在用户回合首步（`invocationNum == 1`）提示当前重填缓存的预估 `$` 代价并建议 `/compact` 或新开会话；正常切模型摘要不误报。

## 后果（Consequences）
- **正面**：Workers CPU 安全达标，模型名精准落池，校准不再受工作号或 RPM 限流干扰。
- **约束**：新模型未命中 `pool_rules` 时需通过 `model_price_update` Issue 补充映射。
