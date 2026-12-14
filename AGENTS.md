# AGENTS.md — `agy-fairshare` 协作与领域约束

本文件面向所有在本仓库工作的 AI Agent 与协作者，定义**不可妥协的外部事实校验原则**、**Google 家庭组真实业务规则**以及**仓库核心契约与门禁**。

---

## 1. 最高协作原则：外部平台规则绝不盲信（必须主动核验与质疑）

用户口述需求、Bug 描述或旧文档中涉及的**外部平台规则与限制**（包括但不限于 Google Family Group、Google One、Antigravity / Cloud Code 配额机制、Cloudflare Workers / D1、各桌面客户端本地存储格式等），**可能存在记忆偏差或官方改版**。

**所有 Agent 必须遵守以下硬性工作流：**

1. **绝不盲目照搬实现**：当某个需求、Bug 修复或数据模型变更隐含了外部平台前置条件（例如「同一个 Google 邮箱同时加入多个家庭组」「某客户端默认落盘 OAuth 文件」「某平台允许直接转让管理员」），**必须先核对下文领域事实基线或主动查证官方文档**。
2. **发现冲突立即叫停并指出**：如果用户的描述或既有假设与外部平台真实规则冲突，**必须在动代码之前直接质疑并说明事实依据**，同时分析「用户在现实中真正想解决的场景是什么」，给出符合真实世界约束的建模选项，等用户拍板后再实施。
3. **方案未获用户明确敲定前禁止动代码**：当需求、UI 改版或架构方案仍处于讨论阶段、存在待选方案或用户尚未明确拍板时，**绝不得提前修改业务代码或启动实现子任务**；必须等用户明确确认方案后再动手实施。
4. **事实基线随查证更新**：若外部平台官方规则发生变化且已通过官方文档核实，应同步更新本文件与对应 ADR / 设计文档。

---

## 2. Google Family Group 与 Google One AI 共享真实规则（领域事实基线）

`agy-fairshare` 的核心业务载体是 **Google One（AI Pro / AI Ultra）通过 Google 家庭组共享 Antigravity 配额**。任何角色体系、成员校验、会话登录与多组架构设计，都必须尊重以下 Google 官方规则：

### 2.1 Google 家庭组硬性约束

1. **单账号单家庭组（1 Google Account ≤ 1 Active Family Group）**
   - 同一个 Google 账号（`google_email`）在同一时刻**只能属于 1 个 Google 家庭组**，**不可能**同时加入两个活跃的 Google 家庭组。
   - 若要加入另一个家庭组，必须先退出当前家庭组。
2. **人数上限：最多 6 人（1 + 5）**
   - 每个 Google 家庭组最多 **6 名成员**：**1 名家庭管理员（Family Manager）** + 最多 **5 名普通家庭成员**。
   - 系统不得把成员数写死为 6 人，必须支持 **2~6 人**灵活配置（含暂停/零权重成员）。
3. **跨组切换 12 个月冷却期（仅作外部背景知悉，本项目不管）**
   - 涉及付费家庭订阅（如 Google One、YouTube Premium、Google Play 家庭媒体库）时，Google 侧对成员退出并切换到**另一个不同家庭组**有 12 个月仅限 1 次的冷却限制。
   - **项目边界**：这是 Google 平台侧强制规则，`agy-fairshare` 管不了、也不在系统内追踪或拦截该冷却期。
4. **家庭管理员（Family Manager）不可直接转让**
   - Google 官方不支持直接将 Family Manager 角色转让给组内其他成员。若需更换管理员，只能由原管理员删除/解散家庭组，再由新管理员新建家庭组并重新邀请成员。
5. **成员隐私隔离**
   - 家庭成员共享订阅权益与共享额度，但个人 Drive / Photos / Gmail 等私人文件彼此不可见；对应到 `agy-fairshare`，也严格禁止上传或暴露任何 Prompt 原文、代码正文、本地路径或 OAuth 凭证。

### 2.2 Google One AI / Antigravity 配额共享机制

