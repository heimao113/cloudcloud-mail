# CF Mail

一个部署在 Cloudflare Workers 上的极简多人邮箱收信服务：单 Worker + D1，无需构建前端、无需手动初始化数据库、无需管理一堆 Secret。

## 功能

- **多人使用**：首次打开创建管理员；其他用户在登录页自行注册；管理员可在后台开关注册、查看/删除用户
- **认领前缀**：每个用户可以创建多个邮箱前缀（如 `alice`），全局唯一、不区分大小写
- **查看已占用前缀**：侧边栏实时展示所有用户已认领的前缀；创建前缀时自动检查并提示「可以使用 / 已被占用」
- **收邮件**：通过 Cloudflare Email Routing 接收任意前缀邮件，存入 D1
- **网页收件箱**：按前缀筛选、全部邮件、搜索发件人/主题/正文、分页、已读/未读、删除；HTML 邮件用沙箱 iframe 安全渲染
- **自动建表**：首次请求/收信时自动执行 `CREATE TABLE IF NOT EXISTS`，升级代码也不会丢数据
- **安全**：密码 PBKDF2-SHA256 加盐哈希；登录会话用 HMAC 签名 HttpOnly Cookie；会话密钥自动生成并存在 D1，不需要额外 Secret

> 当前版本只负责**收信和查看**，不保存附件，也不提供发信/回复功能。邮件正文存入 D1 并截断到约 10 万字符。

## 目录结构

```
src/index.js            Worker 入口：页面 + API + email() 收信
src/db.js               自动建表与 D1 封装
src/auth.js             密码哈希与会话 Cookie
src/email.js            postal-mime 解析来信并入库
src/ui.html             单页前端（HTML/CSS/JS，无外部资源）
scripts/prepare-d1.mjs  GitHub Actions 部署前自动查找/创建 D1 并写入 wrangler.toml
wrangler.toml           Worker / D1 配置
.github/workflows/deploy.yml  自动部署工作流
```

## 部署到 Cloudflare（GitHub Actions）

### 1. 把代码推到 GitHub 仓库

新建一个仓库（public/private 均可），把本项目全部文件 push 到 `main` 分支。

### 2. 创建 Cloudflare API Token

Cloudflare Dashboard → 右上角头像 → **My Profile** → **API Tokens** → **Create Token**。

选择 **Create Custom Token**，添加权限：

| 类型 | 权限 | 级别 |
|---|---|---|
| Account | Cloudflare Workers Scripts | Edit |
| Account | D1 | Edit |

- **Account Resources**：Include → 选择你的账号
- 不要设置 IP 限制（GitHub Actions 出口 IP 不固定）
- 创建后复制 Token（只显示一次）
- 同时到 Cloudflare Dashboard 首页 / Workers & Pages 右侧栏复制 **Account ID**（32 位）

### 3. 配置 GitHub 仓库 Secrets

进入你的 GitHub 仓库 → **Settings → Secrets and variables → Actions**：

**Repository secrets**（必填）：

| 名称 | 值 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 第 2 步创建的 Token |
| `CLOUDFLARE_ACCOUNT_ID` | 你的 Cloudflare Account ID |

**Repository secrets**（可选）：

| 名称 | 说明 |
|---|---|
| `D1_DATABASE_ID` | 已有 D1 数据库的 ID；不填则工作流自动查找/创建名为 `cf-mail-db` 的 D1 数据库 |

**Repository variables**（可选，在 **Variables** 标签页添加）：

| 名称 | 说明 |
|---|---|
| `MAIL_DOMAIN` | 你的收信域名，如 `example.com`，仅用于页面显示完整邮箱地址，不影响收信 |

### 4. 运行部署

GitHub 仓库 → **Actions** → **Deploy to Cloudflare** → **Run workflow**（push 到 `main` 也会自动触发）。

工作流会：

1. 安装依赖
2. 通过 Cloudflare API 查找/创建 D1 数据库 `cf-mail-db` 并把 ID 写入 `wrangler.toml`
3. 执行 `wrangler deploy` 部署 Worker `cf-mail`

部署成功后，在 Actions 日志或 Cloudflare Dashboard → Workers & Pages 里可以看到访问地址：

```
https://cf-mail.<你的子域>.workers.dev
```

首次打开这个地址会进入「初始化管理员账号」页面，创建第一个管理员账号（自动成为管理员）。

### 5. 配置 Cloudflare Email Routing 收信

1. Cloudflare Dashboard → 选择你的域名 → **Email** → **Email Routing**
2. 如果还没启用，点击 **Enable Email Routing**，按提示添加 MX/TXT 记录（Cloudflare 会自动配置）
3. 进入 **Email Workers** 或 **Routing rules**，创建路由规则：
   - 添加 **Catch-all address**（全部地址）规则
   - Action 选择 **Send to a Worker** → 选择 Worker：`cf-mail` → Save
4. 等待规则生效（通常几十秒到几分钟）

现在发往 `任意前缀@你的域名` 的邮件都会进入 Worker；**只有已被用户认领的前缀才会收信**，未认领前缀的邮件会被直接丢弃。

### 6. 开始使用

1. 管理员登录后，点击侧边栏 **「+ 新建」** 认领一个前缀，例如 `admin`
2. 把邮件发到 `admin@你的域名`，刷新收件箱即可看到
3. 把网址发给其他人：他们注册账号 → 创建自己的前缀（创建时会看到哪些前缀已被占用）→ 收取自己的邮件
4. 管理员点右上角 **「管理」** 可以查看所有用户和已占用前缀、开关新用户注册、删除用户

## 本地开发

需要 Node.js 20+。

```bash
npm install
npx wrangler d1 create cf-mail-db   # 可选：本地调试用不到，wrangler dev 会使用本地 D1
npx wrangler dev
```

`wrangler dev` 默认使用本地模拟的 D1 数据库，打开终端提示的 `http://127.0.0.1:8787` 即可。本地调试不需要真实的 Cloudflare Token；数据保存在 `.wrangler/` 目录。

## 数据与升级说明

- 所有表在首次运行时自动创建（`users` / `mailboxes` / `emails` / `settings`），没有 `/api/init` 这类初始化接口
- 更新代码后重新运行部署工作流即可，已有数据库和邮件不会被清空
- 每个账号最多创建 20 个前缀；用户名和前缀不区分大小写
- 如果部署日志提示 D1 权限相关错误，请确认 API Token 同时拥有 **Cloudflare Workers Scripts: Edit** 和 **D1: Edit** 权限
- 如果自定义域名/workers.dev 被 Cloudflare 账号级设置限制，可在 Workers & Pages → `cf-mail` → Settings → Domains & Routes 中配置访问域名
