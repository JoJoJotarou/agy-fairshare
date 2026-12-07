# 数据契约目录 / Contract-First Schemas

本目录是 `agy-fairshare` 的**单一事实来源（Single Source of Truth）**，覆盖 **2~6 人**家庭组、`admin + member` 权限、**预处理正价表（`resolved_prices`）**、**T3 Code 自动发现**、**`usage_hourly` 预聚合**、**全 4 端范围**及 **离散复位块时间缓释算法**。

## 契约清单 / Schema Catalog

| 文件路径 | 格式 / 标准 | 用途 | 关键约束 |
| :--- | :--- | :--- | :--- |
| [`json/usage-event.schema.json`](./json/usage-event.schema.json) | JSON Schema 2020-12 | 单条终态模型消耗上报事件 | `"additionalProperties": false`；不含 `user_id`/`device_id`（Token 反推）；规范 UTC 秒格式 |
| [`json/ingest-batch.schema.json`](./json/ingest-batch.schema.json) | JSON Schema 2020-12 | 端侧批量上报请求与响应 | 上限 200 条 / 256KB；含单条隔离 `rejected[]` |
| [`json/calibration-anchor.schema.json`](./json/calibration-anchor.schema.json) | JSON Schema 2020-12 | 账户验真 `agy usage --json` 校准批 | 1 次支持 2 池 × 2 窗；强制 `account_email_verified: true` |
| [`json/local-state-cache.schema.json`](./json/local-state-cache.schema.json) | JSON Schema 2020-12 | 本地原子快照 `state.json` | 含 `advisory_code` 多语言参数、双标尺、`<50ms` / `1s` Fail-Open |
| [`json/model-prices.schema.json`](./json/model-prices.schema.json) | JSON Schema 2020-12 | GitHub Actions 预处理正价模型表 | 含 `preprocessed_artifact_url`、`model_aliases`、`resolved_prices`、`>200k` 阶梯价 |
| [`json/device-config.schema.json`](./json/device-config.schema.json) | JSON Schema 2020-12 | 采集器与插件配置 | 含 `t3_auto_discovery`、绝对路径 `state_cache_path`、账户验真 `calibration_probe` |
| [`json/group-config.schema.json`](./json/group-config.schema.json) | JSON Schema 2020-12 | 2~6 人家庭组全量规则 | 权重 `>=0`、全套 `fairness` 参数、差分 EWMA 参数、`backfill_mode: "none"` |
| [`json/notification-event.schema.json`](./json/notification-event.schema.json) | JSON Schema 2020-12 | 微信/飞书/Telegram 通知事件 | 含 `dedupe_key` 冷却防抖与规范 UTC 时间 |
| [`openapi/hub-api.v1.yaml`](./openapi/hub-api.v1.yaml) | OpenAPI 3.1.0 | Workers Hub API + Web 看板 (`GET /`) | 含 `WebSessionCookieAuth`、Token 轮换、管理端成员/邀请/设备/覆盖接口 |
| [`d1/0001_initial.sql`](./d1/0001_initial.sql) | SQLite / D1 DDL | 11 张核心表结构（含 `usage_hourly`、`web_sessions`） | 外键 `ON DELETE RESTRICT` 防软删除毁坏汇总 |
| [`d1/queries.sql`](./d1/queries.sql) | SQLite Query Suite | 10 条热点 SQL 与索引校验基准 | 全量经过 `EXPLAIN QUERY PLAN` 零 `SCAN` 断言 |

## 一键校验 / Validate
```bash
python3 scripts/validate-contracts.py
```
