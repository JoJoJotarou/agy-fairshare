# ADR-0007: 激活触发式 5h 周期、7d 耗尽重分配与数学规范

- **状态**: Accepted
- **日期**: 2026-12-06

## 背景（Context）
1. **5 小时窗口是「请求激活触发（Activation-Triggered）」，没人用时不开始计时**：如果在周期过期后一直无人发起请求（例如 `10:00` 到期、直到 `14:30` 才有人用），简单按固定每 5 小时网格推算会让系统误判当前已到 `14:30`（`p_t = 0.90` 尾期）；真实 5h 计时从 `14:30` 首条请求才开始（`p_t = 0.0`）。
2. **家庭成员本周 7d 额度已经用完，但新的 5h 周期不断刷新**：若系统在新的 5h 周期里仍为「本周额度已经归零」的成员预留保底或分摊份额，余下仍有本周额度的家人会被白白限流、全池剩余额度被浪费。

本 ADR 定义完整且可直接编码实现的离散状态机、重归一化分配公式与差分标定逻辑。

## 决策（Decision）

### 1. 激活触发式 5h 状态机（与 7d 周期起止语义）
每个配额池（`gemini` / `3p`）的 5h 周期严格运行在三态机下（持久化于 D1 `model_pools.window_5h_state`）：

1. **`idle`（满额待机，不开始计时）**：
   - 触发进入：到达上一次 `reset_at`（`now >= reset_at`）且之后全组尚无新消耗事件，或 `agy usage --json` 返回 `remaining_fraction == 1.0` 且 `reset_time` 缺失/`""`/`<= epoch 0`（统一归一化为 `reported_reset_at = null`，与 T3 Code 0.1.14 判定逻辑一致）。
   - 状态取值：`window_start = null`、`reset_at = null`、时间进度 $p_t = 0.0$、该池 5h 消耗清零、`pre_adoption_5h_pct = 0.0`。**只要没人发请求，时钟永不推进。**（已通过本机新启 3p 池实测证实：首次使用前计时未锁，发出第一条 Opus 请求瞬间 `3p-5h (+5h)` 与 `3p-weekly (+7d)` 同步锁定到该秒。）
2. **`provisional_active`（全组首条请求激活）**：
   - 触发转移：当处于 `idle` 状态时，组内任意成员设备上浮全组第一条终态消耗事件（时间戳 `first_event_ts`）。
   - 状态取值：`pool_5h_started_at = window_start = first_event_ts`、`reset_at = first_event_ts + 5h`（暂定 5 小时，待官方探针校准）、$p_t = \text{clamp}\left(\frac{\text{now} - \text{window\_start}}{18000\text{s}}, 0, 1\right)$、`calibration_confidence = "medium"`。此时即刻从 $p_t = 0.0$ 进入前 2 小时保底期。
3. **`calibrated_active`（官方精确锁定）**：
   - 触发转移：任意账户验真的 `agy usage --json` 返回有效的未来重置时间 `reported_reset_at > now`。
   - 状态取值：`reset_at = reported_reset_at`、`window_start = reset_at - 5h`（按官方锚点倒推真实起点）、`calibration_confidence = "high"`；一旦到达 `now >= reset_at`，立即回落至 **`idle`** 待机，直到下一轮真实请求再重新激活。

*(7d 周期同理：`reported_reset_at > now` 时 `window_start = reset_at - 604800s`，`pre_adoption_7d_pct` 仅在周重置后清零；若 7d 已过期且暂无新事件，标记待机，收到首条请求即待校准开启新周。)*

### 2. 本周 7d 耗尽处理、活跃判定与 5h 精确分配公式

#### 2.1 本周 7d 剩余预算过滤（禁止为本周耗尽成员锁死 5h 份额）
对每个已启用成员 $k$（`status == 'active'` 且 `share_weight > 0`），先计算其在当前 7d 周期（未进入尾期释放 `overflow_active == false` 时）距离个人 7d 保底线的**本周剩余额度**：
- 组内全局归一化基础权重：$\hat{w}_k = \frac{w_k}{\sum_{m \in \text{ActiveMembers}} w_m}$
- 成员 $k$ 本周剩余可安全额度：$R_{7\text{d}, k} = \max\left(0,\ \hat{w}_k \cdot C_{7\text{d}} \cdot (1 - \text{baseline}_{7\text{d}}) - \text{usd}_{7\text{d}, k}\right)$
- 据此将成员动态分为两组：
  - **本周尚有额度成员** $E = \{k : R_{7\text{d}, k} > 0 \text{ 或已进入 } \text{overflow\_active} == \text{true}\}$
  - **本周 7d 已耗尽成员** $X = \text{ActiveMembers} \setminus E$

