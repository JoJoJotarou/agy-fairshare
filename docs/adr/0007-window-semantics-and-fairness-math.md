# ADR-0007: 激活触发式 5h 周期、7d 耗尽重分配与数学规范

- **状态**: Accepted
- **日期**: 2026-12-06（2026-12-07 修订）

## 背景（Context）
1. **5 小时窗口是「请求激活触发（Activation-Triggered）」，没人用时不开始计时**：如果在周期过期后一直无人发起请求（例如 `10:00` 到期、直到 `14:30` 才有人用），按固定网格推算会误判当前已到尾期；真实 5h 计时从首条请求激活，并由官方 `reported_reset_at` 精确锁定。
2. **家庭成员本周 7d 额度已经用完，但新的 5h 周期不断刷新**：若系统在新的 5h 周期里仍为本周额度已归零的成员预留保底份额，其余仍有本周额度的家人会被白白限流、全池剩余额度被浪费。
3. **多活跃成员超支守恒、中途基线量纲与冷启动收敛**：当某活跃成员在独用期间已花超公平份额、另一成员随后上线时，朴素的 `max(u_i, w_i * A_total)` 会使总额超发 `>100%`；同时 Google AI Ultra（5x~20x 容量）在冷启动时若被 `[0.7x, 1.3x]` 限幅将需数周才收敛。

本 ADR 定义完整、量纲统一且可直接编码实现的离散状态机、加权注水公平分配公式与冷启动差分标定逻辑。

## 决策（Decision）

### 1. 激活触发式 5h / 7d 状态机
每个配额池（`gemini` / `3p`）的 5h 与 7d 周期均运行在三态机下（分别持久化于 D1 `model_pools.window_5h_state` / `pool_5h_started_at` 与 `window_7d_state` / `pool_7d_started_at`）：

1. **`idle`（满额待机，不开始计时）**：
   - 触发进入：到达上一次 `reset_at`（`now >= reset_at`）且之后全组尚无新消耗事件，或校准源返回 `remaining_fraction == 1.0` 且 `reset_time` 缺失/`""`/`<= epoch 0`（统一归一化为 `reported_reset_at = null`）。
   - 状态取值：`window_start = null`、`reset_at = null`、时间进度 $p_t = 0.0$、该池窗口消耗清零、对应 `pre_adoption_*_pct = 0.0`。**只要没人发请求，时钟永不推进。**
2. **`provisional_active`（全组首条请求激活）**：
   - 触发转移：处于 `idle` 状态时，组内任意成员设备上浮全组第一条终态消耗事件（时间戳 `first_event_ts`）。
   - 状态取值（以 5h 为例）：`pool_5h_started_at = first_event_ts`、`pool_5h_reset_at = first_event_ts + 18000s`、$p_t = \text{clamp}\left(\frac{\text{now} - \text{window\_start}}{18000\text{s}}, 0, 1\right)$、`calibration_confidence = "medium"`。（7d 同理暂定 `+604800s`。）
3. **`calibrated_active`（官方精确锁定）**：
   - 触发转移：任意账户验真的 T3 缓存或 `agy usage --json` 返回有效未来重置时间 `reported_reset_at > now`。
   - 状态取值：`reset_at = reported_reset_at`、`window_start = reset_at - 18000s`（7d 为 `reset_at - 604800s`）、`calibration_confidence = "high"`；一旦到达 `now >= reset_at`，立即回落至 **`idle`** 待机。

*(注：实测本机 `agy 1.5.25` 的 `agy usage --json` 观察到 `gemini-weekly` 与 `gemini-5h` 的秒级对齐完全一致（如均落在 `:07:13`，`3p` 均落在 `:20:20`）；无论官方后续 5h 窗口对齐 `weekly_start + k*5h` 还是重新锚定，一旦进入 `calibrated_active` 均以 `reported_reset_at` 为准。)*

### 2. 量纲统一、7d 耗尽重分配与加权注水 5h 公平公式

