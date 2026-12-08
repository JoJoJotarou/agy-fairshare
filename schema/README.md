# 数据契约说明（v2 极简高稳版）

本目录保存 `agy-fairshare` 所有前后端与端侧共用的结构定义。每个文件都直接对应一个明确用途，没有冗余表和重复定义。

## 文件清单

| 文件 | 格式 | 干什么用的 | 核心规则 |
| :--- | :--- | :--- | :--- |
| [`hub/migrations/0001_initial.sql`](../hub/migrations/0001_initial.sql) | SQLite / D1 | 7 张数据库表（0 触发器，支持多家庭组） | `groups`、`members`、`devices`、`web_sessions`、`usage_events`、`quota_windows`、`config_kv` |
| [`d1/queries.sql`](./d1/queries.sql) | SQL | 9 条常用查询 | 单条覆盖索引 SQL 同时算出 7d 与 5h，全部零全表扫描（0 `SCAN`） |
| [`openapi/hub-api.v1.yaml`](./openapi/hub-api.v1.yaml) | OpenAPI 3.1 | 后端接口定义 | 看板 `GET /`、注册、上报、水位快照、状态拉取、会话与管理接口 |
| [`json/usage-event.schema.json`](./json/usage-event.schema.json) | JSON Schema | 单条模型消耗记录 | 只含 10 个纯数值/标签字段，绝不含聊天内容、代码或文件路径 |
| [`json/ingest-batch.schema.json`](./json/ingest-batch.schema.json) | JSON Schema | 批量上报与手动补报 | 每批最多 200 条 / 256KB；支持 `is_backfill` 补报标记与单条错误隔离 |
| [`json/calibration-anchor.schema.json`](./json/calibration-anchor.schema.json) | JSON Schema | 官方剩余水位快照 | 携带 15 位浮点 `remaining_pct` 与官方 `reset_at`（T3 缓存优先 / CLI 兜底） |
| [`json/model-prices.schema.json`](./json/model-prices.schema.json) | JSON Schema | 模型单价与平台倍率表 | 双轨计费：`api_usd`（估算金额）与 `quota_usd = api_usd × quota_multiplier`（Carbon 默认 `3.0×`） |
| [`json/local-state-cache.schema.json`](./json/local-state-cache.schema.json) | JSON Schema | 本机状态快照 `state.json` | 供可选插件 `<50ms` 本地只读显示，含 5h/7d 进度与严格提醒状态 |
| [`json/device-config.schema.json`](./json/device-config.schema.json) | JSON Schema | 单台电脑采集配置 | 4 端目录 + T3 自动发现 + 纯本地家庭邮箱白名单（不上传） |
| [`json/group-config.schema.json`](./json/group-config.schema.json) | JSON Schema | 家庭组规则配置 | 套餐预设、2 个尾期借用参数、严格 80%/95%/100%/+3% 提醒与 3 样本自动校准 |
| [`json/notification-event.schema.json`](./json/notification-event.schema.json) | JSON Schema | 群通知消息格式 | 覆盖预警、触顶、续用追告、全池低水位与周报 |

## 一键校验

```bash
python3 scripts/validate-contracts.py
```
