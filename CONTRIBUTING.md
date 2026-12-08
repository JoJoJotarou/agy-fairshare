# 贡献指南 / Contributing Guide

欢迎参与 `agy-fairshare`！本项目严格执行 **「文档先行、契约先行（Docs-First & Contract-First）」**。

## 协作流程

1. **架构或算法变更，先更新文档与 ADR**：
   - 重大变更须先在 [`docs/adr/`](./docs/adr/README.md) 新增或更新 ADR，并同步更新 [`docs/DESIGN.md`](./docs/DESIGN.md) 与 [`docs/USER_GUIDE_CONCEPT.md`](./docs/USER_GUIDE_CONCEPT.md)。
2. **字段、接口或表结构变更，先更新 `schema/`**：
   - JSON 结构定义在 `schema/json/`，示例在 `schema/examples/`；
   - Hub API 接口定义在 [`schema/openapi/hub-api.v1.yaml`](./schema/openapi/hub-api.v1.yaml)；
   - Cloudflare D1 表结构与查询清单定义在 [`hub/migrations/0001_initial.sql`](./hub/migrations/0001_initial.sql) 与 [`schema/d1/queries.sql`](./schema/d1/queries.sql)。
3. **红线原则（PR 必拒项）**：
   - ❌ 引入付费 **AI Credits** 追踪、**借用区（Borrowing Zone）** 或跨周欠债；
   - ❌ 将成员人数写死为固定人数（必须支持 **2~6 人**与 `weight >= 0`）；
   - ❌ 上传代码正文、Prompt 原文、本地路径，或读取/外传 OAuth `access_token` / `refresh_token` / Keychain / `secrets/`；
   - ❌ 通配读取 `logs/chunks/`、重复统计 `transcript_full.jsonl` 或未先排除 `*BYOM*`；
   - ❌ 逆向非官方微信/私人协议、引入 D1 全表 `SCAN` 查询或绕过 `DeviceBearerAuth` 身份校验。

---

## PR 自检清单

运行仓库校验脚本即可一键覆盖下列全项：
```bash
python3 scripts/validate-contracts.py
```
1. **Schema 与数学**：8 份 Schema 与 6 份示例通过严格类型/范围/字段与数学自洽校对（`usage-event.schema.json` 保持 `"additionalProperties": false`）。
2. **D1 触发器与索引校验**：`schema/d1/0001_initial.sql` 通过 `AFTER INSERT` 触发器防重测试，`schema/d1/queries.sql` 全 16 条热查询 `EXPLAIN QUERY PLAN` 命中 `SEARCH ... USING INDEX`（零 `SCAN`）。
3. **SVG 规范**：`docs/assets/*.svg` 仅用 CSS `@keyframes`，含 `prefers-color-scheme: dark` 与 `prefers-reduced-motion: reduce`，禁止 `<script>`、SMIL `<animate>` 与外链。
4. **YAML & Markdown**：OpenAPI / Issue 模板通过 `YAML.safe_load`，Markdown 相对路径无断链。
