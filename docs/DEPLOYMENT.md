# 管理员部署与运维指南（Cloudflare Workers + D1）

本指南面向站点运维者（部署者）。`agy-fairshare` 采用 **Single Operator Hub** 模式：只需部署 **1 份** Cloudflare Workers + D1 服务，即可托管 `1..N` 个独立 Google 家庭组（每组 2~6 人），并在免费版额度内稳定运行。

---

## 1. 部署方式选择

### 方式 A：Cloudflare 一键部署（推荐）

无需在本地安装 Node.js 或 Wrangler，直接点击按钮即可在 Cloudflare 网页端完成克隆仓库、自动新建并绑定 D1 数据库、填入 `ADMIN_TOKENS` 口令、建表迁移与部署上线：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/JoJoJotarou/agy-fairshare)

部署完成后，如需绑定自定义域名，可在 Cloudflare Dashboard 对应 Worker 的 **Settings → Domains & Routes** 中直接添加，然后跳至 [第 6 节：首次打开 Web UI 完成初始化](#6-首次打开-web-ui-完成初始化)。

### 方式 B：本地命令行手动部署（准备工作）

1. 一个已注册的 [Cloudflare 账号](https://dash.cloudflare.com/)（免费版即可创建 Workers 与 D1）。
2. 本机已安装：
   - **Node.js ≥ 22.13.0**（满足 `wrangler` 4.x 与内置 `node:sqlite` 测试要求）
   - **pnpm 10**（可通过 `corepack enable` 或 `npm install -g pnpm` 启用）
   - **Git**

> 请先在仓库根目录执行 `pnpm install --frozen-lockfile` 安装工作区依赖，再使用本地内置的 `pnpm exec wrangler ...`，避免在未安装依赖前直接调用全局 `wrangler`。

---

## 2. 拉取代码、安装依赖并准备本地配置

仓库根目录内置了单份公开配置 [`wrangler.jsonc`](../wrangler.jsonc)（供 Cloudflare 一键部署与自动建库使用）。手动命令行部署时建议复制一份本地私有配置 `wrangler.local.jsonc`：

```sh
git clone https://github.com/JoJoJotarou/agy-fairshare.git
cd agy-fairshare
pnpm install --frozen-lockfile
cp wrangler.jsonc wrangler.local.jsonc
```

> [!WARNING]
> **切勿将 `wrangler.local.jsonc` 或包含你个人 `database_id` 的配置提交到公开 Git 仓库！**
> `wrangler.local.jsonc` 已加入 `.gitignore`，避免误提交私有 D1 ID 或自定义域名。

---

## 3. 创建 D1 数据库并应用初始迁移

`v0.1.0` 起为干净的初始基线 Schema（[`apps/server/migrations/0001_initial.sql`](../apps/server/migrations/0001_initial.sql)）：

1. 在仓库根目录登录 Cloudflare（首次运行会打开浏览器授权）：

   ```sh
   pnpm exec wrangler login
   ```

2. 创建名为 `agy-fairshare` 的 D1 数据库：

   ```sh
   pnpm exec wrangler d1 create agy-fairshare
   ```

   将终端输出中的真实 `database_id` 添加到 `wrangler.local.jsonc` 的 `d1_databases[0]` 中（保留 `"binding": "DB"` 与 `"migrations_dir": "apps/server/migrations"`）。

3. 对远程 D1 执行初始迁移：

   ```sh
   pnpm exec wrangler d1 migrations apply DB --remote -c wrangler.local.jsonc
   ```

---

## 4. 设置管理员口令（`ADMIN_TOKENS`）

管理员口令用于以全局运维者（`operator`）身份登录 Web 后台并创建、管理所有家庭组（要求至少 **16 个字符**）：

```sh
# 建议先生成高强度随机口令：
openssl rand -hex 24

# 写入 Cloudflare Worker Secret：
pnpm exec wrangler secret put ADMIN_TOKENS -c wrangler.local.jsonc
```

> **多口令零停机轮换**：`ADMIN_TOKENS` 支持用英文逗号分隔多个口令（如 `new-token,old-token`）。轮换时先保留新旧两个口令，确认所有管理员设备切换后再更新为仅保留新口令。

---

## 5. 构建前端并部署上线

在仓库根目录执行构建与部署（打包 `apps/web/dist` 并部署 Worker API、静态资源与每日 UTC `03:00` 过期清理 Cron）：

```sh
pnpm run build
pnpm exec wrangler deploy -c wrangler.local.jsonc
```

部署完成后终端会输出访问地址，例如：`https://agy-fairshare.<你的子域名>.workers.dev`。

### 可选：绑定自定义域名（Custom Domain）

如果希望使用托管在 Cloudflare DNS 下的自有域名：

1. 在 `wrangler.local.jsonc` 顶层添加 `routes`（或直接在一键部署后的 Cloudflare Dashboard 后台配置）：

   ```jsonc
   "routes": [
     { "pattern": "fairshare.example.com", "custom_domain": true }
   ],
   // 可选：关闭默认 *.workers.dev 入口
   "workers_dev": false
   ```

2. 重新运行 `pnpm exec wrangler deploy -c wrangler.local.jsonc`，Cloudflare 会自动配置 DNS 与 TLS 证书；后续成员看板链接与 `agy-fairshare enroll --hub "https://fairshare.example.com"` 直接使用该域名即可。

> [!TIP]
> **中国大陆直连遇到 TLS 握手 `Connection reset by peer` 时**：
> 若 `curl -v --noproxy '*' https://你的域名/v1/health` 卡在 `Server hello` 后重置，而加 `--tls-max 1.2` 返回 `200`，可在 Cloudflare Dashboard 选中该域名调整：
> 1. **SSL/TLS → 边缘证书**：关闭 **TLS 1.3**、关闭 **ECH**，并将 **最低 TLS 版本** 设为 **TLS 1.2**；
> 2. **网络（Network）**（或 Speed → Optimization）：关闭 **HTTP/3（QUIC）**；
> 3. 若所在网络直连仍不稳定或仅本地代理可用，可为本机采集器显式指定代理：`agy-fairshare enroll --proxy <url>` 或 `agy-fairshare proxy set <url|direct>`（`agy-fairshare proxy clear` 恢复自动探测）。

---

## 6. 首次打开 Web UI 完成初始化

在浏览器打开部署好的 Worker 地址（支持右上角/侧边栏切换 **中文 / EN** 及浅色/深色主题）：

1. **使用 `ADMIN_TOKENS` 登录**：运维者统一使用该口令登录，跨设备管理一个或多个家庭组。
2. **创建家庭组并指定组长（占 1 / 6 席位）**：
   - 填写家庭组名称、选择官方套餐档位（`Pro 1x` / `Ultra 5x` / `Ultra 20x`，初值定义见 [`packages/shared/src/constants.ts`](../packages/shared/src/constants.ts)）；
   - 填写家庭组组长的显示昵称与 Google 邮箱（对应 Google 家庭组固定 1 席的管理员；若组长本人不使用额度，可关闭使用开关以 0% 份额占位）。
   - 后端全库统一以 **UTC** 存储与计算，无需设置群时区；网页看板自动按每位访问者的浏览器本地时区渲染。
3. **熟悉当前侧边栏导航**：
   - **主视图**：**配额总览**、**消费汇总**（按官方 7 天重置周期翻页，展示 Day 1–Day 7 周期趋势与上周期环比）、**最近调用**、**模型费率**；
   - **个人（`我的`）**：**我的设备**（自助签发设备注册命令与管理设备）、**个人资料**（同步全局昵称及语言/主题偏好）；
   - **家庭组管理**：**常规**、**成员与份额**（邀请最多 5 名成员共 6 席，支持均分或自定义权重及暂停份额）、**设备管理**、**配额与通知**（个人分级预警、池低水位多阈值、7 天末期余量共享开关，以及 **企业微信 Webhook / 飞书 Webhook / Telegram Bot / 通用 Webhook** 通知）；
   - **全局（仅运维者可见）**：**人员管理**（`People` — 统一维护自然人、全局 Google 邮箱库，并为每位成员生成或轮换其**唯一的全局个人看板链接** `/#token=...`）。
4. **分发全局链接与设备注册码**：
   - 将**成员个人看板链接**发给家人，对方即可免密打开并切换查看自己加入的所有活跃家庭组；
   - 成员在「我的设备」中自助获取注册命令，或由运维者在「成员与份额 / 设备管理」签发一次性设备注册码。

---

## 7. 日常升级与 D1 备份

### 常规升级 Hub

```sh
cd agy-fairshare
git pull
pnpm install --frozen-lockfile
pnpm run build
pnpm exec wrangler d1 migrations apply DB --remote -c wrangler.local.jsonc
pnpm exec wrangler deploy -c wrangler.local.jsonc
```

### 导出 D1 数据库备份

```sh
cd agy-fairshare
pnpm exec wrangler d1 export DB --remote -c wrangler.local.jsonc --output=backup-$(date +%F).sql
```

> 请妥善保管导出的 `.sql` 备份文件（含设备哈希、成员配置及历史统计），切勿提交到公开仓库。
