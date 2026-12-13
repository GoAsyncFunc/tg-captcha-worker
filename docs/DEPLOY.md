# 部署指南 (`DEPLOY.md`)

## 1. 前置准备

1. Cloudflare 账号（**Workers Paid $5/月计划**，用于 SQLite Durable Objects 与 Alarms）。
2. 在 [@BotFather](https://t.me/BotFather) 创建 Bot 并获取 `BOT_TOKEN`；
   - 如需拦截群外 Guest Bot，在 BotFather 中为本 Bot 开启 **Bot-to-Bot Communication Mode**。
   - 推荐将 `<PUBLIC_URL>/miniapp` 设为 Bot 的 Menu Button 或 Main Mini App。
3. 在 Cloudflare Dashboard 创建 **Turnstile** Widget，获取 `site_key` 与 `secret_key`。
4. 准备一个强随机字符串作为 `WEBHOOK_SECRET`（如 `openssl rand -hex 32`）。

## 2. 创建 D1 数据库并执行迁移

```bash
npx wrangler d1 create tg-captcha-db
```

将输出的 `database_id` 填入 `wrangler.jsonc` 的 `d1_databases[0].database_id`，并按需修改 `vars` 中的：
- `BOT_USERNAME`（不带 `@`）
- `ADMIN_IDS`（逗号分隔的 Bot 管理员数字 ID）
- `LOG_CHANNEL_ID`（日志频道 ID，如 `-1001234567890`，留空则不发审计日志）
- `PUBLIC_URL`（公网 HTTPS 地址，必须绑定自定义域名或 workers.dev HTTPS）
- `TURNSTILE_SITE_KEY`

执行远程数据库迁移：

```bash
npm run db:migrate:remote
```

## 3. 配置 Secrets 并部署

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put TURNSTILE_SECRET_KEY

npm run deploy
```

## 4. 注册 Webhook 与同步命令菜单

```bash
BOT_TOKEN="<your-bot-token>" \
WEBHOOK_SECRET="<your-webhook-secret>" \
PUBLIC_URL="https://captcha.example.com" \
ADMIN_IDS="123456789" \
npm run setup-bot
```

> 注意：Telegram 默认不会推送 `chat_member` 事件，`setup-bot` 已显式订阅 `["message", "callback_query", "chat_member", "chat_join_request"]`。

## 5. 上线自检清单

- [ ] `GET /healthz` 返回 `200 {"status":"ok","db":true}`
- [ ] 把 Bot 拉入测试超级群，授予「删除消息」与「封禁用户」管理员权限
- [ ] 普通小号入群：被禁言 → 点击「开始验证」→ 私聊拿链接 → 打开 `/recaptcha` 完成 Turnstile → 自动解禁并写入日志频道
- [ ] 添加一条测试 IP/ASN 封锁规则 → 再次访问 `/recaptcha` 提交 Turnstile → 页面显示通用错误「验证状态异常，请再试一次！」，日志频道收到拦截记录，且会话保留至超时踢出
- [ ] 群内发送 `/config` 或私聊 `/config` 打开 Mini App 修改验证方式与超时时间，立即生效
- [ ] Bot 管理员私聊 `/admin` 打开管理面板，测试日志查询、IP 封锁规则增删查测
- [ ] 测试 Guest Bot 回复被自动删除并封禁召唤者与该 bot