1. **全家共用一个共享配额池（Pooled Quota）**
   - Google AI Pro / AI Ultra（含 5x / 20x 档位）通过 Google 家庭组共享 Antigravity 时，**所有家庭成员共同消耗同一份家庭池配额**，并非每人独立发池。
   - 配额按模型族拆分为 **Gemini 池**与 **3P（第三方模型）池**，各自包含 **5H 滑动/短窗**与 **7D 周窗**。
2. **官方仅暴露全组剩余水位，不暴露个人明细**
   - 官方配额接口只返回全家合计剩余百分比，不会区分每位成员各自的消耗；因此需要成员在各自设备运行本机采集器（`collector/`），将脱敏后的 Token 统计上报到 Hub，再由 Hub 按约定权重计算公平份额。

### 2.3 对 `agy-fairshare` 架构建模的直接推论

- **部署者即多家庭组运维者（Single Operator Hosting N Family Groups）**：
  - 谁部署了本项目的 Cloudflare Worker Hub（持有 `ADMIN_TOKENS`），默认就是由该部署者运维自己开设的 N 个 Google 家庭组，不需要额外拆分「单组第三方管理员」体系。
  - 部署者内置为全局人员（`person_id = 'operator'`，`is_operator = 1`），使用 `ADMIN_TOKENS` 登录（不签发成员登录链接），其全局昵称在首次创建家庭组或个人资料中设置后跨所有家庭组复用。
- **「人员（`persons`）→ 邮箱库（`person_emails`）→ 家庭组席位（`members`）」三层解耦模型**：
  - **自然人（`persons`）**：代表现实中的同一个人，全站拥有统一的 `display_name`、**唯一的全局登录链接（`persons.web_token_hash`）** 与跨组偏好（`prefs_json`）。换任何设备打开这一条链接即可看到并切换其加入的全部活跃家庭组。
  - **邮箱库（`person_emails`）**：1 个人可持有 N 个不同的 Google 邮箱，每个邮箱全站只归属 1 个人，且**同一时刻最多绑定 1 个活跃家庭组**（符合 Google「1 邮箱 ≤ 1 家庭组」硬约束；成员被移出或家庭组归档后该邮箱自动恢复空闲）。
  - **家庭组席位（`members`）**：归属某具体家庭组，关联 `person_id` 与该组专用的 `google_email`（同一人在同一家庭组内不可重复入组）；本机采集器（`collector/`）与 `DeviceBearerAuth` 仍严格按组内席位 `(group_id, user_id)` 和对应 Gmail 运作，无需改动采集端架构。

---

## 3. 项目结构、契约源与红线速查

- **文档与设计**：
  - 协作规范与 PR 自检：[CONTRIBUTING.md](./CONTRIBUTING.md)
  - 完整系统与算法设计：[docs/DESIGN.md](./docs/DESIGN.md)
  - 外部平台线上实测行为基线（配额预扣退还、滚动周期、日志覆盖等）：[docs/OBSERVED_PLATFORM_BEHAVIORS.md](./docs/OBSERVED_PLATFORM_BEHAVIORS.md)
  - 4 端零日志账号归属原理：[docs/ACCOUNT_ATTRIBUTION.md](./docs/ACCOUNT_ATTRIBUTION.md)
  - 部署与运维手册：[docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md)
- **单一契约源**：
  - 前后端共享类型与 Zod 校验：[packages/shared/src/schemas.ts](./packages/shared/src/schemas.ts)、[packages/shared/src/types.ts](./packages/shared/src/types.ts)
  - D1 数据库表结构与索引：[apps/server/migrations/](./apps/server/migrations/)（所有热查询必须命中索引，`0 SCAN`）
- **不可触碰的红线**：
  - 禁止引入付费 AI Credits 追踪、借用区（Borrowing Zone）或跨周欠债；
  - 禁止写死固定成员人数（必须支持 2~6 人与 `weight >= 0`）；
  - 禁止上传/外传代码正文、Prompt 原文、本地路径、OAuth `access_token` / `refresh_token` / Keychain / `secrets/`；
  - 禁止引入 D1 全表 `SCAN`、绕过 `DeviceBearerAuth` 或破坏 `scripts/check-repo.mjs` 约束。
- **提交前统一门禁**：
  ```bash
  pnpm check && pnpm check:go
  ```
