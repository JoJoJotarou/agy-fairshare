## 变更摘要 / Summary

<!-- 简述本 PR 做了什么、为什么这样改 -->

## 变更类型 / Type of Change

- [ ] 文档 / 图解 / ADR（`docs/`）
- [ ] 数据契约 / 接口 / 数据库 DDL（`schema/`）
- [ ] 新功能（`feat`）
- [ ] 修复（`fix`）

## 开源规范与红线自检 / Checklist

- [ ] 遵守 Docs-First & Contract-First：接口或结构改动已同步更新 `schema/` 与 `docs/`
- [ ] **隐私边界**：`usage-event.schema.json` 仍保持 `"additionalProperties": false`，绝未包含代码/Prompt/文件路径/OAuth 凭证
- [ ] **作用域边界**：支持 2~6 人家庭组；未引入付费 AI Credits、未引入跨周借用区/欠账机制
- [ ] **D1 性能**：如涉及数据库查询，已通过 `EXPLAIN QUERY PLAN` 确认命中索引、无全表扫描
- [ ] **本地验证**：已验证 JSON/YAML 语法、SQLite DDL、SVG 规范及 Markdown 链接无误
