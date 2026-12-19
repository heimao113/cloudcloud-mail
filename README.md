# CF Mail

一个部署在 Cloudflare Workers 上的极简多人邮箱收信服务：单 Worker + D1，无需构建前端、无需手动初始化数据库、无需管理一堆 Secret。

## 功能

- **多人使用**：首次打开创建管理员；其他用户在登录页自行注册；管理员可在后台开关注册、查看/删除用户
- **认领前缀**：每个用户可以创建多个邮箱前缀（如 `alice`），全局唯一、不区分大小写
- **查看已占用前缀**：侧边栏实时展示所有用户已认领的前缀；创建前缀时自动检查并提示「可以使用 / 已被占用」
- **收邮件**：通过 Cloudflare Email Routing 接收任意前缀邮件，存入 D1
- **网页收件箱**：按前缀筛选、全部邮件、搜索发件人/主题/正文、分页、已读/未读、删除；HTML 邮件用沙箱 iframe 安全渲染
- **QQ 个人通知（可选）**：接入官方 QQ 机器人（QQ 开放平台），每个用户可绑定自己的 QQ，有新邮件时通过机器人**单聊**私信通知（不发群消息）；通知可附带邮件主题和摘要的中文翻译
- **邮件翻译（可选）**：QQ 通知中附带翻译后的主题和摘要，支持免费公共接口（免 Key）或 OpenAI 兼容接口（DeepSeek/OpenAI 等）
- **自动建表**：首次请求/收信时自动执行 `CREATE TABLE IF NOT EXISTS`，升级代码也不会丢数据
- **安全**：密码 PBKDF2-SHA256 加盐哈希；登录会话用 HMAC 签名 HttpOnly Cookie；会话密钥自动生成并存在 D1，不需要额外 Secret

> 当前版本只负责**收信和查看**，不保存附件，也不提供发信/回复功能。邮件正文存入 D1 并截断到约 10 万字符。

## 目录结构

```
src/index.js            Worker 入口：页面 + API + email() 收信
src/db.js               自动建表与 D1 封装
src/auth.js             密码哈希与会话 Cookie
src/email.js            postal-mime 解析来信并入库
src/qq.js               官方 QQ 机器人：Webhook 验签、绑定、单聊通知
src/translate.js        邮件翻译（免费接口 / OpenAI 兼容接口）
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

## QQ 机器人个人通知（可选）

只支持**官方 QQ 机器人单聊通知**，不发送群消息。代码使用 QQ 开放平台官方 API：

- AccessToken：`POST https://bots.qq.com/app/getAppAccessToken`
- 单聊消息：`POST https://api.bot.qq.com/v2/users/{user_openid}/messages`（自动兼容 `api.sgroup.qq.com`）
- 回调地址：`https://<你的 Worker 域名>/api/qq/webhook`（自动处理 `op=13` 地址验证和 Ed25519 事件验签）

### 配置步骤

1. 到 [QQ 开放平台](https://q.qq.com/) 创建/打开你的机器人，获取 **AppID** 和 **AppSecret（ClientSecret）**。
   - 确保机器人已开通「单聊」相关能力，并在事件订阅里开启单聊消息事件 `C2C_MESSAGE_CREATE`（Intent `GROUP_AND_C2C_EVENT`）。
2. 用管理员账号登录你的 CF Mail 网页 → 右上角 **管理** → 找到 **「QQ 机器人通知（仅个人私聊）」**：
   - 填写 AppID、ClientSecret → 勾选启用 → 保存
   - 复制页面上显示的 **回调地址**（形如 `https://cf-mail.xxx.workers.dev/api/qq/webhook`）
3. 回到 QQ 开放平台 → **开发设置 → 回调配置**：
   - 回调地址填入上面复制的 URL 并保存（平台会发 `op=13` 验证请求，Worker 会自动返回签名，无需额外操作）
   - 在事件订阅中勾选单聊事件 `C2C_MESSAGE_CREATE`
4. 绑定个人 QQ：
   - 在 QQ 中添加你的机器人为好友，打开与机器人的私聊窗口
   - 在网页左侧 **「QQ 通知」** 点 **绑定 QQ**，获取 6 位验证码
   - 在私聊中发送：`绑定 123456`（验证码 10 分钟内有效）
   - 机器人回复「绑定成功」后，网页点 **我已发送，刷新状态** 即可
   - 可点 **测试通知** 验证能否收到 QQ 私信
5. 之后每当有新邮件投递到该用户认领的前缀，Worker 会自动发送 QQ 私聊通知（包含收件地址、发件人、主题、摘要）。

### 注意事项

- 每个用户绑定自己的 QQ，各自只收到自己前缀的邮件通知
- 用户需要与机器人为好友，并且没有在机器人资料卡中关闭「允许主动发送」，否则主动通知可能失败
- 主动单聊消息受 QQ 开放平台权限与频控限制；如发送失败，Worker 日志中会记录 `[qq] notify failed`，**不会影响邮件正常入库**
- 如果 QQ 开放平台开启了 IP 白名单限制，需要注意 Cloudflare Workers 的出口 IP 不固定，可能会导致调用 QQ API 失败；建议关闭 IP 白名单或按平台实际情况调整
- AppID / ClientSecret 保存在 D1 的 `settings` 表中，接口不会返回 ClientSecret；也可以改用环境变量 `QQ_BOT_APP_ID` / `QQ_BOT_CLIENT_SECRET`（需要自己在 Cloudflare Worker 里设置 Secret，页面配置优先）

## 邮件翻译（QQ 通知附带译文）

- **QQ 通知**：新邮件触发 QQ 私聊通知时，会自动翻译邮件的**主题 + 摘要**并附在通知里（默认翻译成简体中文）。
- **网页阅读**：打开任意邮件后，点右上角「**翻译全文**」按钮可翻译整封邮件（主题 + 正文）；翻译结果会缓存到 D1 的 `translations` 表，再次查看无需重复翻译，并可点击「显示原文 / 查看译文」来回切换。

翻译失败时会自动保留原文发送/提示，不影响收信和通知。

管理员后台 → **管理 → 邮件翻译（QQ 通知附带译文）** 可配置：

- **启用邮件翻译**：开关
- **翻译服务**：
  - `免费公共接口`：无需 API Key（MyMemory + Google 兜底），默认英文 → 中文；质量一般、受公共额度限制，适合验证码类短邮件
  - `OpenAI 兼容接口`：填写 API Base URL、API Key、Model（例如 DeepSeek 的 `https://api.deepseek.com/v1` + `deepseek-chat`，或 OpenAI 的 `https://api.openai.com/v1` + `gpt-4o-mini`），翻译质量更好
- **目标语言**：简体中文 / 繁體中文 / English / 日本語 / 한국어
- **源语言**：免费接口使用，默认 `en`

注意：开启翻译后，邮件主题和摘要片段会发送给你选择的翻译服务接口；API Key 保存在 D1 的 `settings` 表中，接口不会返回明文。如果 QQ 通知没有绑定或未配置 QQ 机器人，不会触发翻译。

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
