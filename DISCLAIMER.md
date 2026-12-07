# 免责声明与合规声明 / Disclaimer & Compliance Notice

> **重要提示 / Important Notice**：`agy-fairshare` 是面向 2~6 人家庭组亲友协作的独立开源社区工具。

---

## 中文声明

### 1. 非官方隶属关系
- 本项目与 **Google LLC**、**Google Antigravity**、**Google One**、**T3 Code** 或其关联方**无任何隶属、赞助或官方背书关系**；文中提及商标均归原权利人所有。

### 2. 本地数据来源与合规红线
- 本项目通过两类只读机制本地工作：
  1. 官方 CLI 与生命周期机制（`agy usage --json`、可选链式 `statusLine`、`hooks.json`）；
  2. 只读本地非凭证状态或半结构化本地产物（`.system_generated/logs/transcript.jsonl`、`app_storage.json`、`state.vscdb` 非 Token 邮箱键、`~/.t3/userdata/settings.json` 与 `~/.t3/caches/<id>.json`；CLI 与 T3 Code 在默认 `auto_id_token_email` 模式下仅内存核对 `id_token_email` 计算群 HMAC 后丢弃，亦可切为 `statusline_only` / `instance_id_allowlist` 完全不读取认证文件）。上述局部内部文件随官方版本更新可能失效，维护者不承诺向后兼容。
- **严禁行为**：不抓包或逆向未公开私有服务端接口；不读取、存储或上传任何 Google Access/Refresh Token、Keychain、Cookie 或 `secrets/`；不绕过官方速率限制或权限控制；不上传源代码、Prompt 原文或本地文件路径。

### 3. 用户责任与功能边界
- 使用者须自行确保符合 Google 服务条款与家庭组使用政策；禁止用于商业转租、多租户分发等违规场景。
- 明确**不支持不追踪付费 AI Credits**；建议管理员在账户设置中关闭 AI Credit Overages 以免意外扣费。

### 4. 估算性质与无担保声明（MIT "AS IS"）
- 所有百分比、剩余时间及等效 API 美元估值（`$`）均为基于本地日志与周期校准的**协作参考估算**，不构成官方账单或可用性承诺。软件按 [`LICENSE`](./LICENSE)（MIT）以「现状（AS IS）」提供，不附带任何明示或暗示担保。

---

## English Notice

1. **No Affiliation**: `agy-fairshare` is an independent open-source project and is **not** affiliated with or endorsed by Google LLC, Google Antigravity, or T3 Code.
2. **Read-Only Local Boundaries**: Works via official CLI/plugin surfaces (`agy usage --json`, optional chained `statusLine`, `hooks.json`) and read-only local artifacts (`transcript.jsonl`, `app_storage.json`, non-token email lookup in `state.vscdb`, T3 `settings.json` and `caches/<id>.json`; optional `auto_id_token_email` on CLI & T3 hashes only `id_token_email` in memory and can be switched to strict `statusline_only` / `instance_id_allowlist` to skip auth files altogether). Undocumented local file layouts may change across client updates. Never stores/transmits OAuth secrets, Keychain items, cookies, source code, prompts, or raw file paths.
3. **Scope & Compliance**: Users are responsible for complying with Google Terms of Service (2–6 member family sharing). Commercial resale and paid **AI Credits** tracking are explicitly out of scope.
4. **Best-Effort Estimates (MIT "AS IS")**: Quota percentages and USD API equivalents are advisory only, provided "AS IS" under the [MIT License](./LICENSE) without warranty of any kind.
