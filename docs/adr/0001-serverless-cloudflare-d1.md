# ADR-0001: 选择 Cloudflare Workers + D1 作为后端与内置 Web 看板宿主

- **状态**: Accepted
- **日期**: 2026-12-06

## 背景（Context）
面向 **2~6 人 × N 台电脑** 的家庭组场景，后端须满足：
1. **零费用且永不休眠**：家里、公司、SSH 随时上报，手机与群通知随时可读；
2. **自带可视化入口**：无需维护独立服务器或前端托管平台；
3. **控制 D1 行读成本与 Worker CPU 限制**：避免 7 天原始明细全扫与在 10ms CPU 内解析数 MB 外部 JSON。

## 决策（Decision）
采用 **Cloudflare Workers + Cloudflare D1 (SQLite)** 作为唯一后端，承载 API、Cron 与 **`GET /` 内置轻量 Web 看板**：
1. **免费额度**：Workers Free 每日 100,000 次请求（单次 10ms CPU）；D1 Free 每日 **5,000,000 行读取**、**100,000 行写入**、5 GB 存储。
2. **小时预聚合防读爆（`usage_hourly`）**：`/v1/events/ingest` 在入库 `usage_events` 时同步增量 `UPSERT usage_hourly` 与 `usage_daily_rollups`。`/v1/state` 仅查询 `usage_hourly`（6 人 × 2 池 × 168 小时 ≤ **2,016 行/次**），将日常 D1 行读降至免费额度的 1% 以内。
3. **分钟级状态 ETag**：由于时间进度 $p_t$、活跃成员与校准年龄随时间推进，`/v1/state` ETag 采用 `W/"<state_version>-<floor(now/60s)>"`，`304` 仅触发 `config_kv` 单行读取（1 行/次）。
4. **夜间轻量正价预处理**：由 GitHub Actions 每日从 `models.dev/api.json`（仅官方 `google`/`anthropic`/`openai`）构建 `<30KB` 的紧凑 [`resolved-prices.json`](../../schema/examples/model-prices.sample.json)，Workers Cron 仅拉取此小文件，绝不直接解析数 MB 级源 JSON。
5. **双层留存**：`usage_events` 默认保留 **30 天**，每日 Cron 清理过期明细；`usage_daily_rollups` 永久留存（6 人 10 年不足 1 MB）。全部热查询见 [`schema/d1/queries.sql`](../../schema/d1/queries.sql)。

## 备选方案对比（Alternatives Considered）
- **Supabase Free**：连续 7 天无活动会自动暂停项目，且需额外托管前端。
- **直接对 `usage_events` 聚合 + 仅按事件版本做 ETag**：会导致 D1 日读超限或返回过期的 $p_t$ 状态，不予采用。

## 后果（Consequences）
- **正面**：`wrangler deploy` 一次即完成零月租后端 + PC/手机看板部署。
- **约束**：新增 SQL 必须纳入 `queries.sql` 并通过 `EXPLAIN QUERY PLAN` 零 `SCAN` 断言。
