# ADR-0005: 轻量多渠道通知与严格追告

- **状态**: Accepted（v2 极简重构）
- **日期**: 2026-12-07

## 背景
旧设计维护了 5 级告警状态机、降级迟滞、拥挤突变告警、突发流速告警、6 种通知渠道和独立的 `notification_log` 表，过于繁杂且容易误报。对 2~6 人家庭组，通知应该 **规则少、边界硬、绝不静默超额**。

## 决策
1. **精简为 3 类明确通知**（结构见 [`notification-event.schema.json`](../../schema/json/notification-event.schema.json)）：
   - **个人份额严格提醒**（非尾期借用时段生效）：
     - `member_warn_80`：达个人份额 `80%` 提前预警；
     - `member_warn_95`：达个人份额 `95%` 临近红线提醒；
     - `member_over_100`：达 `100%` 立刻触顶告警；
     - `member_over_repeat`：超过 `100%` 后仍在继续消耗时，每多超 **`+3%` 个人份额**（3 人组仅占全池 `1%`）或每持续使用 **`10 分钟`** 再次追告。
   - **全池低水位提醒（`pool_low`）**：任一池/窗官方剩余 `< 20%`（需持续 `≥ 2 分钟` 确认，过滤 `90% → 92%` 预扣瞬间），每个 `(pool_id, window_type, reset_at)` 触发一次。
   - **每周汇总（`weekly_summary`）**：7 天窗口重置时发一份简明周报（每人估算金额 `$`、池占比 `%` 与主要模型分布）。
2. **补报与重复事件基线更新**：手动 `agy-fairshare backfill` 携带 `is_backfill: true`（普通实时上报与休眠恢复上传为 `is_backfill: false`）。收到补报或重复事件时，Hub 按入库后的当前进度静默更新该成员的告警基线（不发历史告警轰炸），使下一次实时消费只在新跨越阈值或追告步长时才提醒。
3. **去重状态放 `config_kv`**：删掉独立 `notification_log` 表，直接在 `config_kv` 保存去重和追告基线键，零额外建表。
4. **4 个轻量适配器**：内置企业微信、飞书（支持可选签名）、Telegram 与通用 Webhook（其余平台如钉钉/PushPlus 可通过通用 Webhook 模板接入）；文案优先使用相对倒计时 + `group_timezone`（如 `Asia/Shanghai`）。