#### 2.1 有效容量与归一化定义（消除 `baseline` 量纲冲突）
先扣除中途接入历史基线，得到当前窗口可用于记账分配的**有效容量**（若基线 `>= 100%` 则置 `0`）：
$$C_{5\text{h}}^{\text{eff}} = C_{5\text{h}} \cdot \max\left(0,\ 1 - \frac{\text{pre\_adoption\_5h\_pct}}{100}\right), \qquad C_{7\text{d}}^{\text{eff}} = C_{7\text{d}} \cdot \max\left(0,\ 1 - \frac{\text{pre\_adoption\_7d\_pct}}{100}\right)$$
所有成员在本 5h 周期内的已用比例统一归一化至 $C_{5\text{h}}^{\text{eff}}$：
$$u_k = \begin{cases} \dfrac{\text{usd}_{5\text{h}, k}}{C_{5\text{h}}^{\text{eff}}}, & C_{5\text{h}}^{\text{eff}} > 0 \\ 1, & C_{5\text{h}}^{\text{eff}} = 0 \end{cases}$$

#### 2.2 本周 7d 剩余预算过滤（兼容正常保底期与尾期释放 `overflow_active`）
对每个已启用成员 $k$（`status == 'active'` 且 `share_weight > 0`）：
- 全局归一化权重：$\hat{w}_k = \dfrac{w_k}{\sum_{m \in \text{ActiveMembers}} w_m}$
- 组内剩余 7d 总空间：$R_{7\text{d}, \text{group}} = \max\left(0,\ C_{7\text{d}}^{\text{eff}} - \sum_{m \in \text{AllMembers}} \text{usd}_{7\text{d}, m}\right)$
- 成员 $k$ 的有效 7d 剩余额度 $R_{7\text{d}, k}^{\text{eff}}$ 与 7d 预算上限 `w7d.user_budget_usd`：
  - **正常保底期（`overflow_active == false`）**：
    $$\text{user\_budget\_usd}_{7\text{d}, k} = \hat{w}_k \cdot C_{7\text{d}}^{\text{eff}}, \qquad R_{7\text{d}, k}^{\text{eff}} = \max\left(0,\ \text{user\_budget\_usd}_{7\text{d}, k} - \text{usd}_{7\text{d}, k}\right)$$
  - **尾期释放期（`overflow_active == true`，距周 `reset_at` 不足 `week_tail_release_hours`）**：
    全员重开共享组内剩余 7d 池：
    $$R_{7\text{d}, k}^{\text{eff}} = R_{7\text{d}, \text{group}}, \qquad \text{user\_budget\_usd}_{7\text{d}, k} = \text{usd}_{7\text{d}, k} + R_{7\text{d}, \text{group}}$$
- 动态分组：
  - **可分配成员** $E = \{k \in \text{ActiveMembers} : R_{7\text{d}, k}^{\text{eff}} > 0\}$
  - **本周 7d 已耗尽成员** $X = \text{ActiveMembers} \setminus E$

**本周已耗尽成员 ($k \in X$) 在新 5h 周期内的行为**：
1. 状态标记 `member_7d_exhausted = true`、`user_budget_usd_5h = 0`、`user_budget_pct_5h = 100.0`（避免 `0/0 = NaN`）、`level = L4_RED`、`advisory_code = "weekly_limit_reached"`；
2. **绝不为其预留或锁定任何 5h 离线保底份额**；
3. 若该成员无视软提示仍在 5h 周期内产生消耗，其归一化耗额计入 $U_X = \sum_{k \in X} u_k$，确保其余成员看到的池余量真实反映物理上限。

*(注：若成员 `status == 'paused'` 或 `share_weight == 0`，其 `user_budget_usd = 0`、`user_budget_pct = 0.0` 且不参与保底分摊。)*

#### 2.3 针对可分配成员 ($E$) 的时间缓释预留与加权注水（Weighted Water-Filling）
仅在 $E$ 内部重归一化权重：$\hat{w}_k^{(E)} = \dfrac{w_k}{\sum_{m \in E} w_m}$。
- **活跃判定与迟滞**：成员 $i \in E$ 过去 `active_window_minutes`（默认 45m）内有非零消耗事件即为活跃 $\text{Act}_E$（结合 `member_pool_state.last_active_at` 实现 `active_hysteresis_minutes` 默认 10m 缓冲再转离线 $\text{Off}_E$）。
- **时间缓释预留系数 $r(p_t)$**（直接绑定 `group-config.fairness`）：
  令 $g = \text{window\_5h\_grace\_ratio}\ (0.40)$，$t_{\text{tail}} = \text{window\_5h\_tail\_ratio}\ (0.90)$，$r_{\max} = 1 - \text{window\_5h\_early\_flex\_ratio}\ (0.85)$，$r_{\min} = \text{window\_5h\_min\_reserve\_ratio}\ (0.20)$：
  $$r(p_t) = \begin{cases} r_{\max}, & p_t \le g \\ r_{\max} - \dfrac{p_t - g}{t_{\text{tail}} - g}(r_{\max} - r_{\min}), & g < p_t < t_{\text{tail}} \\ r_{\min}, & p_t \ge t_{\text{tail}} \end{cases}$$
