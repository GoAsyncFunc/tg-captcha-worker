# 系统架构设计 (`ARCHITECTURE.md`)

## 1. 架构总览

```text
                        ┌─────────────────────────────────────────┐
  Telegram Bot API ───▶ │  POST /webhook                          │
  (Webhook Updates)     │   - 校验 X-Telegram-Bot-Api-Secret-Token│
                        │   - update_id 幂等去重                  │
                        └───────────────────┬─────────────────────┘
                                            │
  Browser / TG WebApp ──▶ ┌─────────────────▼─────────────────────┐
  (Turnstile / MiniApp)   │  Cloudflare Worker (Hono App)         │
                          │   - GET|POST /recaptcha?challenge=... │
                          │   - GET /miniapp & /miniapp/api/*     │
                          │   - GET /healthz & GET /              │
                          └───┬───────────────────────────────┬───┘
                              │                               │
              ┌───────────────▼──────────────┐  ┌─────────────▼──────────────────┐
              │ Cloudflare D1 (SQLite)       │  │ Durable Object: ChatCoordinator│
              │  - group_config              │  │ (按 chat_id 分片，内置 SQLite)  │
              │  - blacklist_user            │  │  - pending_challenges (原子状态)│
              │  - recaptcha_log             │  │  - scheduled_tasks (延迟删消息) │
              │  - ip_block_rule             │  │  - guest_bot_dedup (5分钟去重)  │
              │  - turnstile_index           │  │  - processed_updates (去重)     │
              │  - global_settings           │  │  - Alarm 驱动精确秒级调度       │
              └──────────────────────────────┘  └────────────────────────────────┘
```

### 为什么采用「D1 + 按群 Durable Object」双层存储？

| 维度 | 放在 D1 | 放在 ChatCoordinator (DO) |
| --- | --- | --- |
| 适用场景 | 跨群全局查询、分页搜索、长期留存 | 单群强一致实时状态、并发互斥、精确秒级定时器 |
| 具体数据 | `group_config`、`blacklist_user`、`recaptcha_log`、`ip_block_rule`、`turnstile_index`、`global_settings` | `pending_challenges`、`scheduled_tasks`、`guest_bot_dedup`、`processed_updates` |
| 核心优势 | 支持按用户/IP/验证ID 跨群 SQL 检索与分页 | 单线程串行执行保障 `claim()` 绝对原子性（防止答题与超时并发竞态），Alarm 持久化不因重启丢失 |

---

## 2. 数据库设计（Cloudflare D1）

迁移文件位于 `migrations/0001_initial.sql`，所有时间戳统一使用 Unix 毫秒时间戳（`INTEGER`）或 ISO-8601 UTC 字符串，便于 SQLite 索引与跨时区处理。

### 2.1 `group_config`（群组策略覆盖表）
仅保存修改过配置的群，未记录的群回退到全局默认策略。

```sql
CREATE TABLE group_config (
  chat_id INTEGER PRIMARY KEY,
  timeout INTEGER NOT NULL DEFAULT 60 CHECK (timeout > 0 AND timeout <= 3600),
  challenge_type TEXT NOT NULL DEFAULT 'recaptcha' CHECK (challenge_type IN ('math', 'recaptcha')),
  failed_action TEXT NOT NULL DEFAULT 'kick' CHECK (failed_action IN ('ban', 'kick')),
  timeout_action TEXT NOT NULL DEFAULT 'kick' CHECK (timeout_action IN ('ban', 'kick')),
  global_blacklist INTEGER NOT NULL DEFAULT 1 CHECK (global_blacklist IN (0, 1)),
  ip_reputation INTEGER NOT NULL DEFAULT 1 CHECK (ip_reputation IN (0, 1)),
  guest_bot_block INTEGER NOT NULL DEFAULT 1 CHECK (guest_bot_block IN (0, 1)),
  updated_at INTEGER NOT NULL
);
```

### 2.2 `blacklist_user`（全局超时黑名单）

