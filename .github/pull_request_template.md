## 变更摘要 / Summary

<!-- 简述本 PR 做了什么、为什么这样改 -->

## 变更类型 / Type of Change

- [ ] 文档（`docs/`、`README*.md`）
- [ ] 共享契约 / 数据库 DDL（`packages/shared/src/schemas.ts`、`apps/server/migrations/0001_initial.sql`）
- [ ] 新功能（`feat`）
- [ ] 修复（`fix`）

## 开源规范与红线自检 / Checklist

- [ ] **契约先行**：接口或结构改动已同步更新 `packages/shared/src/schemas.ts` 与相关 `docs/`
- [ ] **隐私边界**：`UsageEventInputSchema`（`z.strictObject`）仍不含代码/Prompt/文件路径/OAuth 凭证
- [ ] **作用域边界**：支持 2~6 人家庭组；未引入付费 AI Credits、未引入跨周借用区/欠账机制
- [ ] **D1 性能**：如涉及数据库查询，已确认命中索引、无全表 `SCAN`
- [ ] **本地验证**：已通过 `pnpm check && pnpm check:go` 门禁检查