- **双重封顶的离线保底（同一量纲 $C_{5\text{h}}^{\text{eff}}$）**：
  对每个离线有效成员 $j \in \text{Off}_E$（设 $U_{\text{off}, E} = \sum_{j \in \text{Off}_E} u_j$）：
  $$d_j = \min\left(\max\left(0,\ \hat{w}_j^{(E)} - u_j\right),\ \frac{R_{7\text{d}, j}^{\text{eff}}}{C_{5\text{h}}^{\text{eff}}}\right), \qquad R_{\text{off}} = r(p_t) \sum_{j \in \text{Off}_E} d_j$$
- **活跃成员总可用份额与加权注水分配（严格守恒 $\le 100\%$）**：
  令当前活跃集合 $\text{Act}_E'$（若 $\text{Act}_E = \emptyset$ 则取当前查询者 $\{i\}$），活跃组总配额空间为：
  $$A_{\text{total}} = \max\left(0,\ 1 - U_X - U_{\text{off}, E} - R_{\text{off}}\right)$$
  执行 **加权注水（Weighted Water-Filling，最多 $|E| \le 6$ 轮迭代）**：
  1. 初始化未冻结集合 $S \leftarrow \text{Act}_E'$，剩余可分总额 $B \leftarrow A_{\text{total}}$；
  2. 计算候选上限 $\text{cand}_a = \dfrac{\hat{w}_a^{(E)}}{\sum_{m \in S} \hat{w}_m^{(E)}} \cdot B$；
  3. 若存在 $a \in S$ 已花超候选上限（$u_a \ge \text{cand}_a$）：将所有满足 $u_a \ge \text{cand}_a$ 的成员冻结为 $\text{cap}_{5\text{h}, a} = u_a$，令 $B \leftarrow \max\left(0,\ B - \sum u_a\right)$、从 $S$ 中移除这些成员并重复第 2 步；
  4. 否则，所有剩余 $a \in S$ 取 $\text{cap}_{5\text{h}, a} = \text{cand}_a$，迭代结束。
- **最终 5h 美元上限（叠加个人有效 7d 剩余封顶）**：
  $$\text{user\_budget\_usd}_{5\text{h}, i} = \min\left(\text{cap}_{5\text{h}, i} \cdot C_{5\text{h}}^{\text{eff}},\ \text{usd}_{5\text{h}, i} + R_{7\text{d}, i}^{\text{eff}}\right)$$

> **典型算例验证（3 人均等权重，$C_{5\text{h}}=\$15$，无基线，$r(0)=0.85$）**：
> - **基线算例（Alice/Bob 均未超支且活跃，Carol 离线未用，$p_t=0.62 \implies r=0.564$）**：$R_{\text{off}} = 0.564 \times 1/3 = 0.188$，$A_{\text{total}} = 0.812$，注水一步收敛：$\text{cap}_A = \text{cap}_B = 0.406 \implies \$15 \times 0.406 = \mathbf{\$6.09}$。
> - **超支守恒算例（同上条件，但 Alice 独用期间已花 $u_A = 0.60$，Bob 刚上线 $u_B = 0.00$）**：第 1 轮候选 $0.406$，Alice $0.60 \ge 0.406$ 冻结在 $\text{cap}_A = 0.60$（新增预算 `$0`）；剩余 $B = 0.812 - 0.60 = 0.212$ 归 Bob（$\text{cap}_B = 0.212$）。总量 $0.60 + 0.212 + 0.188 = \mathbf{100.0\%}$，绝不超发！
> - **7d 耗尽算例（Bob 周三耗尽 7d，周四开启新 5h）**：Bob 进入 $X$（预算 `$0`、`weekly_limit_reached`、保底 `0`）。仅余 $E=\{\text{Alice}, \text{Carol}\}$ 权重重归一化各 `50%`；Alice 独用首小时可用 `1 - 0.85 × 0.50 = 57.5%`，两人同活跃各 `50%`。
> - **7d 尾期释放算例（`overflow_active == true`，组内尚余 `$20` 7d 空间）**：Bob 的 $R_{7\text{d}, \text{Bob}}^{\text{eff}} = \$20 > 0$，自动回到 $E$ 集合参与 5h 分配，且不再被 `$0` 锁死。

