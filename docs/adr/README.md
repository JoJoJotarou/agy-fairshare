# 架构决策记录 / Architecture Decision Records (ADRs)

本目录记录 `agy-fairshare` 的核心架构决策。后续重大变更需先补充或修订 ADR，再调整契约与代码。

| 编号 | 决策主题 | 状态 | 核心结论 |
| :--- | :--- | :--- | :--- |
| [ADR-0001](./0001-serverless-cloudflare-d1.md) | 零成本后端、预聚合读优化与 Web 看板 | Accepted | **Cloudflare Workers + D1**：`usage_hourly` 预聚合 + 分钟级 ETag；GitHub Actions 预处理正价；托管 PC/手机看板（`GET /`） |
| [ADR-0002](./0002-fairness-without-borrowing.md) | 2~6 人双窗公平原则与去借用区 | Accepted | 5h 时间缓释 + 7d 保底尾期释放；支持权重 `>=0`（休假暂停）；明确排除借用区与付费 AI Credits |
| [ADR-0003](./0003-transcript-hooks-calibration.md) | 正价流水线、差分校准与缓存提醒 | Accepted | GitHub Action 预处理正价与别名；账户验真 + 差分 EWMA（无 429）；已过期长上下文重算代价事前提示 |
| [ADR-0004](./0004-cross-platform-go-collector.md) | Go 后台服务 + 可选 agy Plugin | Accepted | Go 服务原子写绝对路径 `state.json`（支持 `AGY_FAIRSHARE_STATE`）；Plugin Hook `<50ms` Fail-Open 渲染 |
| [ADR-0005](./0005-multi-channel-notifiers.md) | 多渠道通知适配器 | Accepted | 统一 [`NotificationEvent`](../../schema/json/notification-event.schema.json) 与防抖，支持企微、Server酱/PushPlus、飞书、Telegram |
| [ADR-0006](./0006-midstream-adoption-and-multi-account.md) | 轻量权限、4 端门控与 T3 自动发现 | Accepted | `admin + member` + 可选 OAuth（`openid email`）；T3 自动扫描（`auto_id_token_email` / 实例白名单）；跨 OS 路径表 |
| [ADR-0007](./0007-window-semantics-and-fairness-math.md) | 激活触发式 5h、7d 耗尽重分配与数学规范 | Accepted | 定义 5h `idle/provisional/calibrated` 三态、7d 耗尽重归一化（零保底浪费）、`L0~L4` 迟滞及差分 EWMA |