```sql
CREATE TABLE blacklist_user (
  user_id INTEGER PRIMARY KEY,
  last_attempt INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

### 2.3 `ip_block_rule`（全局 IP CIDR / ASN 封锁规则）

```sql
CREATE TABLE ip_block_rule (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('cidr', 'asn')),
  value TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER,
  UNIQUE (kind, value)
);
CREATE INDEX ix_ip_block_rule_kind_value ON ip_block_rule (kind, value);
```

### 2.4 `recaptcha_log`（网页验证审计日志）
额外持久化 `asn`、`as_org`、`location`（来自验证时的 `request.cf`），替代原版运行期读取本地 `qqwry.dat` / `GeoLite2-ASN.mmdb`。

```sql
CREATE TABLE recaptcha_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  challenge_id TEXT NOT NULL,
  ip_addr TEXT NOT NULL,
  asn INTEGER,
  as_org TEXT,
  location TEXT,
  user_agent TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL CHECK (action IN ('PageVisit', 'Failed', 'Passed', 'Blocked')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (challenge_id, user_id, group_id, ip_addr, action)
);
CREATE INDEX ix_recaptcha_log_challenge_created ON recaptcha_log (challenge_id, created_at DESC);
CREATE INDEX ix_recaptcha_log_user_created ON recaptcha_log (user_id, created_at DESC);
CREATE INDEX ix_recaptcha_log_ip_action_group_user ON recaptcha_log (ip_addr, action, group_id, user_id, created_at DESC);
```

### 2.5 `turnstile_index`（不透明 `challenge_id` 路由索引）
让 `/recaptcha?challenge=<32位hex>` 保持不透明（URL 不暴露 `chat_id`），通过该表 O(1) 定位对应群的 Durable Object，并在验证完成或超时后清理。

```sql
CREATE TABLE turnstile_index (
  challenge_id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX ix_turnstile_index_expires ON turnstile_index (expires_at);
```

### 2.6 `global_settings`（全局默认策略与消息文案）
替代原版 `config.toml` 与 `/reload`，支持 Bot 管理员在管理面板实时修改。

```sql
CREATE TABLE global_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

---

## 3. Durable Object 状态机设计 (`ChatCoordinator`)

按 `chat_id` 分片：`env.CHAT_COORDINATOR.idFromName(`chat:${chatId}`)`。
DO 内使用 SQLite 存储（`new_sqlite_classes = ["ChatCoordinator"]`），内部表结构如下：

### 3.1 `pending_challenges`
```sql
CREATE TABLE pending_challenges (
  session_key TEXT PRIMARY KEY,     -- 普通入群: "{chat_id}|{message_id}", 申请入群: "{chat_id}|{user_id}", 自动踢出: "{chat_id}|auto:{user_id}"
  kind TEXT NOT NULL,               -- 'math' | 'turnstile' | 'auto_kick'
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  chat_title TEXT NOT NULL,
  message_id INTEGER,
  answer INTEGER,                   -- 数学题正确答案
  turnstile_id TEXT,                -- 32位随机 hex
  join_request INTEGER NOT NULL,    -- 0 | 1
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_pending_user ON pending_challenges (chat_id, user_id);
CREATE INDEX ix_pending_turnstile ON pending_challenges (turnstile_id);
CREATE INDEX ix_pending_expires ON pending_challenges (expires_at);
```

### 3.2 `scheduled_tasks`（统一延时任务表）
涵盖所有定时动作：
- `delete_message`（延迟删除通过/失败验证提示、`/config` 提示、`/help` 提示、`@admin` 提示、Guest Bot 封禁提示）
- 支持失败重试（记录 `attempts` 和 `next_run_at`，最多重试 3 次，权限不足等不可恢复错误直接终止）。

```sql
CREATE TABLE scheduled_tasks (
  id TEXT PRIMARY KEY,
  task_type TEXT NOT NULL,          -- 'delete_message'
  payload TEXT NOT NULL,            -- JSON
  due_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX ix_scheduled_due ON scheduled_tasks (due_at);
```

### 3.3 `guest_bot_dedup` 与 `processed_updates`
- `guest_bot_dedup (caller_id INTEGER PRIMARY KEY, handled_at INTEGER NOT NULL)`：同一召唤者 300 秒内只处置一次。
- `processed_updates (update_id INTEGER PRIMARY KEY, seen_at INTEGER NOT NULL)`：Webhook 幂等去重，保留 24 小时并随 Alarm 惰性清理。

### 3.4 Alarm 调度机制
每次写入新的 `pending_challenges` 或 `scheduled_tasks` 后，计算：
```text
next_alarm = min(
  SELECT MIN(expires_at) FROM pending_challenges,
  SELECT MIN(due_at) FROM scheduled_tasks
)
```
仅当 `next_alarm` 存在时调用 `state.storage.setAlarm(next_alarm)`。
Alarm 触发时：
1. 取出所有 `expires_at <= now` 的会话，先在事务内原子删除（等价于 `claim`），再执行超时回调（拒绝申请 / 踢或封 / 写黑名单 / 发日志 / 安排删消息）。
2. 取出所有 `due_at <= now` 的 `scheduled_tasks` 执行。
3. 重新计算下一次 `next_alarm` 并设置。

---

## 4. 核心业务流程

### 4.1 普通入群验证 (`chat_member` 更新)
1. 校验：`!via_join_request`、非频道、旧状态为非成员（`left`/`kicked` 或空）、新状态为 `member`。
2. 若新成员是 Bot 自身：发送自我介绍并推送 `#ADDBOT` 到日志频道，结束。
3. 若是他人拉入（`from.id !== new_member.user.id`）：跳过验证（与原版行为一致）。
4. **全局黑名单检查**（若 `policy.enable_global_blacklist` 开启）：
   - 查 D1 `blacklist_user`。
   - 若存在且 `(now - last_attempt) > global_timeout_user_blacklist_remove`（原版规则：若冷却窗口已过则触发自动踢出？**注意核对原版语义**：原版 `handlers/challenge.py:166` 是 `since_last_attempt > policy.global_timeout_user_blacklist_remove` 时踢出、`<=` 时移除——注意这是原版历史写法，文档中需向用户显式确认是否保持原版逻辑或按 README 描述的「短时间内再进直接踢出，超过时间移除」语义！）。
   - 自动踢出：`banChatMember(until_date = now + 31s)`，更新 `attempt_count`，发 `#AUTO_KICKED` 日志，结束。
5. **禁言与下发挑战**：
   - 调用 `restrictChatMember` 剥夺全部发言权限；若 Bot 无权限则静默返回，非超级群则发提示。
   - **Turnstile 模式**：生成 32 位 `turnstile_id`，写入 DO 与 D1 `turnstile_index`，群内发「开始验证」跳转私聊按钮（`https://t.me/<bot>?start=<chat_id>`）+ 管理员「人工通过 / 人工拒绝」按钮。
   - **数学题模式**：生成四则运算题与 3~5 个随机选项按钮 + 管理员「人工通过 / 人工拒绝」按钮。
   - 在 DO 注册会话并设置 `challenge_timeout` 秒后的 Alarm。

### 4.2 申请入群验证 (`chat_join_request` 更新)
1. 幂等检查 DO 是否已有该用户活跃会话。
2. 按群策略向 `request.from_user.id` 私聊发送验证：
   - **Turnstile**：直接发带 `?challenge=<turnstile_id>` 的 URL 按钮。
   - **数学题**：直接发带 `callback_data = "{choice}|{chat_id}"` 的内联按钮。
   - 若用户屏蔽 Bot（403 Forbidden），写日志提示但仍注册超时会话，超时后自动 `declineChatJoinRequest`。
3. 通过后调用 `approveChatJoinRequest`；答错或超时调用 `declineChatJoinRequest`。

### 4.3 Turnstile 网页验证与 IP/ASN 封锁 (`GET|POST /recaptcha`)
1. 从 query 读取 `challenge`，查 D1 `turnstile_index` 获取 `chat_id`；不存在则返回错误页。
2. 向对应 `ChatCoordinator` 查验活跃会话是否存在；不存在则返回错误页。
3. 提取访问元数据：
   - `ip = request.headers.get('CF-Connecting-IP')`
   - `asn = request.cf?.asn ?? null`
   - `asOrg = request.cf?.asOrganization ?? null`
   - `location = formatCfLocation(request.cf)`（如 `CN / Guangdong / Shenzhen`）
   - `ua = request.headers.get('User-Agent') ?? ''`
4. **`GET /recaptcha`**：写入 `PageVisit` 日志（`INSERT OR IGNORE` 去重），渲染 Turnstile 页面（`Cache-Control: no-store`）。
5. **`POST /recaptcha`**：
   - 调用 Cloudflare Turnstile `siteverify` API 校验 `cf-turnstile-response` 与 `remoteip`。
   - 失败：写 `Failed` 日志，返回带通用错误提示的验证页。
   - **IP / ASN 声誉检查**（若群开启 `enable_ip_reputation`）：
     - 先匹配所有 `cidr` 规则（IPv4/IPv6 位运算精确匹配），再匹配 `asn` 规则（直接比对 `request.cf.asn`）。
     - 若命中：写 `Blocked` 日志；仅首次命中时自增规则 `hits`、`last_hit_at` 并推送日志频道；**不清除验证会话**（留待超时处置），网页返回与 Turnstile 失败完全一致的提示「验证状态异常，请再试一次！」。
   - **通过**：向 DO 发起原子 `claimByTurnstileId(challenge_id)`（同时清理 D1 `turnstile_index`）。
     - 若已被抢先消耗（过期/人工处理/重复提交），返回「验证已过期或已完成」。
     - 解禁成员（或批准入群申请），写 `Passed` 日志，推 `#PASS` 日志（附验证 ID），按群策略删除或编辑原验证消息，返回成功页。

### 4.4 拦截群外 Guest Bot (`message` 更新)
1. 判断消息是否携带 Bot API 10.0 Guest Mode 召唤者字段（需按最新 Bot API schema 校验，避免误判普通消息或普通 inline bot）。
2. 检查群策略 `block_guest_bots` 是否开启。
3. 豁免检查：召唤者为匿名管理员（`caller_chat.id === chat_id`）、本群关联频道（`getChat().linked_chat_id === caller_chat.id`）、或本群管理员（`getChatMember`）。
4. 收集待删消息 ID：`[message.message_id]`，若 `reply_to_message` 的发送者为召唤者则一并加入，调用 `deleteMessages`。
5. 在 DO 中执行 `guest_bot_dedup`（300 秒窗口）：
   - 非首次：仅尝试封禁当前 guest bot 后返回。
   - 首次：封禁召唤者（个人用 `banChatMember`，频道身份用 `banChatSenderChat`），尝试封禁 guest bot，写 `#GUEST_BOT` 日志，群内发 60 秒后自动删除的处置提示。

### 4.5 Telegram Mini App 鉴权与路由
- **入口**：
  - 群内 `/config`：实时查发信人是否为群主或同时具有 `can_delete_messages && can_restrict_members`；通过后回复跳转 Bot 私聊的按钮（`?start=config_<chat_id>`），命令与回复 60 秒后自动删除。
  - 私聊 `/config`：弹出 Telegram 原生群组选择器（`KeyboardButtonRequestChat`，筛选用户有两项权限且 Bot 已入群）；收到 `chat_shared` 后下发 `web_app` 按钮。
  - 私聊 `/admin`：仅 `ADMIN_IDS` 可用，下发带 `?view=admin` 的 `web_app` 按钮。
- **鉴权模型**：
  - 所有 `/miniapp/api/*` 必须携带 `Authorization: tma <initData>`。
  - 服务端使用 Web Crypto 计算 HMAC-SHA256 校验签名，校验 `auth_date` 未超过 `MINIAPP_INIT_DATA_TTL`（默认 86400 秒）且允许 60 秒时钟偏移。
  - 群配置接口每次请求均实时调 `getChatMember` 校验权限；管理面板接口校验 `user.id ∈ ADMIN_IDS`。

---

## 5. HTTP 路由契约

| 方法与路径 | 用途 | 鉴权 |
| --- | --- | --- |
| `POST /webhook` | 接收 Telegram Bot API Webhook | `X-Telegram-Bot-Api-Secret-Token` |
| `GET /` | 公开状态页（缓存 5 分钟） | 无 |
| `GET /healthz` | D1 连通性健康检查 | 无 |
| `GET /recaptcha` | 渲染 Turnstile 验证页（`no-store`） | 有效 `challenge` 参数 |
| `POST /recaptcha` | 提交 Turnstile Token 完成验证 | 有效 `challenge` 参数 |
| `GET /miniapp` | Telegram Mini App 前端页面 | 无（数据需 API 鉴权） |
| `GET /miniapp/api/chats/:chatId` | 读取群策略（含群标题、是否 Bot 管理员标记） | `tma` + 群管实时权限 |
| `PUT /miniapp/api/chats/:chatId` | 保存群策略 | `tma` + 群管实时权限 |
| `GET /miniapp/api/admin/logs` | 按 `challenge_id` 或 `user_id` 查询验证日志 | `tma` + `ADMIN_IDS` |
| `GET /miniapp/api/admin/ip/:ip` | 按 IP 查询通过验证的用户（按群分组） | `tma` + `ADMIN_IDS` |
| `POST /miniapp/api/admin/ip/:ip/ban` | 对指定 IP 在指定群的已通过用户执行批量封禁 | `tma` + `ADMIN_IDS` |
| `GET /miniapp/api/admin/ipblock` | 分页/搜索 IP 与 ASN 封锁规则 | `tma` + `ADMIN_IDS` |
| `POST /miniapp/api/admin/ipblock` | 新增 CIDR / ASN 规则（含规范化与前缀校验） | `tma` + `ADMIN_IDS` |
| `DELETE /miniapp/api/admin/ipblock/:id` | 删除封锁规则 | `tma` + `ADMIN_IDS` |
| `GET /miniapp/api/admin/ipblock/check/:ip` | 测试指定 IP 是否命中规则（CIDR 本地匹配，ASN 可选外部查询） | `tma` + `ADMIN_IDS` |
| `POST /miniapp/api/admin/leave` | 发送退群声明并离开指定群 | `tma` + `ADMIN_IDS` |
| `GET\|PUT /miniapp/api/admin/defaults` | 读取/热更新全局默认策略（替代 `/reload`） | `tma` + `ADMIN_IDS` |
| `POST /admin/setup-webhook` (可选 CLI 脚本) | 注册 Webhook 与同步 Bot 命令菜单 | 部署阶段 CLI 执行 |
