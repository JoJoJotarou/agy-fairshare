# 架构设计文档 / Architecture & Design Specification

## 1. 系统拓扑与安装形态

![架构数据流图](./assets/architecture-flow.svg)

`agy-fairshare` 面向 **2~6 人 × N 台电脑**（macOS / Windows / Linux / 远程 SSH），采用三组件架构：

1. **核心 Go 后台服务（每机必装）**：零 CGO 静态二进制 `agy-fairshare` 常驻后台（`<20MB` 内存），负责 4 端增量采集、T3 Code 自动发现、本地断点队列、账户验真校准，以及**原子写入本地状态快照 `~/.agy-fairshare/state.json`**（配置与 `hooks.json` 内保存绝对路径，支持 `AGY_FAIRSHARE_STATE` 环境变量覆盖）。v1 不引入有状态的 `cache_ttl_guard`，保持端侧极简可靠。
   - **什么是 `state.json`？**：后台服务从云端同步到本地的状态快照，可选插件 Hook 直接只读它，零网络延迟。
2. **可选 Antigravity Plugin（命名空间隔离）**：全局安装至 `~/.gemini/config/plugins/agy-fairshare/`（T3 实例安装至 `<instance_dir>/config/plugins/agy-fairshare/`），按原生插件规范将 `plugin.json` 与 `hooks.json` 置于插件根目录；仅在 `PreInvocation` 阶段（`<50ms`、`1s` 超时 Fail-Open）只读解析本地快照，通过 `metadata.user_markdown` 零 Token 渲染提示。
3. **Cloudflare Workers + D1 Hub 与内置 Web 看板（`GET /`）**：全组仅部署 1 份，承载 REST API、按目标用户隔离的分钟级 ETag 缓存、`AFTER INSERT` 原子防重触发器、精确 5h + 混合 7d 查询及 PC/手机 Web 看板（选型与 D1 Free 约束见 [ADR-0001](./adr/0001-serverless-cloudflare-d1.md)）。

---

## 2. 计量基准、可用模型正价与差分校准

![预扣回退与稳健终态记账对比](./assets/prededuct-reconcile.svg)

### 2.1 官方可用模型正价流水线与 Hub 权威归池
- **GitHub Actions 每日预处理（`models.dev` 仅抽取可用模型）**：由 GitHub Actions 每日仅从 `models.dev/api.json` 的 `allowed_providers`（当前 `["google", "anthropic"]`，`first_party_providers_only: true`）抽取 **Antigravity 实际可用模型** 标准正价（`gemini-4-neon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-4-argon`、`claude-opus-5-5`、`claude-sonnet-5-5`，含 `cache_write` 及模型存在时的完整长上下文阶梯价），产出紧凑 `<10KB` 的 [`resolved-prices.json`](../schema/json/model-prices.schema.json)（失败保留上一版，入库事件即冻结 `api_equiv_usd`）。
- **Hub 单一事实源匹配顺序**：
  端侧上报 [`UsageEvent`](../schema/json/usage-event.schema.json) 仅传原始 `model` 与 Token 计数（不含 `pool_id`）；Hub 严格按顺序求值：`ignored_models`（先豁免 `*BYOM*`）→ `overrides` → `effort_suffix_regex` 剥离推理后缀（不剥离 `-orchestrator`）→ `model_aliases`（`antigravity-default`、`gemini-pro-orchestrator-neon*`、`gemini-pro-orchestrator-argon*`、`gemini-pro-orchestrator*` → `google/gemini-4-carbon` 等）→ `resolved_prices` → 大小写不敏感 glob `pool_rules`（归入 **`gemini`** 或 **`3p`**）+ `default_fallback`（未命中池则告警 `unpriced`，不误归入 `gemini`）。
- **组内公平 vs 回本参考**：公平比对依据同池内的官方 `%`，等效 `$`（忽略活动/批处理折扣，保留标准 `cache_read` / `cache_write` 价）仅作非扣费订阅回本参考。

### 2.2 终态采集与全 4 端覆盖（含 T3 Code 自动发现）

| `client_app` | 适用端 | 日志与发现方式 |
| :--- | :--- | :--- |
| `antigravity-app` | Antigravity 2.0 桌面端 | 监听 `~/.gemini/antigravity/brain/` |
| `antigravity-ide` | Antigravity IDE（VS Code 系） | 监听 `~/.gemini/antigravity-ide/brain/` |
| `antigravity-cli` | `agy` CLI（建议 `≥ 1.5.22`） | 监听 `~/.gemini/antigravity-cli/brain/` |
| `t3-code` | T3 Code ACP 多账号实例 | **`t3_auto_discovery` 自动识别（4 步）**：读 `<t3_userdata>/settings.json` 的 `providerInstances` map 取 `driver=="antigravity" && enabled!==false`（含内置默认 `antigravity` 实例）并排除代理/API Key，算 `sha256(id)` 定位目录，按 `id_token_email` 内存 HMAC 核对家庭号（或切换实例名白名单） |

**采集硬规则**：
- 遍历 `.system_generated/logs/`，**仅精确读取 `transcript.jsonl`**（严格禁止通配 `*.jsonl`，不读 `transcript_full.jsonl` 与 `logs/chunks/`），通过 `(inode, size)` 处理文件截断/重写。
- 过滤 `source == "MODEL" && status == "DONE" && (input_tokens + cache_read_tokens + output_tokens) > 0`（自动跳过 0-Token `GENERIC` 步；当前 Antigravity `output_tokens` 已含推理时 `thinking_tokens` 恒为 `0`，绝不重复计费）。
- `event_id = SHA-256(root_fingerprint + '|' + conversation_id + '|' + step_index + '|' + step_type)`（`step_type` 取日志 `type` 字段，不含 `device_id`/`user_id`，重装设备不重复入账）。
- 上传的 [`UsageEvent`](../schema/json/usage-event.schema.json) 严格不含 `user_id`/`device_id`/`pool_id`，全部由 Hub 权威推导；单批异常数据通过 `rejected[]` 隔离，不毒死离线队列；D1 入库按每句 ≤ 5 行切分进 `db.batch()`，由 `trg_usage_events_after_insert` 原子更新 `usage_hourly` 与 `usage_daily_rollups`。

