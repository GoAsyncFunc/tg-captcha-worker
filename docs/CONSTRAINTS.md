# 工程与安全约束 (`CONSTRAINTS.md`)

以下约束在设计与编码全阶段为**硬性红线**，任何实现不得违反。

---

## 1. 安全约束（不可妥协）

1. **Webhook 来源强校验**
   - `POST /webhook` 必须校验请求头 `X-Telegram-Bot-Api-Secret-Token`，使用常量时间比较（`crypto.subtle.timingSafeEqual`）与 Secret `WEBHOOK_SECRET` 比对，不匹配直接返回 `401`，不解析请求体。
2. **Mini App 认证与实时鉴权**
   - 所有 `/miniapp/api/*` 必须校验 `Authorization: tma <initData>` 的 HMAC-SHA256 签名（密钥为 `HMAC_SHA256("WebAppData", BOT_TOKEN)`）。
   - 拒绝包含重复字段、`auth_date` 超过 TTL（默认 24 小时）或超前当前时间 > 60 秒的 `initData`。
   - **绝不信任 URL 中的 `chat_id` 或本地缓存作为授权依据**：每次读写群配置都必须实时调用 Telegram `getChatMember` 确认调用者为群主或同时具有 `can_delete_messages` + `can_restrict_members` 权限。
   - `/miniapp/api/admin/*` 严格校验 `user.id ∈ ADMIN_IDS`。
3. **IP 封锁防探测（Oracle 防护）**
   - 用户通过 Turnstile 但命中 IP/ASN 封锁规则时，页面必须返回与 Turnstile 校验失败**完全一致的提示文案与 HTTP 状态**，禁止泄露「IP 被封锁」或命中的规则详情；验证会话保持活跃，交由超时流程处置。
4. **CIDR 规则防误封约束**
   - IPv4 封锁前缀长度不得短于 `/16`，IPv6 不得短于 `/32`；更大网段必须通过 ASN 规则配置。
   - 所有 CIDR 入库前强制规范化为网络地址（如 `108.187.4.79/24` → `108.187.4.0/24`）。
   - 备注长度上限 200 字符。
5. **Web 安全响应头**
   - 全局附加：`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow`、`Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`。
   - `/recaptcha` 与所有 API：`Cache-Control: no-store`、`X-Frame-Options: DENY`，CSP 仅放行 `https://challenges.cloudflare.com`。
   - `/miniapp`：CSP `frame-ancestors https://web.telegram.org`、`script-src 'self' https://telegram.org`。
6. **密钥与隐私保护**
   - `BOT_TOKEN`、`TURNSTILE_SECRET_KEY`、`WEBHOOK_SECRET` 必须通过 `wrangler secret put` 注入，严禁写入 `wrangler.jsonc`、源码或提交到 Git。
   - 结构化日志禁止打印任何 Secret、完整 `initData` 或 Turnstile response token。
   - 发送包含用户原文的日志（如 Guest Bot 拦截内容）或群内提示时，严禁未经转义拼接 HTML/Markdown，统一关闭解析或严格转义。

---

## 2. 并发、幂等与可靠性约束

1. **Webhook 幂等去重**
   - Telegram 在网络波动或响应超时时会重发相同 `update_id`。`ChatCoordinator` 必须记录已处理 `update_id`（保留 24 小时），重复到达直接返回 `200 OK`，防止重复发验证消息或重复扣罚。
2. **验证会话原子 `claim`**
   - 用户答题、提交 Turnstile、管理员点人工通过/拒绝、以及 Alarm 超时触发，都必须通过 DO 内的**单一原子操作 `claim()`** 消费会话。
   - 谁先 `claim` 成功谁执行后续解禁/踢出动作，其余并发请求必须静默退出或提示「已完成/已过期」，彻底杜绝竞态。
3. **非阻塞与优雅降级**
   - Bot 在群里缺少管理员权限（如无法禁言、无法删消息、无法封禁）时，不得抛出未捕获异常导致 Webhook 返回 `500`（`500` 会导致 Telegram 不断重推该条 Update 堵塞整个队列）；应记录结构化警告并优雅返回 `200`。
   - 调用 Telegram Bot API 遇 `429 Too Many Requests` 时，若 `retry_after <= 5s` 可在允许范围内退避重试；延迟任务若遇临时错误，交由 DO Alarm 指数退避重试（上限 3 次）。
4. **IP 封锁故障开放（Fail-Open）**
   - 若 IP 规则检查发生意外异常，记录错误日志后放行本次验证（不阻断正常人类入群），与原版原则一致。

