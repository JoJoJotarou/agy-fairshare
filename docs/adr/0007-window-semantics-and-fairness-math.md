# ADR-0007: 固定容量 3 样本自动锁定与 2 参数双窗平齐算法

- **状态**: Accepted（v2 极简重构，已通过复审修正全部边界条件）
- **日期**: 2026-12-07

## 为什么重写旧版 ADR-0007？
1. **在线 EWMA 过于脆弱**：持续滚动修改容量 `C` 会被 `90% → 92%` 预扣退回、离线设备漏报和 5h 波动带偏；
2. **15 参数动态保底损害信任且存在超发反例**：别人上线时自己的上限凭空跳水，且旧预留公式在重度单人消耗时可能超发 `>100%`；
3. **7d 正常期缺少超支守恒**：某成员本周花超 7d 份额时，旧公式仍向其余成员展示虚高的 7d 余量。

本 ADR 用一套 **零在线 EWMA、仅 2 个尾期参数、1 个 15 行平齐函数** 的规则替代旧版。

---

## 一、窗口边界、过期处理与官方重置（无 3 态机）

对每个池（`gemini` / `3p`）的每个窗口（`5h` / `7d`，时长 $W \in \{18000\text{s}, 604800\text{s}\}$），在 `quota_windows` 仅存 1 行：

1. **当前窗口有效性与记账起点**：
   - **有效激活窗**（`reset_at IS NOT NULL` 且 `reset_at > now`）：
     - `default_start = reset_at - W`，`effective_start = max(default_start, accounting_started_at)`；
     - 只有满足 `observed_at >= effective_start` 且 `remaining_pct IS NOT NULL` 时，该官方快照才属于**当前窗口**（其中 `remaining_pct == 0.0` 表示当前窗口已物理耗尽；`remaining_pct IS NULL` 表示暂无当前窗快照，改用账本估算，`unexplained_pct = null`）。
   - **已过期或空 `reset_at`**（`reset_at IS NULL` 或 `reset_at <= now`）：
     - 上一窗的官方快照（含上一窗的 `0%`）**绝不沿用到新窗**（新窗视为 `official_remaining_pct = null`、`unexplained_pct = null`）；
     - 新窗记账起点：若曾有过 `reset_at <= now` 则取 `max(reset_at, accounting_started_at)`；若从未收到过任何 `reset_at` 则取 `now - W`；
     - 若该起点之后无任何新消耗事件，则 `idle = true`（已用 `$0`）；若有新事件，则按账本估算余量，直到收到新窗的官方快照。
   - **尾期借用开关**：**仅当** `reset_at IS NOT NULL` 且 `0 < (reset_at - now) <= tail_duration` 时才为 `true`（窗口已过期或为空时绝不误开尾期借用）。
2. **区分「新周期重置」「预扣退回 `90%→92%`」「周期内清零」**：
   - `reset_at` 变 `null` 或与现存 `reset_at` 相差 `> 120s` → 确认进入新周期，更新 `reset_at` 并重置 `accounting_started_at = default_start`，同时清空该窗待确认校准候选；
   - `reset_at` 不变（`≤ 120s`）→ 只更新最新 `remaining_pct`（`90% → 92%` 退额度只让水位回升，个人账本和个人进度保持原值，建议余额按最新水位重算）；
   - 官方在原周期内清零（`reset_at` 不变但已用清零）→ 管理员通过 `POST /v1/admin/windows/override` 一键将 `accounting_started_at` 推进到 `now`，保留原 `reset_at` 倒计时与尾期借用时间不变。
3. **时区与异常事件防护**：所有时间字段统一零偏移 UTC（`YYYY-MM-DDTHH:MM:SSZ`）；`POST /v1/ingest` 拒绝 `event_ts > server_now + 120s` 与早于 `now - retention_days` 的事件进 `rejected[]`。

---

## 二、固定满池容量 `C`（美元）与 3 样本自动中位数锁定

