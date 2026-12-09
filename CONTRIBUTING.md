# 贡献指南 / Contributing Guide

欢迎参与 `agy-fairshare`！本项目严格执行 **「文档先行、契约先行（Docs-First & Contract-First）」**。

## 协作流程

1. **架构或算法变更，先更新文档与 ADR**：
   - 重大变更须先在 [`docs/adr/`](./docs/adr/README.md) 新增或更新 ADR，并同步更新 [`docs/DESIGN.md`](./docs/DESIGN.md) 与 [`docs/USER_GUIDE_CONCEPT.md`](./docs/USER_GUIDE_CONCEPT.md)。
2. **字段、接口或表结构变更，先更新单一契约源**：
   - 前后端与 API 校验契约统一定义在 [`packages/shared/src/schemas.ts`](./packages/shared/src/schemas.ts)；
   - Cloudflare D1 表结构定义在 [`apps/server/migrations/0001_initial.sql`](./apps/server/migrations/0001_initial.sql)（8 张表、0 触发器、全部热查询须命中索引 `0 SCAN`）。
3. **红线原则（PR 必拒项）**：
   - ❌ 引入付费 **AI Credits** 追踪、**借用区（Borrowing Zone）** 或跨周欠债；
   - ❌ 将成员人数写死为固定人数（必须支持 **2~6 人**与 `weight >= 0`）；
   - ❌ 上传代码正文、Prompt 原文、本地路径，或读取/外传 OAuth `access_token` / `refresh_token` / Keychain / `secrets/`；
   - ❌ 通配读取 `logs/chunks/`、重复统计 `transcript_full.jsonl` 或未先排除 `*BYOM*`；
   - ❌ 逆向非官方微信/私人协议、引入 D1 全表 `SCAN` 查询或绕过 `DeviceBearerAuth` 身份校验。

---

## PR 自检清单

运行根目录一键门禁即可覆盖全仓检查：
```bash
pnpm check && pnpm check:go
```
1. **代码规范与类型**：`oxlint`、`oxfmt --check`、`tsc --noEmit`（全 workspace）与 `gofmt` / `go vet` / `golangci-lint` 全绿。
2. **契约、数学与跨语言 E2E**：`packages/shared` Zod 严格校验、Vitest 648 组双窗公平性不变量、SQLite `0 SCAN` 索引测试与 Go CLI → HTTPS Server 跨语言 E2E 全部通过。
3. **仓库卫生（`scripts/check-repo.mjs`）**：`plugin/plugin.json` 与 `hooks.json` 合规、`docs/assets/*.svg` 仅用 CSS `@keyframes`（含暗色与 `prefers-reduced-motion`、禁止 `<script>`/外链）、Markdown 相对链接无断链。
