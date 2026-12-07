# 架构设计文档 / Architecture & Design Specification

## 1. 系统拓扑与安装形态

![架构数据流图](./assets/architecture-flow.svg)

`agy-fairshare` 面向 **2~6 人 × N 台电脑**（macOS / Windows / Linux / 远程 SSH），采用三组件架构：

1. **核心 Go 后台服务（每机必装）**：零 CGO 静态二进制 `agy-fairshare` 常驻后台（`<20MB` 内存），负责 4 端增量采集、T3 Code 自动发现、本地断点队列，以及**原子写入本地状态快照 `~/.agy-fairshare/state.json`**（配置与 `hooks.json` 内保存绝对路径，支持 `AGY_FAIRSHARE_STATE` 环境变量覆盖）。
   - **什么是 `state.json`？**：后台服务从云端同步到本地的状态快照，可选插件 Hook 直接读取它，零网络延迟。
2. **可选 Antigravity Plugin（命名空间隔离）**：安装至 `~/.gemini/config/plugins/agy-fairshare/`（或 T3 实例目录），只在对话 `PreInvocation` 阶段（`<50ms`、`1s` 超时 Fail-Open）只读解析本地快照，通过 `metadata.user_markdown` 零 Token 渲染提示。
3. **Cloudflare Workers + D1 Hub 与内置 Web 看板（`GET /`）**：全组仅部署 1 份，承载 REST API、分钟级 ETag 缓存、`usage_hourly` 预聚合及 PC/手机 Web 看板（选型依据见 [ADR-0001](./adr/0001-serverless-cloudflare-d1.md)）。

---

## 2. 计量基准、预处理正价与差分校准

![预扣回退与稳健终态记账对比](./assets/prededuct-reconcile.svg)

### 2.1 官方标准 API 正价自动同步流水线
- **GitHub Actions 每日预处理（`models.dev` 官方一等单源）**：避免 Workers Free 10ms CPU 解析完整 `models.dev/api.json`，由 GitHub Actions 每日仅抽取 `allowed_providers`（`["google", "anthropic", "openai"]`，`first_party_providers_only: true`）标准正价（含 `cost.tiers` / `cache_write`），产出紧凑 `<30KB` 的 [`resolved-prices.json`](../schema/json/model-prices.schema.json)（失败保留上一版，入库事件即冻结 `api_equiv_usd`）。
- **模型匹配顺序与阶梯单价**：
  `ignored_models`（先豁免 `*BYOM*`）→ `overrides` → `effort_suffix_regex` 剥离推理/环境后缀（`-high` / `-n` / `-agent` / `-orchestrator` 等）→ `model_aliases` → `resolved_prices`（支持 `>200k` 长上下文输入及可选缓存写入阶梯价）→ 大小写不敏感 glob `pool_rules`（归入 **`gemini`** 或 **`3p`**）+ `default_fallback`（仅兜底单价，未命中池则告警 `unpriced`，不误归入 `gemini`）。
- **组内公平 vs 回本参考**：公平比对依据同池内的官方 `%`，等效 `$`（忽略活动/批处理折扣，保留标准 `cache_read` 价）仅作非扣费订阅回本参考。

### 2.2 终态采集与全 4 端覆盖（含 T3 Code 自动发现）

| `client_app` | 适用端 | 日志与发现方式 |
| :--- | :--- | :--- |
| `antigravity-app` | Antigravity 2.0 桌面端 | 监听 `~/.gemini/antigravity/brain/` |
| `antigravity-ide` | Antigravity IDE（VS Code 系） | 监听 `~/.gemini/antigravity-ide/brain/` |
| `antigravity-cli` | `agy` CLI（建议 `≥ 1.5.22`） | 监听 `~/.gemini/antigravity-cli/brain/` |
| `t3-code` | T3 Code ACP 多账号实例 | **`t3_auto_discovery` 自动识别（4 步）**：读 `<t3_userdata>/settings.json` 取 `driver=="antigravity"` 实例并排除代理，算 `sha256(id)` 定位目录，按 `id_token_email` 内存 HMAC 核对家庭号（或切换实例名白名单） |

**采集硬规则**：
- 遍历 `.system_generated/logs/`，**仅精确读取 `transcript.jsonl`**（严格禁止通配 `*.jsonl`，不读 `transcript_full.jsonl` 与 `logs/chunks/`），通过 `(inode, size)` 处理文件截断/重写。
- 过滤 `source == "MODEL" && status == "DONE" && (input_tokens + cache_read_tokens + output_tokens) > 0`（自动跳过 0-Token `GENERIC` 步；当前 Antigravity `output_tokens` 已含推理时 `thinking_tokens` 恒为 `0`，绝不重复计费）。
- `event_id = SHA-256(root_fingerprint + '|' + conversation_id + '|' + step_index + '|' + step_type)`（`step_type` 取日志 `type` 字段，不含 `device_id`/`user_id`，重装设备不重复入账）。
- 上传的 [`UsageEvent`](../schema/json/usage-event.schema.json) 严格不含 `user_id`/`device_id`，全部由 Hub 从 `DeviceBearerAuth` 反推；单批异常数据通过 `rejected[]` 隔离，不毒死离线队列。