**本周已耗尽成员 ($k \in X$) 在新 5h 周期内的行为**：
1. 状态标记 `member_7d_exhausted = true`、`user_budget_usd_5h = 0`（允许新增可用预算为 `$0`）、`level = L4_RED`、`advisory_code = "weekly_limit_reached"`；
2. **绝不为其预留或锁定任何 5h 离线保底份额**；
3. 若该成员无视软提示仍在 5h 周期内产生了物理消耗 $u_k$，该物理耗额计入 $U_X = \sum_{k \in X} u_k$，确保其余成员看到的池余量真实反映物理上限。

#### 2.2 针对可分配成员 ($E$) 重归一化权重与 5h 上限
仅在 $E$ 集合内部重新归一化权重：
$$\hat{w}_k^{(E)} = \frac{w_k}{\sum_{m \in E} w_m} \qquad (\forall k \in E)$$
- **活跃判定与迟滞**：成员 $i \in E$ 过去 `active_window_minutes`（默认 45 分钟）内至少上报 1 条非零消耗事件即为活跃 $\text{Act}_E$（仅心跳不算）；离开后保持 `active_hysteresis_minutes`（默认 10 分钟）缓冲再进入离线 $\text{Off}_E$。
- **时间缓释预留系数 $r(p_t)$**（直接绑定 `group-config` 的 `fairness` 参数）：
  令 $g = \text{window\_5h\_grace\_ratio}\ (0.40)$，$t_{\text{tail}} = \text{window\_5h\_tail\_ratio}\ (0.90)$，$r_{\max} = 1 - \text{window\_5h\_early\_flex\_ratio}\ (0.85)$，$r_{\min} = \text{window\_5h\_min\_reserve\_ratio}\ (0.20)$：
  $$r(p_t) = \begin{cases} r_{\max}, & p_t \le g \\ r_{\max} - \frac{p_t - g}{t_{\text{tail}} - g}(r_{\max} - r_{\min}), & g < p_t < t_{\text{tail}} \\ r_{\min}, & p_t \ge t_{\text{tail}} \end{cases}$$