### 3. 双窗合成、级别状态机与诊断字段
- **双窗合成**：真实可用余量 $\text{effective\_rem\_usd}_i = \min(\text{rem}_{5\text{h}, i},\ \text{rem}_{7\text{d}, i})$；主占用比率取 $\max(\text{user\_budget\_pct}_{5\text{h}, i},\ \text{user\_budget\_pct}_{7\text{d}, i})$；
- **等级阈值与持久化迟滞**：`L0_GREEN`（`< 60%`）· `L1_BLUE`（`60% ~ 80%`）· `L2_YELLOW`（`80% ~ 95%`）· `L3_ORANGE`（`95% ~ 100%`）· `L4_RED`（`>= 100%` 或 `member_7d_exhausted == true` 或 `opt_in_soft_gate` 触发）。降级跨越 `hysteresis_drop_pct`（默认 10%）与拥挤突变 `congestion_shift_drop_pct`（默认 15%）均依托 D1 `member_pool_state` 跨请求持久化比对；
- **突发流速与未归属**：10m 消费（直接走 `queries.sql` Q5 `usage_events` 覆盖索引）占 $C_{5\text{h}}^{\text{eff}}$ 超 `burn_rate_alert_pct` 置 `burn_rate_anomaly = true`；官方 `group_used_pct` 与账本偏差超阈值时依次标明 `unverified_account_events`、`offline_devices`、`unmonitored_or_staged_rollout` 或 `platform_drift`。

### 4. 冷启动直跳 + 高精度差分 EWMA 校准
- **官方双窗差异**：实测 `agy usage --json` 描述指出 **5h 窗口用于平滑全局负载（容量可能随全局压力小幅波动），7d 窗口绑定个人/家庭订阅档位（相对稳定）**，且返回高精度浮点 `remaining_fraction`。
- **精确配对约束**：仅采用账户验真（`account_email_verified == true`）且 `had_active_sessions == false` 的 `agy_usage_cli` / `t3_limits_cache` 锚点；Hub Cron 在延迟 `ewma_settle_delay_minutes`（30 分钟）后按 **`observed_at`** 配对同窗口的两个锚点 $(t_1, \text{rem}_1)$、$(t_2, \text{rem}_2)$，且**必须满足**：
  1. 两锚点属于同一周期（`reported_reset_at` 均非空且相差 `<= 60s`）；
  2. $\Delta\text{pct} = \text{rem}_1 - \text{rem}_2 \ge \text{threshold}$ 且所有活跃设备均在 $t_2$ 后上报过心跳（避免离线设备漏记拉低 $\Delta\text{usd}$）；
  3. $\Delta\text{usd}$ 必须直接查精确 `usage_events`（`WHERE pool_id = ? AND event_ts > t1 AND event_ts <= t2`，绝不可查小时桶 `usage_hourly`）。
- **冷启动直跳 vs 稳态 EWMA**：
  - **冷启动（`last_calibration_source == 'initial'`）**：当 $\Delta\text{pct} \ge \text{ewma\_bootstrap\_min\_delta\_pct}$（默认 `5.0%`）时，直接以宽幅安全护栏 `[0.1x, 50x]` 将 $C_{\text{new}} = \text{clamp}(\hat{C}, 0.1 C_{\text{cur}}, 50 C_{\text{cur}})$ 一步对齐真实订阅档位（解决 AI Ultra 5x~20x 容量原本需数周收敛的陷阱），并更新 `last_calibration_source`；
  - **稳态更新**：当 $\Delta\text{pct} \ge \text{ewma\_min\_delta\_pct}$（默认 `3.0%`）时，按 $\hat{C} = \frac{\Delta\text{usd}}{\Delta\text{pct}/100}$ 经 `[0.7 C_cur, 1.3 C_cur]` 截断（超界标 `stability_guarded = true`），再以单条原子 SQL 更新 $C_{\text{new}} = (1 - \alpha) C_{\text{cur}} + \alpha \hat{C}_{\text{clamped}}$。
- **Phase 1 开发前家庭组实测确认**：两位不同家庭 Gmail 成员实测运行「先看 `agy usage --json` → 成员 A 跑一轮中等对话 → 双方再看 `agy usage --json`」，最终确认共享池同步扣减精度与 `reset_time` 一致性。
