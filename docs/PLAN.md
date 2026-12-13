# 分阶段开发规划 (`PLAN.md`)

本项目采用分阶段迭代交付，每个里程碑均可独立构建、测试并验收，避免一次性堆积过多未验证代码。

---

## Milestone 0：工程脚手架与基础设施（基础层）

**目标**：建立可运行、可类型检查、可在本地 `workerd` 运行测试的 Cloudflare Workers 工程。

### 交付物
- `package.json`、`tsconfig.json`（开启 `strict: true`）、`wrangler.jsonc`
- D1 迁移脚本 `migrations/0001_initial.sql`
- 统一配置与环境变量解析模块 `src/config.ts`（启动/首请求校验必填 Secrets 与参数范围）
- Telegram Bot API 客户端封装 `src/telegram/client.ts`（含类型定义、错误处理、`429 Retry-After` 退避、统一日志脱敏）
- Webhook 入口 `POST /webhook`（Secret Token 校验）与 `/healthz`、`/` 路由
- Vitest + `@cloudflare/vitest-pool-workers` 测试框架配置

### 验收标准
- `npm run typecheck`、`npm run test`、`npx wrangler deploy --dry-run` 全部通过
- 无效 Secret Token 请求 `/webhook` 返回 `401`
- `/healthz` 在 D1 正常时返回 `200`

---

## Milestone 1：Durable Object 状态机与核心入群验证

**目标**：完整实现普通入群 + 申请入群的数学题验证、人工审核、超时处理与全局黑名单。

### 交付物
- `src/do/chat-coordinator.ts`：`ChatCoordinator` DO，内置 SQLite 表（`pending_challenges`、`scheduled_tasks`、`guest_bot_dedup`、`processed_updates`）及 Alarm 调度循环
- `src/db/repository.ts`：D1 数据访问层（`group_config`、`blacklist_user`、`turnstile_index`、`global_settings`）
- `src/domain/math.ts`：四则运算题生成器与键盘构造器（对齐 NimaQu）
- `src/handlers/challenge.ts`：
  - `chat_member` 普通入群（含 Bot 入群自介、全局黑名单自动踢出、禁言、下发验证）
  - `chat_join_request` 申请入群（私聊下发验证、处理屏蔽 Bot 异常）
  - `callback_query`（群内数学题、私聊数学题、管理员「人工通过 / 人工拒绝」）
  - 待验证成员发言拦截与进退群服务消息清理
  - Alarm 超时回调（拒绝申请 / 踢出或封禁 / 写入黑名单 / 审计日志 / 延迟删消息）

### 验收标准
- 模拟普通入群答对解禁、答错按群策略 kick/ban、超时触发 Alarm 踢出并写入黑名单
- 并发测试：同时触发「用户答题」与「超时 Alarm」，仅一方能 `claim` 成功，不出现重复处置
- 模拟申请入群通过/拒绝/超时全链路正常

---

## Milestone 2：Turnstile 网页验证与 IP / ASN 封锁

**目标**：打通 Turnstile 网页验证闭环，实现 CIDR/ASN 规则解析、实时拦截与完整验证日志。

### 交付物
- `src/domain/ipblock.ts`：
  - IPv4 / IPv6 解析与 CIDR 规范化（纯 TypeScript BigInt 位运算，零外部重依赖）
  - 前缀长度保护（IPv4 `>= /16`、IPv6 `>= /32`）
  - ASN 解析（支持 `AS138995` 与纯数字）
  - 规则匹配引擎（CIDR 优先 + ASN 匹配）
- `src/services/turnstile.ts`：Cloudflare Turnstile `siteverify` 客户端
- `src/routes/recaptcha.ts`：`GET|POST /recaptcha?challenge=...` 路由与安全响应头中间件（CSP、`no-store`、`X-Frame-Options: DENY`）
- `public/recaptcha.html` & `public/result.html` & `public/site.css`（或内联轻量模板）：移动端友好的 Turnstile 验证页与结果页
- `src/handlers/start.ts`：`/start <chat_id>` 私聊中转发放 Turnstile 链接

### 验收标准
- 完整跑通：入群 → 点击群内按钮跳私聊 `/start` → 打开 `/recaptcha` 记录 `PageVisit` → Turnstile 失败记 `Failed` → 命中 CIDR/ASN 规则记 `Blocked` 且页面报错与普通失败一致、会话不销毁 → 正常 IP 通过后原子 `claim` 解禁、记录 `Passed` 并推日志频道
- CIDR 单元测试覆盖 IPv4/IPv6 边界值、非规范化输入（如 `108.187.4.79/24` → `108.187.4.0/24`）、过短前缀拒绝

---

## Milestone 3：拦截群外 Guest Bot 与辅助群管命令

**目标**：补齐 Guest Bot 防护和群内/私聊常用指令。

### 交付物
- `src/handlers/guestbot.ts`：
  - 识别 Bot API 10.0 Guest Mode 消息（同时确认 Telegram Webhook JSON 字段结构）
  - 豁免管理员、匿名管理员、本群关联频道
  - 删除 guest bot 回复与召唤者原消息、封禁召唤者（支持个人与频道身份）与该 bot
  - DO 内 5 分钟去重、写 `#GUEST_BOT` 日志、群内提示 60 秒后自动删除
