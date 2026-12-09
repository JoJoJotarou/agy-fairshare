# 架构决策记录（ADRs）

> 本目录为历史架构决策归档快照（部分早期细节如 5h 尾期借用已按现行实现收敛）；现行规则请以代码与主文档为准。

这里记录 `agy-fairshare` 每一项关键取舍背后的原因，均已对齐 **v2 极简高稳版** 方案。

| 编号                                                       | 主题                                         | 状态     | 一句话结论                                                                                                                                           |
| :--------------------------------------------------------- | :------------------------------------------- | :------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ADR-0001](./0001-serverless-cloudflare-d1.md)             | 零费用后端与 6 表极简数据库                  | Accepted | Cloudflare Workers + D1（TypeScript + Hono），仅 6 表、0 触发器、单条覆盖索引同时算 7d+5h、全组 5 分钟共享缓存，同源托管 Preact 看板                 |
| [ADR-0002](./0002-fairness-without-borrowing.md)           | 双窗公平原则与严格提醒                       | Accepted | 守 7d 封顶 5h，仅 5h 末 1h / 7d 末 24h 开放借用；非尾期 80%/95%/100%/每+3% 严格追告；排除付费 AI Credits                                             |
| [ADR-0003](./0003-transcript-hooks-calibration.md)         | 双轨美元计费、Carbon 3× 倍率与采集规则       | Accepted | `api_usd`（估算金额）与 `quota_usd = api_usd × quota_multiplier`（Carbon 默认 `3.0×`）分离；T3 缓存 15 位浮点水位优先、CLI 兜底；支持手动 `backfill` |
| [ADR-0004](./0004-cross-platform-go-collector.md)          | Go 零依赖单文件采集端与可选插件              | Accepted | Go 静态二进制（`<20MB`），2 秒防抖上报 + 离线断点续传；插件直接复用 Go 子命令（`~5ms` 远低于 `<50ms` Fail-Open 要求）                                |
| [ADR-0005](./0005-multi-channel-notifiers.md)              | 轻量多渠道通知                               | Accepted | 统一通知结构，去重状态放 `config_kv`（零独立日志表），内置企微、飞书、Telegram 与通用 Webhook                                                        |
| [ADR-0006](./0006-midstream-adoption-and-multi-account.md) | 4 端自动发现、本地白名单与极简登录           | Accepted | 纯本地家庭邮箱白名单（不上传、零 HMAC 分发）；T3 自动扫 `settings.json`；看板用专属免密链接 + Cookie CSRF（砍掉 OAuth）                              |
| [ADR-0007](./0007-window-semantics-and-fairness-math.md)   | 固定容量 3 样本自动锁定与 2 参数双窗平齐公式 | Accepted | 删掉在线 EWMA 与 15 参数曲线；用 3 段干净样本中位数自动锁定满池 `C`；1 个 15 行平齐函数同时管 7d 与 5h（已验守恒与额度稳定）                         |