### 1. 为什么必须保留 `C`？
直接按日志比例硬切官方 `%` 会把未装采集器设备的消耗错误摊给已装机成员。使用固定满池容量 $C_w$（单位：计额美元 `quota_usd`）后：
$$\text{user\_pool\_pct}_{w, i} = \frac{x_{w, i}}{C_w} \times 100\%$$
全组已上报占比 $U_{\text{log}} = \min(100,\ 100 \cdot \sum_{m \in \text{All}} x_{w, m} / C_w)$（汇总包含 `paused`/`removed` 成员本周期已产生的消耗）。当当前窗存在有效官方快照时：
$$\text{unexplained\_pct} = \max\Big(0,\ (100 - \text{remaining\_pct}) - U_{\text{log}}\Big)$$
无有效当前窗快照时 `unexplained_pct = null`（未知）。未同步设备、瞬间预扣或容量预设偏差都会体现在该差值中，不误算给已装机成员。

### 2. 初始预设 + 3 段干净样本自动锁定（无在线 EWMA）
- **开箱预设（`cap_source = 'preset'`）**：
  - **Pro (`1×`)**：Gemini `5h = $30 / 7d = $120`，3P `5h = $6 / 7d = $12`
  - **Ultra `5×`**：Gemini `5h = $150 / 7d = $600`，3P `5h = $12.5 / 7d = $25`
  - **Ultra `20×`**：Gemini `5h = $600 / 7d = $2,400`，3P `5h = $50 / 7d = $100`
- **非重叠候选区间确认机制（每池每窗独立存在 `config_kv` 键 `cal:<pool>:<win>`，带版本号条件写）**：
  - 仅接受 `account_verified == true` 且 `observed_at` 严格单调递增的快照（丢弃乱序与重复快照）；
  - 每池每窗维护一个起点锚点 $A_1 = (t_1, \text{rem}_1, \text{reset}_1)$ 与可选待确认终点 $A_2 = (t_2, \text{rem}_2)$，不要求相邻两次推送成样，而是允许选取间隔足够（$t_2 \ge t_1 + 240\text{s}$）且区间不重叠的快照对：
    1. **同周期与有效降幅**：`|reset_1 - reset_2| <= 60s`，且 $\Delta u = \text{rem}_1 - \text{rem}_2 \in [2.0\%, 80\%]$；
    2. **预扣回弹撤销规则**：若在 $A_2$ 待确认期间（$t_2$ 后 `120s` 内）收到更高水位 $\text{rem}_3 > \text{rem}_2 + 0.5\%$（例如 `95% → 90% → 92%`），**立即撤销以 `90%` 为终点的待确认候选**，改以 `92%` 作为新的待确认终点继续与 `95%` 配对；
    3. **静默窗与纯净计费**：确认时刻 $\ge t_2 + 120\text{s}$ 时，通过 `Q4` 检查 $[t_1 - 120\text{s}, t_1 + 120\text{s}]$ 与 $[t_2 - 120\text{s}, t_2 + 120\text{s}]$ 全组均无 `usage_events`，且 $(t_1, t_2]$ 内 `unpriced_count == 0` 且 $\Delta X = \sum \text{quota\_usd} > 0$；
    4. **日志传齐证明**：所有 `active` 成员均至少有 1 台活跃设备且其全部活跃设备满足 `logs_flushed_until >= t_2`（证明日志确已传至 $t_2$；证据不足时跳过本次样本、保留现行 `cap_usd`）；
    5. 确认成功后记录 1 个样本 $\hat C = \dfrac{\Delta X}{\Delta u / 100}$，并将起点推进至 $A_1 \leftarrow A_2$（确保各样本区间严格不重叠）。
- **固定 3 段中位数锁定与原子更新**：
  - `cap_source == 'preset'` 时，攒够 **3 段** 干净样本即取中位数锁定 `cap_usd`，置 `cap_source = 'auto_median'`；
  - 锁定后仅当连续 **3 段** 新干净样本**同方向严格偏离现行 `cap_usd` 超过 `25%`**（即全部 `> 1.25 * cap_usd` 或全部 `< 0.75 * cap_usd`）时，自动以这 3 段中位数重锁；
  - 写入 `quota_windows` 与 `cal:<pool>:<win>` 放入同一 `db.batch()`，条件限制 `WHERE pool_id=? AND window_type=? AND cap_source != 'admin_override'`，并发锚点既不会丢样本，也绝不会覆盖管理员手动设置。

