# 架构决策记录 / Architecture Decision Records (ADRs)

本目录记录 `agy-fairshare` 的核心架构决策。后续重大变更需先补充或修订 ADR，再调整契约与代码。

| 编号 | 决策主题 | 状态 | 核心结论 |
| :--- | :--- | :--- | :--- |
| [ADR-0001](./0001-serverless-cloudflare-d1.md) | 零成本后端、触发器预聚合与 Web 看板 | Accepted | **Cloudflare Workers + D1**：精确 5h 覆盖索引 + 7d `usage_hourly` 混合查询、`AFTER INSERT` 原子防重触发器、按用户隔离的分钟级 ETag、D1 100-param/50-query 切块批写 |
| [ADR-0002](./0002-fairness-without-borrowing.md) | 2~6 人双窗公平原则与去借用区 | Accepted | 5h 时间缓释 + 7d 保底尾期释放；支持权重 `>=0`（休假暂停）；明确排除借用区与付费 AI Credits |
| [ADR-0003](./0003-transcript-hooks-calibration.md) | 可用模型正价流水线、账户验真校准与终态采集 | Accepted | 仅抽取 Antigravity 可用模型正价；Hub 权威推导 `pool_id`；T3 缓存优先 + CLI 兜底校准；统一 `id_token_email` HMAC 验真；v1 移除 `cache_ttl_guard` |
| [ADR-0004](./0004-cross-platform-go-collector.md) | Go 后台服务 + 可选 agy Plugin | Accepted | Go 服务原子写绝对路径 `state.json`（支持 `AGY_FAIRSHARE_STATE`）；原生插件 `hooks.json` 置根目录，`<50ms` Fail-Open 渲染 |
| [ADR-0005](./0005-multi-channel-notifiers.md) | 多渠道通知适配器 | Accepted | 统一 [`NotificationEvent`](../../schema/json/notification-event.schema.json) 与防抖，支持企微、Server酱/PushPlus、飞书、Telegram |
| [ADR-0006](./0006-midstream-adoption-and-multi-account.md) | 轻量权限、4 端门控与 T3 自动发现 | Accepted | `invites.purpose` 隔离 + Cookie CSRF 防护；T3 `providerInstances` map 自动扫描（`enabled!==false`）；CLI/T3 统一验真；跨 OS 路径表 |
| [ADR-0007](./0007-window-semantics-and-fairness-math.md) | 激活触发式 5h、加权注水公平与冷启动 EWMA | Accepted | 5h/7d 三态机、有效容量量纲统一、7d 耗尽重归一化与尾期释放、加权注水守恒（$\le 100\%$）、`member_pool_state` 迟滞及冷启动直跳 EWMA |
