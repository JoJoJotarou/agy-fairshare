# ADR-0001: 选择 Cloudflare Workers + D1（6 表极简结构）作为后端与看板宿主

- **状态**: **Superseded** by Plan A Segmented Storage (`usage_segments` + `usage_rollups` in [`apps/server/migrations/0001_initial.sql`](../../apps/server/migrations/0001_initial.sql))
- **日期**: 2026-12-07（于 2026-12-09 由 Plan A 分段存储架构替代）

> [!NOTE]
> 本 ADR 仅保留作早期单表 `usage_events`（7 表）方案的历史决策记录。当前线上运行架构已演进为 **9 张表、0 触发器、10 个二级索引** 的分段存储方案（`usage_segments` + `usage_rollups` + `groups` + `global_kv`），完整的表结构、索引策略、去重与并发 CAS 机制以及 Cron 旋转清理逻辑请见 [`docs/DESIGN.md`](../DESIGN.md)。

## 背景
2~6 人家庭组每天总计只有几百到一千多条模型调用记录。后端需要满足：
1. **零服务器月租、随时在线**：不用租 VPS，也不会像部分免费平台那样 7 天不用就休眠；
2. **结构足够简单**：不维护复杂的触发器、小时聚合表、日汇总表和定时爬虫；
3. **稳控在 Cloudflare 免费层额度内**：Workers 每日 10 万次请求 / 10ms CPU；D1 每日 500 万行读取、10 万行写入、500MB 存储、单条 SQL 最多 100 参数、单次请求最多 50 queries。

## 决策
采用 **TypeScript + Hono on Cloudflare Workers + D1 (SQLite)**，并在同一个 Worker 内打包托管 **Preact + Vite** 响应式看板（`GET /`）：

1. **7 张表、0 触发器**（详见 [`apps/server/migrations/0001_initial.sql`](../../apps/server/migrations/0001_initial.sql)）：
   - `members`、`devices`（含每台设备的日志同步水位 `logs_flushed_until`）、`web_sessions`：管成员、设备与看板登录会话；认证查询一律联查 `members` 确保 `status != 'removed'`（管理路由再验 `role == 'admin'`）；
   - `usage_events`：按 `group_config.retention_days`（默认 30 天，允许 7~90 天）保留原始终态事件，入库即冻结 `api_usd`、`quota_multiplier`、`quota_usd`，按每句 ≤5 行（80 参数 ≤ 100）切块进单次 `db.batch()` 幂等写入；
   - `quota_windows`：固定 4 行（2 池 × 2 窗），存官方最新 15 位浮点 `remaining_pct`、`reset_at`、解耦的 `accounting_started_at` 以及满池容量 `cap_usd`；
   - `config_kv`：存群配置、模型价格与倍率、每窗校准候选状态（`cal:<pool>:<win>`）、全组状态缓存（`state_cache`，带 `valid_until` 与条件写 CAS）、`state_version`、通知去重状态，以及单条独立的设备注册码键（`enroll:<sha256>`，核销与建设备放同一 `db.batch()` 事务，并发仅成功一次且冲突不烧码）。
2. **读量预算可控 + 提醒不延迟**：
   - **看板全组汇总**：`usage_events` 上建立覆盖索引 `idx_events_pool_ts`，单条 SQL 同时汇总 7d、5h 与官方快照后的新增消耗；全组结果缓存有硬冷却（`state_cache_seconds >= 300s`，即全组每天最多重算 288 次，看板最大延迟 ≤5 分钟），且 `valid_until = min(computed_at + state_cache_seconds, next_reset_or_tail_boundary_at)` 保证不错过尾期借用开启或窗口重置，写入带条件 CAS 防止旧计算覆盖新快照。
   - **ETag 边界感知**：`/v1/state` 返回 `ETag: W/"<target_user_id>-<computed_at>-<valid_until>"`，未变返回 `304` 仅读 1 行 `config_kv`。
   - **严格提醒独立于看板缓存**：`POST /v1/ingest` 入库并推进 `state_version` 放同一事务；个人 80%/95%/100%/+3% 提醒直接走单人覆盖索引 `idx_events_user_pool_ts`（只读该成员约 50~500 行）实时触发，不等 5 分钟全组缓存。
   - **D1 读预算核算**：按每周 7,000 条事件计，288 次/天 × 7,000 行 ≈ 200 万行 + 单人提醒与 `GET /v1/breakdown`（同样独立缓存 5~10 分钟）读量合计稳压在 500 万免费限额内；上线以实测 `meta.rows_read` 为验收准绳。
3. **每日索引分批清理 Cron**：循环执行 `Q10`（每次按 `idx_events_ts` 删 500 行，直到 `meta.changes < 500`）清理超过 `retention_days` 的旧记录，并清理过期 `web_sessions`（`Q11`）和过期 `enroll:` 注册码。

## 为什么放弃旧版 12 表 + 触发器方案？
旧版为了把 7d 行读压到极限，引入了 `usage_hourly`、`usage_daily_rollups`、`AFTER INSERT` 触发器、`member_pool_state`、`calibration_anchors` 和 `notification_log`，使代码与故障面翻倍。对 2~6 人规模，**全组共享 5~10 分钟状态缓存** 就能直接把读量压进免费层，同时把表数量砍半、维护成本降到最低。