- `src/handlers/commands.ts`：
  - `/help`（校验群管权限，非管理员 3 秒后删除命令与提示）
  - `/ping`（仅 Bot 管理员）
  - `@admin` 呼叫具备权限的真人管理员（300 秒后删回复）
  - 转发用户消息给 Bot 查验证日志（仅 Bot 管理员）
- `scripts/setup-bot.ts`：一键注册 Webhook（含 `allowed_updates` 与 `secret_token`）并调用 `setMyCommands` 同步群聊/私聊/管理员命令菜单

### 验收标准
- Guest Bot 各种场景（普通用户召唤、频道身份召唤、管理员召唤豁免、同条消息召唤多个 guest bot 仅处置一次召唤者）集成测试通过
- `@admin`、`/help` 权限校验与自动删消息测试通过

---

## Milestone 4：Telegram Mini App（群配置面板 + Bot 管理面板）

**目标**：提供完整的 Mini App 前后端，复刻原版群策略配置与管理员运维面板。

### 交付物
- `src/auth/miniapp.ts`：`Authorization: tma <initData>` Web Crypto HMAC-SHA256 验签、TTL 与时钟偏移校验、实时 `getChatMember` 鉴权中间件
- `src/routes/miniapp-chat.ts`：`GET|PUT /miniapp/api/chats/:chatId`
- `src/routes/miniapp-admin.ts`：
  - `GET /miniapp/api/admin/logs`（按验证 ID / 用户 ID 查日志，附带记录中的归属地与 ASN）
  - `GET /miniapp/api/admin/ip/:ip` & `POST /miniapp/api/admin/ip/:ip/ban`（按 IP 查已通过用户并按群批量封禁，带分批限流保护）
  - `GET|POST|DELETE /miniapp/api/admin/ipblock` & `GET /miniapp/api/admin/ipblock/check/:ip`
  - `POST /miniapp/api/admin/leave`
  - `GET|PUT /miniapp/api/admin/defaults`
- `src/handlers/config.ts`：群内 `/config`（鉴权 + 跳转按钮 + 60 秒自删）、私聊 `/config`（`KeyboardButtonRequestChat` 群选择器 + `chat_shared` 响应）、私聊 `/admin`
- `public/miniapp.html`、`public/miniapp.js`、`public/miniapp.css`：适配 Telegram WebApp 主题色、支持「群配置」与「Bot 管理」双标签页

### 验收标准
- `initData` 伪造签名、过期签名、字段重复、越权修改他人群组全部返回 `401/403`
- 群管理员权限被撤销后立即无法读写该群配置
- IP 封锁规则增删改查、分页、搜索、检测全流程通过测试

---

## Milestone 5：加固、文档完善与上线检查清单

**目标**：生产环境就绪。

### 交付物
- `turnstile_index` 过期垃圾数据定时清理（轻量 Cron Trigger，每日一次）
- 部署文档 `docs/DEPLOY.md`（创建 D1、运行迁移、配置 Secrets、BotFather 开启 Bot-to-Bot Communication Mode、设置 Webhook 与 Mini App Menu Button）
- 全量测试覆盖率核验与模拟负载测试

### 验收标准
- 端到端在测试群完成真实部署验证清单（普通入群、申请入群、Turnstile、IP 封锁、Mini App、Guest Bot）

---

## 需在编码前与你确认的 3 个业务细节

1. **全局黑名单触发窗口语义**
   - 原版 `NimaQu` 代码中（`handlers/challenge.py:166`），判断条件为 `since_last_attempt > global_timeout_user_blacklist_remove`（默认 600 秒）才自动踢出，否则移除黑名单——这与 README 描述的「验证超时的账号**短时间内**再次入群会被直接移出」刚好相反。
   - **建议**：按 README 语义实现——**窗口内（`<= 600s`）再次入群直接自动踢出并刷新时间，超过窗口后自动移出黑名单恢复正常验证**（同时把窗口时长做成可配置项，默认如 600 秒或 24 小时）。
2. **管理面板「手动输入任意 IP 检查 ASN 规则」**
   - 网页验证时直接免费读取 `request.cf.asn`，零外部依赖；
   - 但在管理面板里管理员手动输入一个任意 IP（如 `1.2.3.4`）点「检查是否会被拦」时，Workers 拿不到该外部 IP 的 `request.cf.asn`。
   - **建议**：CIDR 规则本地即时匹配；ASN 检测默认通过可选配置接免费 RDAP / Team Cymru DNS-over-HTTPS（`1.1.1.1/dns-query` 查 `origin.asn.cymru.com`）即时解析，零 API Key、免费且在 Workers 上天然可用！
3. **默认验证方式**
   - 群组未单独配置时，默认验证方式选 `recaptcha`（Turnstile）还是 `math`？（你提到重点用 Turnstile，建议默认 `recaptcha`，群管可在 Mini App 切换为 `math`）。