---

## 三、2 参数双窗平齐公平分配（严格守恒 + 额度稳定）

### 1. 物理可用余池 $B_w$（防旧官方快照多报可用额度）
对窗口 $w \in \{\text{5h}, \text{7d}\}$：
- 账本物理余量（扣减**所有成员**含 `paused`/`removed` 本窗已消耗）：
  $$B_w^{\text{log}} = \max\Big(0,\ C_w - \sum_{m \in \text{All}} x_{w, m}\Big)$$
- 若存在有效的**当前窗口**官方快照（`reset_at > now` 且 `observed_at >= effective_start` 且 `remaining_pct IS NOT NULL`），设快照之后新增入账消耗为 $X_{w, \text{after}} = \sum_{\text{event\_ts} > \text{observed\_at}} \text{quota\_usd}$，则官方推导余量为：
  $$B_w^{\text{off}} = \max\Big(0,\ \frac{\text{remaining\_pct}}{100} \cdot C_w - X_{w, \text{after}}\Big)$$
  取两者更保守值作为当前真实物理余池：
  $$B_w = \min\big(B_w^{\text{log}},\ B_w^{\text{off}}\big)$$
- 若无有效当前窗口快照（`remaining_pct IS NULL` 或快照过期），则 $B_w = B_w^{\text{log}}$。

### 2. 唯一的核心分配函数（Weighted Water-Filling）
给定可分配成员集合 $S$，归一化权重 $\hat w_i = w_i / \sum_{k \in S} w_k$（$w_i > 0$），成员已用 $x_i \ge 0$，个人可新增上限 $m_i \ge 0$，可用总余池 $B \ge 0$：
$$a_i(\lambda) = \min\Big(m_i,\ \max(0,\ \lambda \hat w_i - x_i)\Big), \qquad \sum_{i \in S} a_i(\lambda) = \min\Big(B,\ \sum_{i \in S} m_i\Big)$$
- $n \le 6$ 时拐点最多 $2n \le 12$ 个，排序扫描一次即得闭式解；
- 恒满足 $\sum a_i \le B$；当任一成员在 $a_i$ 内消费 $\Delta$ 且 $B$ 同步减少 $\Delta$ 时，其余成员的 $a_j$ 保持完全不变。

### 3. 第一步：先算 7d 剩余可用额 $W_i$
令活跃正权成员集 $E = \{i : \text{status}_i = \text{'active'} \land w_i > 0\}$，归一化权重 $\hat w_i^{(7\text{d})}$（`paused`、`removed` 或 $w_i = 0$ 者 $W_i = 0$）：
- **7d 平时（`!tail_7d_open`）**：个人 7d 上限 $m_{7\text{d}, i} = \max(0,\ \hat w_i^{(7\text{d})} C_{7\text{d}} - x_{7\text{d}, i})$，调用分配函数得 $W_i$。
- **7d 尾期借用（`tail_7d_open`，仅当 `0 < reset_7d - now <= 24h`）**：`shared_borrow_usd = B_7d`（全组可借总池在看板顶部仅展示一次）；个人上限放宽至 $m_{7\text{d}, i} = B_{7\text{d}}$ 并**继续经同一分配函数按已用量平齐切分**，严格保证 $\sum_{i \in E} W_i \le B_{7\text{d}}$（永不重复计算物理余池）。

