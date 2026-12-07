# ADR-0005: 微信、飞书与 Telegram 多渠道通知适配器

- **状态**: Accepted
- **日期**: 2026-12-06

## 背景（Context）
不同 **2~6 人**家庭组使用的日常沟通工具各异，需要稳定、零长期长连接且可防抖的推送通道。

## 决策（Decision）
Hub 定义标准通知事件 [`NotificationEvent`](../../schema/json/notification-event.schema.json)，通过统一 `Notifier` 接口支持：
1. **微信生态**：企业微信群机器人 Webhook，以及 Server酱 / PushPlus（个人微信服务号）；
2. **飞书 / Lark**：自定义群机器人 Webhook（可选 `HMAC-SHA256` 签名校验）；
3. **Telegram**：官方 Bot API `sendMessage`；
4. **Generic Webhook**：标准 JSON POST。

所有渠道（含 `level_threshold`、`burn_rate_anomaly`、`congestion_shift`、`week_tail_release` 等事件）共享 `notification_log` 中的 `dedupe_key` 与 `cooldown_minutes` 冷却防抖，避免频繁唤醒刷屏。

## 备选方案对比（Alternatives Considered）
- **桌面端注入或非官方逆向协议**：存在封号风控与维护脆弱性，不予采用。

## 后果（Consequences）
- **正面**：完全依赖官方开放 HTTP 接口，完美契合 Workers 无状态环境。
- **约束**：使用个人微信收单推的成员，共用总览视图统一访问 Web 看板。
