# 管理员部署与运维指南（Cloudflare Workers + D1）

本指南面向家庭组管理员。整套云端服务（后端 API + D1 数据库 + 网页看板）部署在 **Cloudflare Workers + D1 免费版** 上，全组只需部署 **1 份**，通常完全在免费额度内运行（详见 [ADR-0001](./adr/0001-serverless-cloudflare-d1.md)）。

---

## 1. 部署前准备

1. 一个已注册的 [Cloudflare 账号](https://dash.cloudflare.com/)（无需绑定付费套餐，免费版即可创建 Workers 与 D1）。
2. 本机已安装：
   - **Node.js 20+**
   - **pnpm**（`npm install -g pnpm` 或 `corepack enable`）
   - **Git**

> `wrangler` CLI 已作为 `apps/server/package.json` 的开发依赖内置，直接通过 `npx wrangler ...` 执行即可，无需全局重复安装。

---

## 2. 拉取代码并准备配置文件

```sh
git clone https://github.com/JoJoJotarou/agy-fairshare.git
cd agy-fairshare
cp apps/server/wrangler.toml.example apps/server/wrangler.toml
```

> [!WARNING]
> **切勿将 `apps/server/wrangler.toml` 提交到公开 Git 仓库！**
> `apps/server/wrangler.toml` 里会填入你个人 Cloudflare 账号的 D1 `database_id`。如在私有 Fork 中保存，也请注意不要泄露个人账号资源 ID。

---

## 3. 创建 D1 数据库并初始化表结构

1. 登录 Cloudflare（首次运行会打开浏览器授权）：

   ```sh
   cd apps/server
   npx wrangler login
   ```

2. 创建名为 `agy-fairshare` 的 D1 数据库：

   ```sh
   npx wrangler d1 create agy-fairshare
   ```

   命令输出中会包含一段类似如下的配置：

   ```toml
   [[d1_databases]]
   binding = "DB"
   database_name = "agy-fairshare"
   database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
   ```

3. 打开 `apps/server/wrangler.toml`，将 `REPLACE_WITH_YOUR_D1_DATABASE_ID` 替换成上一步生成的真实 `database_id`（保留 `migrations_dir = "migrations"`）。

4. 对远程 D1 执行表结构迁移（共创建 **8 张表**：`groups`、`members`、`devices`、`web_sessions`、`usage_events`、`quota_windows`、`config_kv`、`global_kv`）：
   ```sh
   npx wrangler d1 migrations apply agy-fairshare --remote
   ```

---

## 4. 设置管理员口令（`ADMIN_TOKENS`）

管理员口令用于登录 Web 后台管理界面以及创建/管理家庭组（要求至少 **16 个字符**）：

```sh
# 推荐先在本地生成高强度随机口令，例如：
openssl rand -hex 24

# 写入 Cloudflare Worker Secret：
npx wrangler secret put ADMIN_TOKENS
```

> **多口令零停机轮换**：`ADMIN_TOKENS` 支持用英文逗号分隔多个口令（例如 `new-token-xxxx,old-token-yyyy`）。轮换时先同时保留新旧两个口令，确认管理员设备都切到新口令后，再更新为仅保留新口令。

---

## 5. 安装依赖、构建前端并部署

回到仓库根目录执行（`pnpm run deploy` 会带上 `--filter` 分发到 `apps/server`）：

```sh
cd ../..
pnpm install --frozen-lockfile
pnpm run deploy
```

`pnpm run deploy` 会自动完成两件事：

1. 运行 `pnpm run build`（在 `apps/web` 安装前端依赖并打包静态资源到 `apps/web/dist`）；
2. 运行 `wrangler deploy`，将 Worker API、前端静态资源以及每日定时清理 Cron（`0 3 * * *` UTC，按群配置的 `retention_days` 自动清理过期明细）一并部署上线。

部署完成后，终端会输出类似地址：
`https://agy-fairshare.<你的子域名>.workers.dev`

### 可选：绑定自定义域名（Custom Domain）

如果不想直接暴露或访问 `*.workers.dev`，可以直接为 Worker 绑定托管在 Cloudflare DNS 下的自定义域名（后端与客户端均按请求 `Host` 动态工作，无需改任何代码）：

1. 在 `apps/server/wrangler.toml` 顶部（`compatibility_date` 之后、`[assets]` 之前，确保位于 TOML 顶层）取消注释并改成你的域名：

   ```toml
   routes = [
     { pattern = "fairshare.example.com", custom_domain = true },
   ]
   # 可选：关闭默认 *.workers.dev 入口，仅允许自定义域名访问
   # workers_dev = false
   ```

2. 重新运行 `pnpm run deploy`，Cloudflare 会自动配置 DNS 记录与 TLS 证书；之后分发成员链接与 `agy-fairshare enroll --hub "https://fairshare.example.com"` 直接使用该域名即可（如果之前已在旧域名注册过设备，只需用新域名重新 `enroll` 一次）。

---

## 6. 首次打开 Web UI 完成初始化

在浏览器打开部署好的 Worker 地址（建议先通过环境变量或浏览器访问验证首页能正常打开）：

1. **输入管理员口令登录**：粘贴第 4 步设置的 `ADMIN_TOKENS`。
2. **创建家庭组**：
   - 填写家庭组名称（如 `我们家`）；
   - 选择官方订阅档位：`Pro (1x)`、`Ultra (5x)`、`Ultra (20x)`；
   - 选择统计时区（默认 `Asia/Shanghai`）。
3. **添加家庭成员（2~6 人）**：
   - 进入「成员与份额」，点击「+ 添加成员」；
   - 输入成员昵称与该成员用于家庭订阅的 **Google 邮箱**（邮箱仅在成员本机做白名单比对，不用于向 Google 发起任何请求）；
   - 设置份额模式（默认全员均分，也可切换自定义权重；休假成员可暂时把份额设为 `0`）。
4. **分发专属链接与设备注册码**：
   - 添加成员后，系统会生成该成员的**专属看板链接**，直接复制发给家人，家人用手机或电脑浏览器点开即可免密进入；
   - 成员打开专属链接后，可在看板内直接查看引导并自助生成/使用设备接入命令；管理员也可以在「成员与份额」或「设备管理」为其签发一次性设备注册码。
5. **按需配置群提醒与公平参数（「组设置」）**：
   - **预警阈值与群机器人通知**：支持 **企业微信 Webhook**、**飞书 Webhook**（可选加签密钥）、**Telegram Bot**（Bot Token + 负整数群 `Chat ID`）和**通用 Webhook**。保存后可点击测试按钮验证是否正常推送。
   - **7 日末期余量共享**：**默认关闭**（仅作用于 7 日窗口；5 小时窗口不开放末期共享）。如果你们希望在 7 天周期重置前最后 `1~72` 小时内放开个人上限、大家共同消耗未用完的余量以免清零浪费，可以在「组设置」里手动开启。

---

## 7. 日常升级与 D1 备份

### 安全升级 Hub

```sh
cd agy-fairshare
git pull
pnpm install --frozen-lockfile
cd apps/server
npx wrangler d1 migrations apply agy-fairshare --remote
cd ../..
pnpm run deploy
```

### 导出 D1 数据库备份

```sh
cd agy-fairshare/apps/server
npx wrangler d1 export agy-fairshare --remote --output=backup-$(date +%F).sql
```

> 请妥善保管导出的 `.sql` 备份文件（其中包含设备哈希、成员配置及历史统计），切勿提交到公开仓库。