### 4. 第二步：再算 5h 剩余可用额 $A_i$（严格受 $W_i$ 封顶）
5h 物理有效余池受 7d 共同约束：$B_{5\text{h}}^{\text{eff}} = \min(B_{5\text{h}}, B_{7\text{d}})$。
令 7d 仍有余量的成员集 $E_{5\text{h}} = \{i \in E : W_i > 0\}$（凡 $W_i = 0$ 者自动退出本轮 5h 分配，固定 $A_i = 0$），在 $E_{5\text{h}}$ 内重归一化权重 $\hat w_i^{(5\text{h})} = w_i / \sum_{k \in E_{5\text{h}}} w_k$：
- **5h 平时（`!tail_5h_open`）**：
  - 个人 5h 可新增上限按 $E_{5\text{h}}$ 份额并**严格受 7d 剩余 $W_i$ 封顶**：
    $$m_{5\text{h}, i} = \min\Big(\max\big(0,\ \hat w_i^{(5\text{h})} C_{5\text{h}} - x_{5\text{h}, i}\big),\ W_i\Big)$$
  - 调用分配函数以 $(x_{5\text{h}}, m_{5\text{h}}, B_{5\text{h}}^{\text{eff}})$ 算出 $A_i$。
  - **效果**：3 人平分 `$150` 的 5h 池时，若 Alice 本周 7d 用完（$W_{\text{Alice}} = 0$），Alice 拿 `$0`，Bob 与 Carol 自动按 `50% / 50%` 各分 `$75`（且仍严格受各自 $W_i$ 封顶），不浪费空坑。
- **5h 尾期借用（`tail_5h_open`，仅当 `0 < reset_5h - now <= 60m`）**：
  - 全组 5h 共享可借总额为 $\text{shared\_borrow\_usd}_{5\text{h}} = \min\big(B_{5\text{h}}^{\text{eff}},\ \sum_{i \in E} W_i\big)$（看板顶部仅展示一次）；
  - 个人 5h 份额放宽为 $m_{5\text{h}, i} = \min\big(B_{5\text{h}}^{\text{eff}},\ W_i\big)$，**继续经同一分配函数分配**，严格保证 $\sum_{i \in E} A_i \le B_{5\text{h}}^{\text{eff}}$ 且对所有人 $A_i \le W_i$。

---

## 四、严格提醒判定（个人进度与余池受挤彻底分离）

对每个窗口 $w \in \{\text{5h}, \text{7d}\}$ 单独判定两个正交字段：

1. **个人提醒状态 `status`**（仅看个人份额进度，绝不把「被别人挤占导致剩余为 `$0`」误判成个人超额）：
   - 若成员处于 `paused`、`removed` 或 `share_weight == 0`：`user_share_progress_pct = null`，`status = "N_A"`；
   - 否则计算 $p_{w, i} = \dfrac{x_{w, i}}{\hat w_i^{(7\text{d})} C_w} \times 100\%$（以全局约定份额为固定标尺）：
     - 若本窗处于尾期借用（`tail_borrow_open == true`）→ `status = "OK"`；
     - 否则按无缝半开区间判定：
       - $p < \text{warn\_pct}$（默认 `80%`）→ `"OK"`
       - $\text{warn\_pct} \le p < \text{near\_limit\_pct}$（默认 `80% ≤ p < 95%`）→ `"WARN_80"`
       - $\text{near\_limit\_pct} \le p < 100\%$（默认 `95% ≤ p < 100%`）→ `"WARN_95"`
       - $p \ge 100\%$ → `"OVER_100"`（之后每多超 `overspend_step_pct` 默认 `+3%` 或每持续消费 `overspend_repeat_minutes` 默认 `10 分钟` 触发 `"OVER_REPEAT"`）
   - 成员总 `status` 取 4 个窗口（`gemini/3p × 5h/7d`）中非 `N_A` 的最严重等级。
2. **可用余额原因 `remaining_reason`**：
   - `paused_or_zero_weight`：成员暂停/退组/权重为 `0`；
   - `tail_borrow`：处于该窗尾期借用；
   - `personal_7d_exhausted`：个人 7d 已达/超 100% 导致剩余为 `$0`；
   - `pool_squeezed`：个人并未超额（如只用了 `40%`），但因他人消耗或未上报消耗导致全池余量收紧为 `$0`（保持 5h 余额 `$0`，但不误判 `OVER_100`）；
   - `normal`：正常。

---

## 五、上线前唯一必做实测
首次部署前，请家庭组内两位不同成员在空闲时各执行一次 `agy usage --json`，由成员 A 跑一轮中等对话后两人再次对比 `gemini` 与 `3p` 的 `remaining_fraction` 和 `reset_time`，确认两账号共享池同步扣减行为完全一致。
