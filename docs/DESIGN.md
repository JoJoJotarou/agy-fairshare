# 架构与公平算法概述

本文档概述 `agy-fairshare` 的核心业务模型、公平分额规则、隐私边界与存储架构。**字段约束、默认常量、表结构与算法实现均以代码为唯一事实源（Source of Truth）。**

---

## 1. 核心架构与三层身份模型

`agy-fairshare` 面向 **2~6 人 Google One（AI Pro / AI Ultra）家庭组**，由三部分组成：

1. **本机采集器（`collector/`，零 CGO Go 单文件）**：运行于 macOS / Windows / Linux / SSH，只读取结构化本地状态与官方水位，脱敏后上报 Hub，并在本地缓存快照至 `~/.agy-fairshare/state/quota-*.json`。
2. **云端 Hub（`apps/server/`，Cloudflare Workers + D1）**：单次部署托管 `1..N` 个独立家庭组（Single Operator Hosting N Family Groups），负责去重入库、双轨计价、基准校准、公平计算、群通知与过期清理。
3. **内置网页看板（`apps/web/`）与可选原生插件（`plugin/`）**：同域部署的中英双语看板；可选 `PreInvocation` 插件本地只读缓存（`<50ms`、零网络、Fail-Open），防同窗口切号串账并提供对话内提醒。

### 三层身份解耦（贴合 Google 家庭组约束）

- **`persons`（全局自然人）**：内置全局运维者 `'operator'`（`ADMIN_TOKENS` 登录）；每位受邀成员持**唯一的全局看板链接**（`persons.web_token_hash`）与跨组偏好（`prefs_json`），打开一条链接即可切换其加入的全部活跃家庭组。
- **`person_emails`（全局邮箱库）**：1 人可持有多个 Google 邮箱，每个邮箱全站只归属 1 人，且同一时刻最多绑定 **1 个活跃家庭组**。
- **`members`（组内席位）**：归属具体 `group_id`（每组 1 名组长 + 最多 5 名成员，支持 2~6 人与 `share_weight >= 0`、`paused`/`removed` 状态）；采集器与 `DeviceBearerAuth` 按组内席位运作。

---

## 2. 双轨估值、池基准校准与公平分额

Google 官方仅返回 **Gemini** 与 **3P** 两池在 **5 小时（`5h`）** 和 **7 天（`7d`）** 窗口的总剩余百分比，不提供个人明细与官方美元额度。

1. **双轨美元估值**：`api_usd` 按模型表折算直观 API 金额；`quota_usd = api_usd × quota_multiplier` 计入共享池实际消耗。
2. **估算满池基准 `C` 与稳健标定（详见 [`CALIBRATION.md`](./CALIBRATION.md)）**：`C` 仅作内部公平分摊尺子，采用「**7D 静默中位数 15% 阶梯标定 + 5H 比例联动 + 手动锁定优先**」模型：
   - **多设备中位数与静默走平**：按 `device_id` 独立保存各活跃设备最新官方读数并取跨设备中位数（不依赖组长本人设备，自动过滤单机偏移）；仅在全组停用满 `30 分钟`、静默窗收齐 `≥ 2` 次无剧烈回弹读数且在线设备水线齐平时才算账；
   - **15% 阶梯一步除法与暴跌人工确认**：完整周期从 `0%` 起步，每跨过 `15% / 30% / 45% / 60% / 75% / 90%` 档位直接用 `U ÷ P` 校对（周中首周采用同设备增量差分 `ΔU ÷ ΔP`）；若实测值骤降 `> 15%` 则先稳住不自动砍并由管理员一键确认或排查漏采，同时内置物理防穿底托底保护，周期重置时立即定稿（无 24h 宽限期）；
   - **5H 简化联动与手动锁定**：5H 默认按固定比例跟随 7D（Gemini `1/4`、3P `1/2`），并彻底修复 5H 空闲 `100%` 滑动 `reset_at` 假切换；7D 与 5H 均支持管理员随时手动设定并锁定固定上限。
3. **先守 7 天，再分 5 小时（无跨周借债 / 无付费 AI Credits）**：
   - 先用闭式加权注水算法（Water-Filling）计算 7 天剩余可用额 `W`（超支者归零，守规成员份额受保护，总分配不超过物理余量）；
   - 再算 5 小时可用额 `A` 并严格受 `W` 封顶（7 天耗尽者新 5 小时为 `$0`）；
   - **5 小时窗口永不借用**；**7 天末期余量共享默认关闭**，可由管理员按需在组设置开启。
4. **梯度告警与周期台账**：非借用期按个人份额进度触发预警、临近红线、触顶及超额追告，并支持多档池低水位通知；在 7D `reset_at` 变更时记录官方周期台账 `cycle_history_7d`，供明细对比与 7D 立即定稿复用。

---

## 3. 零日志边界与 UTC 分段存储

- **零日志抓取**：4 端（App / IDE / CLI / T3 Code）仅基于结构化状态或单账号信任归属（详见 [`ACCOUNT_ATTRIBUTION.md`](./ACCOUNT_ATTRIBUTION.md) 与 [`PRIVACY.md`](./PRIVACY.md)），不传代码、Prompt、路径、OAuth 凭证或明文邮箱。
- **UTC 分段存储与 D1 索引约束（`0 SCAN`）**：全库表结构与增量迁移统一维护在 [`apps/server/migrations/`](../apps/server/migrations/)，统一以 UTC 和整数 `nano-USD` 存算。明细按 UTC 小时装袋入 `usage_segments`，同步增量累加无二级索引的 `usage_rollups`，通过「首尾/跨边界零头小时拆袋 + 中间整小时直读账本」的三段拼接查询兼顾秒级精确与 D1 免费额度；辅以 `±2h` 跨小时去重与组级单调 CAS 守卫（`usage_version`, `usage_write_token`）。校准历史表 `cap_cycles` 与曲线分桶表 `cap_points` 均采用 `WITHOUT ROWID` 复合主键，由每日 Cron 按主键前缀范围清理，所有热查询与清理均命中索引（`0 SCAN`）。

---

## 4. 代码单一事实源（Source of Truth）

| 维度                                  | 代码文件                                                                                                                                                                                          |
| :------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **API 契约、Zod 校验与参数范围**      | [`packages/shared/src/schemas.ts`](../packages/shared/src/schemas.ts)                                                                                                                             |
| **套餐初值、默认费率/倍率与默认配置** | [`packages/shared/src/constants.ts`](../packages/shared/src/constants.ts)                                                                                                                         |
| **Cloudflare D1 表结构、外键与索引**  | [`apps/server/migrations/`](../apps/server/migrations/)                                                                                                                                           |
| **7D 静默中位数标定与 5H 联动引擎**   | [`apps/server/src/calEstimator.ts`](../apps/server/src/calEstimator.ts)、[`apps/server/src/calibration.ts`](../apps/server/src/calibration.ts)（原理说明见 [`CALIBRATION.md`](./CALIBRATION.md)） |
| **双窗注水公平算法与告警状态机**      | [`apps/server/src/fairness.ts`](../apps/server/src/fairness.ts)                                                                                                                                   |
| **分段存储、三段拼接与纳美元汇总**    | [`apps/server/src/storage/usageStore.ts`](../apps/server/src/storage/usageStore.ts)                                                                                                               |
