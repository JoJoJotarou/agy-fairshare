# ADR-0003: 可用模型正价流水线、账户验真校准与终态日志采集

- **状态**: Accepted
- **日期**: 2026-12-06（2026-12-07 修订）

## 背景（Context）
1. Antigravity 日志实测使用带推理等级后缀的模型名（如 `gemini-4-neon-xhigh`、`claude-opus-5-5-medium`）及编排别名（`antigravity-default`、`gemini-pro-orchestrator`、`gemini-pro-orchestrator-neon`、`gemini-pro-orchestrator-argon`）；且 Workers Free 仅 10ms CPU，不应在线解析 `models.dev/api.json`，也无需收集 Antigravity 不可用模型的价格。
2. 实测本机 `transcript.jsonl`：字段为 `input_tokens`、`cache_read_tokens`、`output_tokens`、`model`、`step_index`、`type`（非 `step_type`）、`created_at`，无独立 `thinking_tokens` 字段；`GENERIC` 步的 `source` 也是 `MODEL`（靠 `tokens > 0` 过滤）；日志目录下还存在 `logs/chunks/transcript*/NNNN.jsonl` 分片。
3. 实测 `agy 1.5.25` 的 `agy usage --json` **不返回邮箱字段**，且 `agy` 无 `auth`/`whoami` 子命令；同时实测 T3 Code 的 `~/.t3/caches/<instanceId>.json` 已包含高精度浮点 `usageLimits`。
4. 非阻塞 `PreInvocation` Hook 在用户回车后触发，无法在发送前阻止当轮缓存重填；为保持 v1 客户端极简并聚焦公平配额与校准，经验 TTL 学习的 `cache_ttl_guard` 从 v1 移除（保留轻量无状态的 `cache_cliff` 诊断标记供看板排查）。

## 决策（Decision）
1. **预处理可用模型正价流水线 + Hub 单一事实源归池**：
   - GitHub Actions 每日仅从 `models.dev/api.json` 抽取官方一等提供商桶（`first_party_providers_only: true`、`allowed_providers: ["google", "anthropic"]`）中 **Antigravity 实际可用模型** 的标准正价（当前涵盖 `gemini-4-neon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-4-argon`、`claude-opus-5-5`、`claude-sonnet-5-5`，含 `cache_write` 及模型存在时的完整长上下文阶梯价 `input/output/cache_read/cache_write`），产出 `<10KB` 的 `resolved-prices.json`；
   - `effort_suffix_regex` 仅剥离推理/变体后缀（`-(extra-low|low|medium|high|xhigh|max|tiered|control|thinking|trial|n|r)$`，**不剥离 `-orchestrator`** 以免破坏 `gemini-pro-orchestrator*` 匹配）；`model_aliases` 按特例优先顺序映射（`antigravity-default` → `google/gemini-4-neon`，`gemini-pro-orchestrator-neon*` → `google/gemini-4-neon`，`gemini-pro-orchestrator-argon*` → `google/gemini-4-argon`，`gemini-pro-orchestrator*` → `google/gemini-4-carbon`，`claude-opus-5-5*` → `anthropic/claude-opus-5-5`，`claude-sonnet-5-5*` → `anthropic/claude-sonnet-5-5`）；
   - **Hub 权威归池**：客户端上传 [`UsageEvent`](../../schema/json/usage-event.schema.json) 仅携带原始 `model` 与 Token 计数（不含 `pool_id`）；Hub 按 `ignored_models`（先豁免 `*BYOM*`）→ `overrides` → 去后缀 + `model_aliases` → `resolved_prices` → `pool_rules`（大小写不敏感）+ `default_fallback` 唯一推导 `pool_id` 与冻结 `api_equiv_usd`。
   - 组内公平对比以同池官方 `%` 为准，等效 `$` 仅作非扣费订阅回本参考。
2. **日志解析硬规则（含 Phase 2 SQLite 备选路线）**：
   - 只精确匹配 `.system_generated/logs/transcript.jsonl`，明文禁止通配 `*.jsonl` 或扫描 `logs/chunks/`；采用 `(inode, size)` 检测截断或重写并复位游标；
   - 过滤条件：`source == "MODEL" && status == "DONE" && (input_tokens + cache_read_tokens + output_tokens) > 0`；支持可选 `cache_creation_tokens`（默认 `0`），并用 `min(output_tokens, thinking_tokens)` 约束防思考 Token 翻倍重复计算。Phase 2 可选保留 `conversations/<uuid>.db`（SQLite + protobuf）作为无 `transcript.jsonl` 场景备选路线。
3. **统一账户验真、T3 缓存优先校准与冷启动差分 EWMA**：
   - **要求 `agy >= 1.5.22`**；`agy usage --json` 精确结构为 `status=="SUCCESS"`、`command.name=="usage"`、`command.data.groups[].buckets[]`（`id` 为 `gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly`；`remaining_fraction` 为高精度浮点，换算 `remaining_pct = remaining_fraction * 100`；`reset_time` 缺失/`""`/`<= epoch 0` 归一化为 `null` 即 `idle` 态）；
   - **统一账号验真（因 `agy usage --json` 不输出邮箱）**：提交 [`CalibrationAnchorBatch`](../../schema/json/calibration-anchor.schema.json) 前，采集器须按配置模式完成归属核验（`account_email_verified: true`）：
     1. **`auto_id_token_email`（CLI 与 T3 统一默认）**：仅在内存中解析对应认证文件（CLI 为 `~/.gemini/antigravity-cli/antigravity-oauth-token`，T3 为 `<instance_dir>/antigravity-acp/antigravity-oauth-token` 或旧版 `acp_token.json`）中的 `id_token_email` 字段计算群密钥 HMAC，立即释放句柄，绝不读取/缓存/传输任何 Token；
     2. **零触碰认证文件模式**：CLI 可切 `statusline_only`，T3 可切 `instance_id_allowlist`。
   - **T3 缓存优先、CLI 兜底**：对已验真的 T3 家庭账号实例，优先只读 `~/.t3/caches/<instanceId>.json` 中新鲜的 `usageLimits`（零子进程，`source: "t3_limits_cache"`）；仅当缓存缺失或超过轮询周期过期且存在 `<instance_dir>/usage-home/` 时，以 `HOME=<usage-home>`、`USERPROFILE=<usage-home>`、`AGY_ACP_FORCE_FILE_STORAGE=1`、`AGY_CLI_DISABLE_AUTO_UPDATE=true`、`SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0`（清除代理/API Key 环境变量）兜底调用 `agy usage --json`（`source: "agy_usage_cli"`，零复制凭证）。
   - 采用 [ADR-0007](./0007-window-semantics-and-fairness-math.md) 定义的**冷启动直跳 + 30 分钟延迟差分 EWMA**（支持 AI Ultra 5x~20x 档位快速收敛），弃用 `429` 校准。
4. **v1 显式移除 `cache_ttl_guard`**：保持端侧守护进程与可选 Plugin 极简，不学习本地经验 TTL，不在 `PreInvocation` 做事后 `/compact` 提示。

## 后果（Consequences）
- **正面**：价格产物极小且 100% 对齐线上可用模型，新模型上线客户端零升级，T3 校准大多数时候零子进程开销，端侧逻辑显著精简。
- **约束**：Antigravity 新增可用模型时需通过 `model_price_update` Issue 更新 `model_aliases` 列表。