### 2.3 账户验真探针、T3 `usage-home` 零复制隔离与高精度差分 EWMA
- 每个启用探针的 `watch_root` 配置显式 `calibration_probe`（`require_account_match: true`）：运行前先核对探针当前邮箱命中 `family_email_hmacs`，否则拒绝提交；针对 T3 Code 授权了 `usageAccess` 且已生成 `<instance_dir>/usage-home/` 的实例，直接以 `HOME=<usage-home>` 调用 `agy usage --json`（零复制凭证，且支持参考 `~/.t3/caches/<instanceId>.json`），批量提交 [`CalibrationAnchorBatch`](../schema/json/calibration-anchor.schema.json)。
- 采用 [ADR-0007](./adr/0007-window-semantics-and-fairness-math.md) 定义的**延迟 30 分钟浮点差分 EWMA**（`remaining_fraction` 高精度浮点允许 `ewma_min_delta_pct = 3.0%`、全组无运行中会话、原子 SQL 更新、`stability_guarded` 边界 `[0.7x, 1.3x]`），弃用 `429` 校准。

### 2.4 中途接入基线
按 `group_adopted_at`（全组）/ `member_joined_at`（成员）/ `device_enrolled_at`（设备）清晰分离口径，`backfill_mode` 锁定为 `none`；首次上线记下当前已耗 `pre_adoption_baseline_pct`（5h 基线随 5h 刷新清零，7d 基线随周刷新清零）。

---

## 3. 公平算法与级别状态机（完整数学见 ADR-0007）

![5小时时间缓释公平曲线](./assets/fairness-5h-dynamic.svg)
![7天保底份额与尾期释放动画](./assets/fairness-7d-week-release.svg)

1. **激活触发式 5h 状态机（无人用时不计时）**：5h 周期运行 `idle`（满额待机，`p_t=0`）→ `provisional_active`（全组首条请求激活并暂定 `+5h`）→ `calibrated_active`（官方 `reset_at` 锁定；到期回到 `idle` 等待下次请求激活），由 `usage_hourly` 聚合保证低 D1 行读。
2. **5h 时间缓释 + 7d 耗尽重分配**：
   - 先过滤掉**本周 7d 已耗尽成员**（置 `member_7d_exhausted = true`、5h 新增预算 `$0`、`weekly_limit_reached` 且**不占任何 5h 离线保底**），仅在仍有本周额度的成员间重归一化权重 $\hat{w}_i^{(E)}$（支持 $w_i \ge 0$ 与 `0` 休假暂停）；
   - 仅对离线成员保护**未用完的 5h 剩余份额**且受其本周 7d 剩余额度双重封顶；多成员活跃时按归一化活跃权重平滑收敛。
3. **7d 尾期释放与双窗合成**：前 6 天互保 $\hat{w}_i$，尾期开放预计剩余池；真实可用余量取 $\min(\text{rem}_{5\text{h}}, \text{rem}_{7\text{d}})$，明确排除跨周借用区与付费 AI Credits。
4. **级别与诊断字段**：由最大消耗比率触发 `L0_GREEN .. L4_RED`（带 `hysteresis_drop_pct` 迟滞、可选 `opt_in_soft_gate`），突发流速（`burn_rate_anomaly`）、并发上限骤降（`congestion_shift`）与未归属原因（`unattributed_reason`）全部参数化定义。

---

## 4. 已过期长上下文提醒与多渠道安全边界

![隐私边界防火墙动画](./assets/privacy-boundary.svg)

- **已过期重填提醒（`post_expiry_reprefill_warning`）**：跳过 `auto` 模型，仅在回合首步（`invocationNum == 1`）且同模型长上下文（`>= 50k`）**已超经验 TTL** 时提示重填预估美元代价与 `/compact` / 新会话建议；正常切模型压缩不误报。
- **全 4 端白名单与安全机制（详见 [PRIVACY.md](./PRIVACY.md) & [ADR-0006](./adr/0006-midstream-adoption-and-multi-account.md)）**：采用群密钥 `HMAC-SHA256`；按对话首次出现锁定账号；无法验明归属的事件记入 `unverified_events_24h` 上报看板而不丢弃；支持企业微信、Server酱/PushPlus、飞书（可选签名）及 Telegram。
- **Web 认证与数据管理**：D1 `web_sessions` 支撑口令/邀请链接及可选 Google OAuth（仅 `openid email` + PKCE/state/aud/verified 校验）；支持多管理员 Token 轮换与成员软删除（保留历史聚合）。
