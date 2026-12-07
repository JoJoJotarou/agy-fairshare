# ADR-0001: 选择 Cloudflare Workers + D1 作为后端与内置 Web 看板宿主

- **状态**: Accepted
- **日期**: 2026-12-06（2026-12-07 修订）

## 背景（Context）
面向 **2~6 人 × N 台电脑** 的家庭组场景，后端须满足：
1. **零费用且永不休眠**：家里、公司、SSH 随时上报，手机与群通知随时可读；
2. **自带可视化入口**：无需维护独立服务器或前端托管平台；
3. **严格遵守 Workers & D1 Free 硬限制**：控制行读/行写次数、单次调用查询数、单句绑定参数数与 Worker 10ms CPU 限制。

## 决策（Decision）
采用 **Cloudflare Workers + Cloudflare D1 (SQLite)** 作为唯一后端，承载 API、Cron 与 **`GET /` 内置轻量 Web 看板**：
1. **免费额度与硬边界**：
   - Workers Free：每日 100,000 次请求，单次 10ms CPU；
   - D1 Free：每日 **5,000,000 行读取**、**100,000 行写入**、**单库 500 MB**（账号总计 5 GB）、单次 Worker 调用最多 **50 queries**（`db.batch()` 计为 1 次）、单条 SQL 最多 **100 个绑定参数**。
   - `/v1/events/ingest`（18 列、上限 200 条/批）按每句最多 5 行（90 参数 ≤ 100）切分并封装进单次 `db.batch()`，既不超参数限制也只占 1 query 预算。
2. **精确 5h + 混合 7d 查询 + `AFTER INSERT` 原子触发器**：
   - 5h 窗口精确到秒，直接走 `usage_events` 覆盖索引 `idx_usage_pool_ts`（2~6 人 5h 仅约 50~500 行），彻底消除按小时截断带来的最多 59 分钟串窗误差；
   - 7d 窗口走 `usage_hourly`（完整小时，≤ 6 人 × 2 池 × 168h = **2,016 行/次**）+ `usage_events` 单次首小时边界切片，精确到秒且将日常 D1 行读压在免费额度的 1% 以内；
   - 通过 SQLite 触发器 `trg_usage_events_after_insert`（D1 支持 `CREATE TRIGGER`）在 `INSERT OR IGNORE INTO usage_events` 真正插入新行时原子维护 `usage_hourly` 与 `usage_daily_rollups`，杜绝网络重试导致的重复累加。
3. **按目标用户隔离的分钟级 ETag**：`/v1/state` 返回 `ETag: W/"<target_user_id>-<state_version>-<floor(now/60s)>"`、`Cache-Control: private, no-cache` 与 `Vary: Authorization, Cookie`，避免管理员切换 `?user_id=` 时跨用户误命中 `304`，且命中 `304` 仅触发 `config_kv` 单行读取（1 行/次）。
4. **轻量可用模型正价预处理**：由 GitHub Actions 每日从 `models.dev/api.json`（仅官方 `google`/`anthropic` 且仅抽取 Antigravity 实际可用模型）构建 `<10KB` 的 [`resolved-prices.json`](../../schema/examples/model-prices.sample.json)，Workers Cron 仅拉取此小文件，绝不在线解析完整源 JSON。
5. **双层留存与状态持久化**：`usage_events` 默认保留 **30 天**（每日 Cron 清理）；`usage_daily_rollups` 永久留存；`member_pool_state` 持久化每成员降级迟滞与拥挤突变基线；敏感密钥（`ADMIN_TOKENS`、`group_hmac_key`）仅存 Worker Secrets。全部 16 条热查询见 [`schema/d1/queries.sql`](../../schema/d1/queries.sql)。

## 备选方案对比（Alternatives Considered）
- **Supabase Free**：连续 7 天无活动会自动暂停项目，且需额外托管前端。
- **直接用 `usage_hourly` 算 5h 窗口**：因 5h 周期起止精确到秒，小时桶会引入最高 59 分钟的跨窗偏差，不予采用。
- **在 Worker 应用层手写 `INSERT OR IGNORE` + 单独 `UPSERT usage_hourly`**：重试场景下重复 `event_id` 会导致聚合双倍计账，不予采用。

## 后果（Consequences）
- **正面**：`wrangler deploy` 一次即完成零月租后端 + PC/手机看板部署，强幂等且精确到秒。
- **约束**：新增 SQL 必须纳入 `queries.sql` 并通过 `EXPLAIN QUERY PLAN` 零 `SCAN` 断言。
