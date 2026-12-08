<div align="center">

# agy-fairshare

**给 2~6 人 Google Antigravity 家庭组用的透明记账与额度提醒工具**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Schema Spec](https://img.shields.io/badge/Contracts-JSON%20Schema%20%2B%20OpenAPI-success.svg)](./schema/README.md)
[![Free Hosting](https://img.shields.io/badge/Backend-Cloudflare%20Workers%20%2B%20D1-F38020.svg)](./docs/adr/0001-serverless-cloudflare-d1.md)

[它是怎么算的](./docs/DESIGN.md) · [上手流程](./docs/USER_GUIDE_CONCEPT.md) · [隐私说明](./docs/PRIVACY.md) · [数据契约](./schema/README.md) · [English](./README.en.md)

</div>

---

## 这个工具解决什么问题？

2~6 个人合用一份 Google One（AI Pro / AI Ultra）家庭组订阅时，大家共享同一个 Antigravity 额度池（分 **Gemini 池** 和 **Claude 3P 池**，各自都有 **5 小时** 和 **7 天** 两个周期）。

官方界面只显示「全家一共还剩多少 `%`」，不显示每个人各用了多少。于是很容易出现两种尴尬：
- 额度提前见底，谁也说不清是谁用超了；
- 有人一直用耗额更高的模型（比如 `Gemini 4 Carbon`），光看请求次数根本看不出差距。

> **当前仓库阶段**：已完成数据契约、数据库表结构与公平规则设计，即将进入 `hub/` 与 `collector/` 代码实现。

`agy-fairshare` 做的事很简单：**在每人电脑上装一个轻量后台程序，只记录模型和 Token 数量，汇总到一个全家人都能打开的网页看板，算清楚每人用了多少、还剩多少，快超额时提前提醒。**

---

## 一句话看懂怎么算

<div align="center">
  <img src="./docs/assets/architecture-flow.svg" alt="agy-fairshare 工作流程" width="840"/>
</div>

1. **只传数字，不传内容**：后台程序只读取本地对话日志里的「时间、客户端、模型名、Token 数」，绝不上传聊天内容、代码、文件路径或账号密码。
2. **折算成大家都懂的美元（`$`）**（用于记账和计算额度，不涉及真实扣费）：
   - **估算金额（`api_usd`）**：按公开 API 单价估算出的用量金额；
   - **计额金额（`quota_usd`）**：再乘上平台内部扣额倍率（例如 `Gemini 4 Carbon` 实测按标价 `3×` 扣池，其它模型按 `1×`，管理员随时可改）。
3. **除以满池容量 `C`，得出每人占总池的 `%`**：
   - 第 1 天按家庭套餐档位预设满池容量（Pro `1×`、Ultra `5×`、Ultra `20×`）；
   - 运行后后台攒够 **3 段干净样本** 自动取中位数把 `C` 锁准，之后不再乱飘；
   - 官方已用与全组账本之间的差值（可能来自未接入设备、短时预扣或预设偏差），**不会摊到已装机成员头上**，看板单独显示「未上报差额 `%`」。
4. **先守 7 天，再分 5 小时，最后一点时间开放借用**：
   - 平时每人守住自己的约定份额（例如 3 人组每人 `33.3%`）；
   - **7 天份额用完的人，新 5 小时不再分新额度**，剩余的 5 小时池自动按比例分给还有 7 天额度的家人；
   - 只在 **5 小时最后 1 小时**、**7 天最后 24 小时** 放开剩余额度共享借用，避免到期浪费。
5. **严格提醒，不放任超额**：
   - 非借用期按个人份额进度划分：`80% ≤ 进度 < 95%` 提前提醒 → `95% ≤ 进度 < 100%` 临近提醒 → `≥ 100%` 立刻告警 → 超过 100% 还在继续用时，每多用 **3% 个人份额**（或每 10 分钟）再次追告。

---

## 整体由哪几部分组成？

| 部分 | 装在哪 | 做什么用 |
| :--- | :--- | :--- |
| **本机采集程序（Go 单文件）** | 每位成员的电脑（macOS / Windows / Linux / SSH） | 自动监听 App / IDE / CLI / T3 Code 四个端；复用 T3 本地配额缓存；断网休眠自动补传；支持手动 `backfill` 补报历史 |
| **云端服务 + 网页看板** | 免费 Cloudflare Workers + D1（全组只部署 1 份，6 张表） | 汇总全组用量、算清双窗额度、发送群提醒；电脑和手机浏览器直接打开 `GET /` 看账本 |
| **可选对话插件（Plugin）** | 装在 Antigravity 插件目录（不装也完全不影响记账和看板） | 发消息前只读本地快照，在界面里顺手显示一句剩余额度提示，不联网、不耗 Token |

---

## 隐私红线

<div align="center">
  <img src="./docs/assets/privacy-boundary.svg" alt="隐私边界" width="840"/>
</div>

- 本机只配置一份本地家庭邮箱白名单；同一台电脑切到个人号、公司号或自带 API Key（BYOM）时自动暂停上报，邮箱本身绝不上传到服务器。
- 详细边界见 [PRIVACY.md](./docs/PRIVACY.md)。

---

## 文档目录

- **核心原理与算例**：[`docs/DESIGN.md`](./docs/DESIGN.md)（不看代码也能看懂全部规则）
- **4 端账号识别与防串账原理**：[`docs/ACCOUNT_ATTRIBUTION.md`](./docs/ACCOUNT_ATTRIBUTION.md)（通俗讲清 App / IDE / CLI / T3 切号怎么不串账）
- **安装与日常使用**：[`docs/USER_GUIDE_CONCEPT.md`](./docs/USER_GUIDE_CONCEPT.md)
- **隐私与合规**：[`docs/PRIVACY.md`](./docs/PRIVACY.md) · [`docs/COMPLIANCE.md`](./docs/COMPLIANCE.md) · [`SECURITY.md`](./SECURITY.md)
- **架构决策记录**：[`docs/adr/README.md`](./docs/adr/README.md)
- **数据契约与校验脚本**：[`schema/README.md`](./schema/README.md) · [`scripts/validate-contracts.py`](./scripts/validate-contracts.py)