### 2.3 统一账户验真、T3 缓存优先校准与冷启动差分 EWMA
- 因实测 `agy usage --json` 不返回邮箱，CLI 与 T3 统一采用内存解析 `id_token_email` 计算群 HMAC 完成归属验真（或切 `statusline_only` / `instance_id_allowlist` 零触碰认证文件模式），验证通过后方可提交 [`CalibrationAnchorBatch`](../schema/json/calibration-anchor.schema.json)。
- **T3 缓存优先、CLI 兜底**：已验真 T3 实例优先只读新鲜 `~/.t3/caches/<instanceId>.json` 中的 `usageLimits`（零子进程，`source: "t3_limits_cache"`）；缓存缺失或过期时，再以 `HOME=<usage-home>` 调用 `agy usage --json`（`>= 1.5.22`，零复制凭证，`source: "agy_usage_cli"`）。
- 采用 [ADR-0007](./adr/0007-window-semantics-and-fairness-math.md) 定义的**冷启动直跳（快速收敛 AI Ultra 5x~20x）+ 30 分钟延迟精确差分 EWMA**（按 `observed_at` 配对同周期锚点、查精确 `usage_events` 区间 $\Delta\text{usd}$、稳态边界 `[0.7x, 1.3x]`），弃用 `429` 校准。

### 2.4 中途接入基线
按 `group_adopted_at`（全组）/ `member_joined_at`（成员）/ `device_enrolled_at`（设备）清晰分离口径，`backfill_mode` 锁定为 `none`；首次上线记下当前已耗 `pre_adoption_*_pct`，统一折算有效容量 $C^{\text{eff}} = C(1 - \text{baseline})$（5h 基线随 5h 刷新清零，7d 基线随周刷新清零）。

---

## 3. 公平算法与级别状态机（完整数学见 ADR-0007）

![5小时时间缓释公平曲线](./assets/fairness-5h-dynamic.svg)
![7天保底份额与尾期释放动画](./assets/fairness-7d-week-release.svg)

1. **激活触发式 5h / 7d 三态机（无人用时不计时）**：运行 `idle`（满额待机，`p_t=0`）→ `provisional_active`（全组首条请求激活并暂定 `+5h`/`+7d`）→ `calibrated_active`（官方 `reset_at` 精确锁定；到期回落 `idle`）。5h 消耗直查 `usage_events` 覆盖索引精确到秒，7d 走 `usage_hourly` + 首小时边界切片。
2. **5h 时间缓释 + 7d 耗尽重分配 + 加权注水守恒**：
   - 先扣除历史基线得有效容量 $C^{\text{eff}}$，并计算每个成员的有效 7d 剩余额度 $R_{7\text{d}, k}^{\text{eff}}$（尾期释放 `overflow_active == true` 时开放组内剩余 7d 总池）；
   - 本周 7d 已耗尽成员置 `member_7d_exhausted = true`、5h 新增预算 `$0`、`weekly_limit_reached` 且**不占任何 5h 离线保底**，仅在可分配集合 $E$ 内重归一化权重 $\hat{w}_i^{(E)}$（支持 $w_i \ge 0$ 与 `0` 休假暂停）；
   - 仅对离线成员保护**未用完且不超过其 7d 余量的 5h 剩余份额**；多活跃成员采用 **加权注水算法（Weighted Water-Filling）** 分配 $A_{\text{total}}$，即使有人先前独用超支也严格守恒 $\le 100\%$。
3. **7d 尾期释放与双窗合成**：前 6 天互保 $\hat{w}_i$，尾期开放剩余池；真实可用余量取 $\min(\text{rem}_{5\text{h}}, \text{rem}_{7\text{d}})$，明确排除跨周借用区与付费 AI Credits。
4. **级别与诊断字段**：由最大消耗比率触发 `L0_GREEN .. L4_RED`（依托 `member_pool_state` 持久化 `hysteresis_drop_pct` 降级迟滞与 `congestion_shift` 基线、可选 `opt_in_soft_gate`），突发流速（`burn_rate_anomaly`）与未归属原因（`unattributed_reason`）全部参数化定义。

---

## 4. 多渠道安全边界与 Web 认证

![隐私边界防火墙动画](./assets/privacy-boundary.svg)

- **全 4 端白名单与安全机制（详见 [PRIVACY.md](./PRIVACY.md) & [ADR-0006](./adr/0006-midstream-adoption-and-multi-account.md)）**：采用群密钥 `HMAC-SHA256`（密钥存 Worker Secret）；按对话首次出现锁定账号；无法验明归属的事件记入 `unverified_events_24h` 上报看板而不丢弃；支持企业微信、Server酱/PushPlus、飞书（可选签名）及 Telegram。
- **Web 认证与数据管理**：`invites.purpose` 严格隔离 `device_enroll` 与 `web_login`；D1 `web_sessions` 支撑专用登录链接、管理员口令及可选 Google OAuth（仅 `openid email` + PKCE/state/aud/verified 校验）；所有 Cookie 写接口强制 `Origin`/`Sec-Fetch-Site: same-origin` CSRF 校验；支持多管理员 Token 轮换与成员软删除（保留历史聚合）。
