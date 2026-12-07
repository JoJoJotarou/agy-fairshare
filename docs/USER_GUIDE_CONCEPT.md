# 使用与体验指南（概念预览）

`agy-fairshare` 由三部分组成，**1 人部署云端，全组免手工日常使用**：
1. **云端 Hub + 内置 Web 看板**：部署在个人 Cloudflare Workers + D1 上，自带 PC / 手机双端响应式看板（`GET /`）。
2. **本机 Go 后台服务（`agy-fairshare`）**：安装在成员各台设备（macOS / Windows / Linux / SSH），自动监听 4 种客户端、自动扫描 T3 Code 多账号实例，并把状态快照写入本地 **`state.json`**（如 `/Users/<user>/.agy-fairshare/state.json`）。
   - **什么是 `state.json`？**：后台服务从云端同步到本地的状态快照，可选插件 Hook 直接读取它，零网络延迟。
3. **可选 Antigravity Plugin**：安装后（原生插件根目录含 `hooks.json`）在每轮对话首步 `<50ms` 读取本地快照并按 `1s` Fail-Open 渲染温和卡片（即使不装，记账、Web 看板和群通知依然完整可用）。

---

## 1. 几分钟快速上线流程

### 第一步：家庭组管理员一次性部署云端
1. 部署 Cloudflare Workers + D1，设置管理员秘钥与群组 `group_hmac_key`（Worker Secrets），并配置成员（2~6 人，支持自定义权重，休假成员可将权重设为 `0` 暂停分配）。
2. （可选）如需用 Google 一键登录 Web 看板，填入 `GOOGLE_CLIENT_ID/SECRET`（保持 `Testing` 模式、仅申请 `openid email` 并把 2~6 个成员 Gmail 加入 `Test Users`，免公开审核）；否则直接使用管理员口令或专用 `web_login` 邀请链接登录（兑换后持久化为 HttpOnly 会话 Cookie）。
3. 云端通过每日 GitHub Actions 预处理源自动同步 Antigravity 实际可用模型的标准 API 正价，无需手填价格表。

### 第二步：成员本机一键接入（T3 Code 零手动配置）
1. 在需要计量的设备安装 `agy-fairshare` 并用管理员发放的**单次 `device_enroll` 邀请码**完成接入（路径均自动展开为绝对路径，不依赖 `~`）：
   ```bash
   agy-fairshare enroll --hub https://<your-worker>.workers.dev --invite <24+_char_invite>
   ```
2. 向导自动配置全 4 端，无需手动挑选哈希目录：
   - **`antigravity-app` & `antigravity-ide`**：自动监听本地日志与非凭证登录状态；
   - **`antigravity-cli`**：若装有 `agy >= 1.5.22` 且登录号经内存 `id_token_email` HMAC（或 `statusLine`）验真属于家庭组，自动担任空闲校准探针；
   - **`t3-code`（多账号全自动识别 + 缓存优先校准）**：后台自动读取 T3 Code `settings.json` 的 `providerInstances` map（`enabled !== false` 及内置默认实例），跳过代理与独立 API Key 实例并算出 `sha256(id)`，通过内存 `id_token_email` HMAC（或 `instance_id_allowlist`）识别家庭账号；校准优先只读新鲜 `~/.t3/caches/<instanceId>.json`（零子进程），过期时再降级复用 `<instance_dir>/usage-home/` 零复制调用 `agy usage --json`。

---

## 2. 日常看到的双标尺与提醒

打开 Web 看板（电脑或手机书签）可随时查看：
1. **第一把尺（公平占用与加权注水动态上限）**：显示你在当前 5 小时 / 7 天周期内占全组的 `%` 及可用上限。5h 周期仅在有人发起首条请求时才开始计时（没人用时保持 `idle` 待机不倒计时）；激活后前 2 小时强护离线队友未用完的保底份额，若某成员本周 7d 额度已耗尽则会提示 `weekly_limit_reached` 且不再锁定新的 5h 保底；多成员并发活跃时按加权注水严格守恒 $\le 100\%$；真实可用余量取 5h 与 7d 两者较小值。
2. **第二把尺（官方水位线）**：组内任一账号验真的 T3 缓存或 CLI 探针自动上报官方剩余 `%` 与精确 `reset_at`，Hub 通过冷启动直跳 + 30 分钟延迟精确差分 EWMA 自动对齐 AI Pro / AI Ultra 真实容量。
3. **订阅回本参考（$）与 4 端占比**：汇总个人/全组等效标准正价美元估值（仅作回本参考，无扣费）及 **App / IDE / CLI / T3 Code** 各端分布；若有无法验明归属的设备记录，会直接在看板标注 `unverified_account_events`，绝不静默丢掉数据。
