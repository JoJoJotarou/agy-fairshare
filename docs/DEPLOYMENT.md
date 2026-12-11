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

4. 对远程 D1 执行表结构迁移（共创建 **11 张表、0 个触发器、15 个二级索引**：`groups`、`persons`、`person_emails`、`members`、`devices`、`web_sessions`、`usage_segments`、`usage_rollups`、`quota_windows`、`config_kv`、`global_kv`）：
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

> [!TIP]
> **中国大陆免 VPN 直连排查（遇到 TLS 握手 `Connection reset by peer` 时）**：
> 如果绑定自定义域名后，不走代理执行 `curl -v --noproxy '*' https://你的域名/v1/health` 卡在 `Server hello (2)` 后报 `Connection reset by peer`，而加上 `--tls-max 1.2` 可以直接返回 `200`，通常是链路对 Cloudflare 免费边缘节点的 TLS 1.3 握手存在干扰。可在 Cloudflare Dashboard 选中该域名完成以下设置（约 30 秒生效）：
> 1. **SSL/TLS → 边缘证书（Edge Certificates）**：关闭 **TLS 1.3**、关闭 **Encrypted Client Hello (ECH)**，并将 **最低 TLS 版本（Minimum TLS Version）** 设为 **TLS 1.2**（CF 免费区默认可能为 `1.0`，请务必升至 `1.2` 以匹配采集器 `MinVersion: TLS 1.2` 安全要求）；
> 2. **网络（Network）**（或 **Speed → Optimization**）：关闭 **HTTP/3（使用 QUIC）**，避免浏览器通过 `alt-svc: h3` 自动升级回基于 TLS 1.3 的 QUIC；
> 3. 再次运行 `curl -v --noproxy '*' https://你的域名/v1/health` 确认无额外参数直接返回 `HTTP/2 200`；若浏览器仍无法直连，请检查浏览器是否开启了不经代理的加密 DNS / DoH（如 `1.1.1.1`）。
> 4. 若所在网络对 Cloudflare 免费 Anycast 节点直连丢包严重，或仅本地代理端口可用（尤其适用于 `launchd` / `systemd` 后台采集服务），可在注册或后续直接为采集器显式配置本地代理：`agy-fairshare enroll --proxy <url>` 或 `agy-fairshare proxy set <url|direct>`（执行 `agy-fairshare proxy clear` 可恢复自动探测）。

---

## 6. 首次打开 Web UI 完成初始化

在浏览器打开部署好的 Worker 地址（支持右上角一键切换 **中文 / EN** 双语界面）：

1. **使用管理员口令登录（单平台管理员模型）**：粘贴第 4 步设置的 `ADMIN_TOKENS`。平台管理员统一通过 `ADMIN_TOKENS` 登录管理一个或多个家庭组（无单独的管理员魔术链接）。
2. **创建家庭组并指定组长（占 1 / 6 席位）**：
   - 填写家庭组名称（如 `我们家`）；
   - 选择官方订阅档位：`Pro (1x)`、`Ultra (5x)`、`Ultra (20x)`；
   - 填写**家庭组组长**昵称与 Google 邮箱（对应 Google 家庭组固定 1 席的组长；默认参与使用本组配额，如组长本人不使用可关闭开关，以 0% 份额仅作组长占位，后续可随时在「成员与份额」开启）；
   - 选择统计时区（默认 `Asia/Shanghai`；云端全用 UTC 存储，后续随时改时区无需重建数据库）。
3. **邀请家庭成员（除组长外最多 5 人，共 6 席）**：
   - 进入「设置 -> 成员与份额」，点击「+ 邀请成员」；
   - 输入成员昵称与该成员用于家庭订阅的 **Google 邮箱**（邮箱仅在成员本机做白名单比对，不用于向 Google 发起任何请求）；
   - 设置份额模式（默认活跃成员均分 100%，也可切换自定义权重；休假成员可暂时把份额设为 `0`）。
4. **分发成员专属链接与设备注册码**：
   - 添加成员后，系统会生成该成员的**个人专属看板链接**（`/#token=...`），复制发给家人即可免密打开查看「总览 / 消费明细（`5h / 今天 / 7天 / 30天` + `最近调用` + `模型费率`）/ 我的设备」；
   - 成员打开专属链接后，可在「我的设备」里直接查看引导并自助签发设备接入命令；管理员也可以在「成员与份额」或「设备管理」为其签发一次性设备注册码。
5. **按需配置群提醒与公平参数（「组设置」）**：
   - **预警阈值与群机器人通知**：支持 **企业微信 Webhook**、**飞书 Webhook**（可选加签密钥）、**Telegram Bot**（Bot Token + 负整数群 `Chat ID`）和**通用 Webhook**。保存后可点击测试按钮验证是否正常推送。
   - **7 日末期余量共享**：**默认关闭**（仅作用于 7 日窗口；5 小时窗口不开放末期共享）。如果你们希望在 7 天周期重置前最后 `1~72` 小时内放开个人上限、大家共同消耗未用完的余量以免清零浪费，可以在「组设置」里手动开启。