---

## 3. Cloudflare 平台边界约束

1. **套餐要求**
   - 本项目依赖 **SQLite-backed Durable Objects + Alarms** 实现精确秒级超时与强一致状态机，生产环境需使用 **Cloudflare Workers Paid 计划（$5/月起）**（并留意 D1 与 DO 的读写配额）。
2. **单次请求 Subrequest 限制**
   - Workers 单次请求对外 `fetch` 有上限（Paid 版 1,000 次，Free 版 50 次）。
   - `POST /miniapp/api/admin/ip/:ip/ban` 批量封禁某 IP 在某群的已通过用户时，单次同步封禁设硬上限（例如每次最多处理 50 个用户，超出部分返回剩余待处理计数或交由 DO Alarm 分批异步执行），避免触顶崩溃或触发 Telegram 限流。
3. **真实 IP 来源**
   - 仅从 Cloudflare 边缘自动注入的 `CF-Connecting-IP` 读取访客 IP，绝不信任客户端可伪造的 `X-Forwarded-For`。本地开发 (`wrangler dev`) 无该头时回退为 `127.0.0.1`。
4. **无本地文件系统**
   - 严禁依赖 Node `fs`、本地 SQLite 文件、本地 `qqwry.dat` 或 `GeoLite2-ASN.mmdb`。所有持久化状态只允许进入 D1 或 DO SQLite。

---

## 4. Telegram Bot API 协议约束

1. **必须配置的 `allowed_updates`**
   - Telegram 默认**不推送** `chat_member` 更新！设置 Webhook 时必须显式声明：
     ```json
     ["message", "callback_query", "chat_member", "chat_join_request"]
     ```
2. **Guest Bot 拦截前置条件**
   - 必须在 BotFather 为本 Bot 开启 **Bot-to-Bot Communication Mode**，且本 Bot 在目标群中为管理员，否则 Telegram 不会下发其他 bot 的消息。
   - 实现时需严格对照当前 Telegram Bot API 10.0 `Message` 实际下发的 JSON 字段解析召唤者，并保留原始字段兼容测试。
3. **Mini App `web_app` 按钮限制**
   - Telegram 规定内联键盘的 `web_app` 按钮只能在**私聊**中使用，因此群内 `/config` 必须先回复跳往私聊的 `https://t.me/<bot>?start=config_<chat_id>` 按钮。
4. **超级群要求**
   - `restrictChatMember` 仅对超级群（supergroup）生效；普通群返回错误时发送明确提示并放弃本次验证。
5. **解除限制权限**
   - 验证通过恢复权限时，调用 `getChat` 获取群默认权限或按全量普通成员权限（`use_independent_chat_permissions` / 完整 `ChatPermissions`）恢复，避免把原本被群默认禁用的权限意外打开或遗漏新字段（如 `can_send_photos` 等 Bot API 6.5+ 细分媒体权限）。

---

## 5. 代码质量与测试约束

1. **语言与依赖**
   - 全量 TypeScript，开启 `strict: true`、`noUncheckedIndexedAccess: true`。
   - 保持极简依赖：核心仅允许 `hono`（路由）+ 开发期 `wrangler` / `vitest` / `@cloudflare/vitest-pool-workers`，避免引入庞大 Node polyfill 包拖慢冷启动。
2. **模块化边界**
   - 纯领域逻辑（CIDR/ASN 解析匹配、数学题生成、`initData` 验签、策略合并）与 Cloudflare/Telegram I/O 解耦，便于单测。
3. **测试门禁**
   - 每个 Milestone 提交前必须满足：
     - TypeScript 零报错
     - 纯逻辑单元测试通过（CIDR、ASN、`initData`、权限判断、数学题）
     - `workerd` 集成测试通过（Webhook、DO Alarm 超时与并发 `claim`、Turnstile + IP 封锁、Mini App 鉴权、Guest Bot 拦截）

---

## 6. 明确非目标（Non-Goals）

为保持项目专注、轻量化与零维护负担，以下功能**明确不在本项目范围内**：
- AI 反垃圾检测（TypeSafe `jev` / Workers AI）及 `/report` 举报投票
- `/sender <消息链接>`（受 Telegram Bot API 限制无法按 ID 拉取历史消息）
- `/clean` 清理黑名单中已删号用户（受 Telegram Bot API 限制无法查询任意用户 `is_deleted`）
- 加载本地 `qqwry.dat` 纯真 IP 库或 `GeoLite2-ASN.mmdb` 文件
- 历史 PostgreSQL / 旧 INI 配置迁移脚本