- **双重封顶的离线保底（不重复保护已用 5h 份额，也不超过其本周 7d 剩余额度）**：
  对于每个离线的 7d 有效成员 $j \in \text{Off}_E$，其在本 5h 周期至多需要被保护的份额为：
  $$d_j = \min\left(\max\left(0,\ \hat{w}_j^{(E)} - u_j\right),\ \frac{R_{7\text{d}, j}}{C_{5\text{h}}}\right), \qquad R_{\text{off}} = r(p_t) \sum_{j \in \text{Off}_E} d_j$$
  可分配活跃空间 $A_{\text{total}} = \max(0,\ 1 - U_X - U_{\text{off}, E} - R_{\text{off}})$（当 $\text{Act}_E$ 为空时以当前查询者 $i \in E$ 构成 $\text{Act}_E'$）；成员 $i \in E$ 的最终 5h 美元上限同时受个人本周 7d 剩余额度约束：
  $$\text{cap}_{5\text{h}, i} = \max\left(u_i,\ \min\left(1,\ \frac{\hat{w}_i^{(E)}}{\sum_{a \in \text{Act}_E'} \hat{w}_a^{(E)}} \cdot A_{\text{total}}\right)\right)$$
  $$\text{user\_budget\_usd}_{5\text{h}, i} = \min\left(\text{cap}_{5\text{h}, i} \cdot C_{5\text{h}} \cdot (1 - \text{baseline}_{5\text{h}}),\ \text{usd}_{5\text{h}, i} + R_{7\text{d}, i}\right)$$

> **典型算例验证（3 人均等权重，$C_{5\text{h}}=\$15$，$r(0)=0.85$）**：
> - **场景 A（Bob 周三耗尽 7d 额度，周四开启新 5h 周期）**：Bob 进入 $X$（5h 预算 `$0`，`weekly_limit_reached`，保留份额 `0`）。仅余 $E = \{\text{Alice}, \text{Carol}\}$，权重重归一化为各 `50%`；若 Alice 在 5h 首小时独用，她可用 `1 - 0.85 × 0.50 = 57.5%`（为 Carol 留 `42.5%`），两人同时活跃则平分 `50% / 50%`。
> - **场景 B（Bob 与 Carol 均已耗尽 7d）**：$E = \{\text{Alice}\}$，Alice 在新的 5h 周期独享最高 `100%`（上限仍受自身 7d 剩余 $R_{7\text{d}, \text{Alice}}$ 封顶）。
> - **场景 C（Carol 仅剩 `$1.50` 周额度且离线）**：只为 Carol 预留 `0.85 × $1.50 = $1.28`，绝不锁死按 `50%` 算出的 `$6.38`。
> - **场景 D（全员进入 `overflow_active == false` 下的 7d 耗尽）**：$E = \emptyset$，全员显示 `weekly_limit_reached`（`L4_RED`），静待下次 7d 重置或进入尾期释放。
> - **基线算例（3 人均本周可用，Alice/Bob 活跃，Carol 离线未用，$p_t=0.62 \implies r=0.564$）**：$R_{\text{off}} = 0.564 \times 1/3 = 0.188$，$A_{\text{total}} = 0.812$，Alice 占活跃 `0.5` $\implies \text{cap} = 0.406 \implies \$15 \times 0.406 = \$6.09$。

### 3. 7 天周尾期释放、`min(5h, 7d)` 与级别状态机
- **7d 周尾期释放**：前 6 天互保 $\hat{w}_i$；距周 `reset_at` 不足 `week_tail_release_hours`（默认 24h）进入 `overflow_active = true`，所有 `status == 'active'` 成员重新开放使用组内剩余周余量。
- **双窗合成与级别状态机**：
  - 真实可用余量取 $\text{effective\_rem\_usd}_i = \min(\text{rem}_{5\text{h}, i},\ \text{rem}_{7\text{d}, i})$；主占用比率取 $\max(\text{user\_budget\_pct}_{5\text{h}, i},\ \text{user\_budget\_pct}_{7\text{d}, i})$；
  - 等级阈值：`L0_GREEN`（`< 60%`）· `L1_BLUE`（`60% ~ 80%`）· `L2_YELLOW`（`80% ~ 95%`）· `L3_ORANGE`（`95% ~ 100%`）· `L4_RED`（`>= 100%` 或 `member_7d_exhausted == true` 或 `opt_in_soft_gate` 触发）；降级须跨越 `hysteresis_drop_pct`（默认 10%）；
  - **突发与拥挤诊断**：10m 消费占 $C_{5\text{h}}$ 超 `burn_rate_alert_pct` 置 `burn_rate_anomaly = true`；队友上线致个人上限骤降超 `congestion_shift_drop_pct` 触发 `congestion_shift` 通知（受 `cooldown_minutes` 防抖）。
  - **未归属标记**：官方 `group_used_pct` 与账本偏差超阈值时，按设备 `unverified_events_24h` / 心跳离线 / 配置差异依次标明 `unverified_account_events`、`offline_devices`、`unmonitored_or_staged_rollout` 或 `platform_drift`。

### 4. 高精度差分 EWMA 校准与 Phase 1 前实测协议
- **浮点百分比优势**：本机实测 `agy usage --json` 返回高精度的浮点 `remaining_fraction`（换算精确到小数位 %），消除了早期整数 1% 量化误差；因此默认最小步差可设为 `ewma_min_delta_pct = 3.0`（范围 `2.0..30.0`），兼顾校准响应速度与精度。
- 仅采用账户验真且 `had_active_sessions == false` 的 `agy_usage_cli` 锚点；Hub 延迟 `ewma_settle_delay_minutes`（30 分钟）配对同周期两个锚点，满足 $\Delta\text{pct} \ge \text{ewma\_min\_delta\_pct}$ 时按 $\hat{C} = \frac{\Delta\text{usd}}{\Delta\text{pct}/100}$ 计算，落入 $[0.7 C_{\text{cur}}, 1.3 C_{\text{cur}}]$ 之外则截断并标 `stability_guarded = true`，再以单条原子 SQL 更新容量。
- **Phase 1 开发前强制实测协议**：
  1. 由两位不同家庭 Gmail 成员实测运行「先看 `agy usage --json` → 成员 A 跑一轮中等对话 → 双方再看 `agy usage --json`」，证实共享池同步扣减；
  2. 补充实测一次「周周期进行中但 5h 满期闲置后再度触发」的 `reset_time`，确认后续 5h 周期究竟对齐 `weekly_start + k*5h` 还是再次从首条请求重锚（无论官方采用哪一种，一旦 `calibrated_active` 收到 `reported_reset_at`，均会自动对齐真实终点）。