---

## 7. 从旧版 `usage_events` 结构升级（不兼容旧表，干净重置指南）

如果你之前部署过老版本（数据库里还是单条写入的 `usage_events` 表），新版已将存储架构升级为 **`usage_segments` + `usage_rollups`**，把 D1 写入行数降到原来的 **1/22 以下**以保住 Cloudflare 免费额度。**新旧表结构不兼容，也不保留历史明细迁移**，请按下面 3 步干净重置上线：

### 第 1 步：拉取新版代码、重建远程 D1 并执行新迁移（约 1 分钟）

```sh
cd agy-fairshare
git pull
pnpm install --frozen-lockfile

cd apps/server

# （可选）若想留一份旧库归档备份：
npx wrangler d1 export agy-fairshare --remote --output=legacy-backup-$(date +%F).sql

# 删除旧 D1 并新建同名干净数据库
npx wrangler d1 delete agy-fairshare --skip-confirmation
npx wrangler d1 create agy-fairshare
```

把新输出的 `database_id` 填回 `apps/server/wrangler.toml`，然后应用新的 `0001_initial.sql` 并重新部署 Worker：

```sh
npx wrangler d1 migrations apply agy-fairshare --remote
npx wrangler secret put ADMIN_TOKENS   # 若曾改名或新建 Worker，请确认管理员口令已写入
cd ../..
pnpm run deploy
```

> 完成后打开网页，按第 6 节重新创建家庭组、添加成员并生成新的成员链接与注册码。

### 第 2 步：升级成员电脑上的 Go 采集器（切换为 5 项整洁目录）

新版采集器把本机 `~/.agy-fairshare/` 收敛为干净的 **5 项目录结构**：

- `config.json`（设备配置、本地家庭邮箱白名单与单账号信任）
- `tokens.json`（`0600` 权限独立存放设备 Bearer Token）
- `state/`（本地额度缓存 `quota-*.json`、扫描游标、同步水印、插件书签 `turn-accounts.jsonl` 等）
- `spool/`（离线补传队列与隔离目录）
- `logs/`（后台日志 `collector.log`）

成员在自己电脑上依次执行：

```sh
# 1. 先停掉旧服务并彻底清理老版平铺配置文件（~/.agy-fairshare/device-config.json 等）
agy-fairshare uninstall --purge --yes

# 2. 安装最新版采集程序（macOS / Linux / SSH；Windows 请用 install.ps1）
curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh

# 3. 用新注册码接入，并重装插件与自启服务
agy-fairshare enroll --hub "https://your-family.workers.dev" --code "NEW_ENROLL_CODE"
agy-fairshare install-plugin
agy-fairshare service install
agy-fairshare doctor
```

### 第 3 步：（可选）补回最近 7 天的本地历史消耗

如果成员需要把最近 7 天本地客户端里已有的历史消耗补回新看板，**只确认该期间一直使用家庭号后**执行：

```sh
# 先本地预览（不上传）
agy-fairshare backfill --days 7 --dry-run

# 确认无误后补传最近 7 天（可加 --owned-only 仅补有归属标记的记录）
agy-fairshare backfill --days 7
```

---

## 8. Cloudflare 免费版额度与 6 人实测参考

以下基于本地真实 Miniflare D1 对新架构的实测结果推算（完整分接口实测表见 [DESIGN.md §6](./DESIGN.md#6-cloudflare-免费额度边界与真实-miniflare-实测数据)）：

| 6 人重度满载场景（Ultra 20×，默认 30 天保留） | 请求数 / 天（限 100k） | `rows_read` / 天（限 5M） | `rows_written` / 天（限 100k） | D1 体积（限 500 MB） |
| :--- | ---: | ---: | ---: | ---: |
| **场景 A：18,000 条调用 / 天**（3k/人/天） | ~4,330（4.3%） | ~288k（5.8%） | ~10.4k（10.4%） | ~170 MB（34%） |
| **场景 B：36,000 条调用 / 天**（6 人全拉满 Ultra 20× 7d） | ~4,930（4.9%） | ~313k（6.3%） | ~17.6k（17.6%） | ~340 MB（68%） |

> [!TIP]
> 「5M 读取 / 100k 写入 / 100k 请求 / 5 Cron」为 **Cloudflare 账号内共享额度**，「500 MB」为**单库上限**。如果你们组追求更小的库体积，可在「组设置」把 `retention_days` 调到 `14` 天（36k/天仅占 ~160 MB）。

---

## 9. 日常升级与 D1 备份

### 安全升级 Hub（新版本内常规升级）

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
