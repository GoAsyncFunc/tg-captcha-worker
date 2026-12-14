# `tg-ad-guard-bot` 全量反广告与群防能力融合方案 (`AD_GUARD_FUSION.md`)

本文档规划如何将 `jasonbitsmith/tg-ad-guard-bot` 的**全部群防与反广告能力**融入现有 `GoAsyncFunc/tg-captcha-worker`（TypeScript + Hono + D1 + 按群 SQLite Durable Object + 多租户 Mini App）。

---

## 1. 融合原则

1. **保留现有核心优势，不做破坏性重构**
   - 保留 `tg-captcha-worker` 的 **Turnstile 网页验证 + 原生 `request.cf.asn` IP/ASN 封锁 + 实时 `getChatMember` 多租户 Mini App** 体系；
   - 保留按群 SQLite Durable Object (`ChatCoordinator`) + D1 全局查询的双层存储架构；
   - 现有 `migrations/0001_initial.sql` 与 24 条回归测试保持向后兼容。
2. **去私人化、通用化**
   - **剔除作者私有业务**：DMIT 补货雷达、Waffo 支付通知（`@waffo/pancake-ts`）、Bookscape、作者私有频道硬编码与客服工单；
   - **规则与 AI Prompt 通用化**：将原版高度特化于 VPS/GV/VISA 卡群的规则抽离为「可选规则包（默认关闭）」，AI 审核提示词支持按群自定义主题描述。
3. **冲突能力统一策略**
   - **入群验证**：保留 `math` / `recaptcha`（Turnstile），新增 `channel`（关注指定频道）和 `choice`（关注频道或答题二选一）；
   - **Guest Bot 处理**：保留当前严防模式（删回复+删召唤+封召唤者+封 bot）为默认，增加群配置 `guest_bot_mode: 'block_all' | 'filter_only' | 'off'`；
   - **权限模型**：坚持多租户 Mini App——各群管理员通过 `/config` 只改本群策略/词库/欢迎语/静默/内容锁；Bot 管理员通过 `/admin` 管全局 IP/ASN、跨群联防、广告样本审核、申诉、备份与日报。

---

## 2. 完整功能融合矩阵（6 大域）

### 域 A：入群防御升级
- **CAS 公开反垃圾黑名单**：调用 `https://api.cas.chat/check?user_id=...`（2.5s 超时、fail-open、DO 内缓存：命中 30 天 / 正常 1 天 / 异常 10 分钟）。
- **昵称与简介（Bio）广告筛查**：结合昵称 + `getChat(user_id).bio` 跑规则引擎（单昵称不误杀，须命中高分或黑名单域名/高危模板），DO 缓存 24h。
- **扩展验证方式**：支持 `math`、`recaptcha`（Turnstile）、`channel`（验证是否订阅指定频道）、`choice`（订阅频道或 6 选 1 按钮二选一）。
- **验证前自行退群自动清理**：未通过验证的成员主动离开时，立即撤销 DO 会话并删除群内验证消息，**不记入全局超时黑名单**。
- **邀请来源统计**：记录携带 `invite_link` 的入群事件（仅存链接名称与哈希，不存完整私人链接）。

### 域 B：群内反广告规则引擎与群管命令
- **富文本内容提取（`src/domain/message-content.ts`）**：统一提取正文/图片说明、隐藏链接（`text_link`）、内联键盘按钮文字与 URL、投票（`poll`）、清单（`checklist`）、名片（`contact`）、地点（`venue`）。
- **文本归一化与分类器（`src/domain/filters.ts`）**：
  - NFKC 规范化 + 常见广告繁简转换 + 零宽字符/干扰符剥离；
  - 英文/数字短词边界保护（防止 `usdt` / `u` 误伤普通英文单词）；
  - 按群独立关键词黑名单（`/addword`、`/removeword`、`/listwords`）与域名黑白名单（自动匹配子域名）；
  - 分段广告拼接（同账号同群 3 分钟内最多拼接 5 条文本）；
  - 跨账号同文案指纹（`campaignFingerprint`）作为辅助加分证据，不单独定罪。
- **刷屏、新人保护与内容锁**：
  - 60 秒窗口刷屏检测（同内容重复 >= 3 次或总消息 >= 8 条）；
  - 验证通过后的新人观察期（可配置 N 分钟内禁止发链接/媒体）；
  - 群内容锁（`link` / `invite` / `forward` / `inline` / `photo` / `video` / `gif` / `file` / `audio` / `sticker`）。
- **警告、白名单与手动执法命令**：
  - `/status`（策略与 Bot 权限自检）、`/warnings`、`/clearwarn`、`/allow`、`/unallow`、`/mute`、`/unmute`、`/kick`、`/ban`、`/unban`；
  - 管理员回复漏拦广告发 `/spam`（或 `/漏拦`）：删消息 + 永久封禁 + 生成待审核全局样本（可选择是否触发联防）；
  - 普通成员回复可疑消息发 `/report`：推送带「封禁 / 忽略」按钮的审核通知给管理员。

### 域 C：Cloudflare Workers AI 二次判断与图片 OCR（可选绑定 `env.AI`）
- **AI 二次审核（`src/services/ai-review.ts`）**：
  - 仅对规则引擎命中的「灰区消息」（如单独命中弱关键词、无明确外链/联系方式、疑似招揽话术）触发；
  - 调用 `@cf/meta/llama-3.3-70b-instruct-fp8-fast` 输出严格 JSON：`{ decision: 'ad'|'normal'|'uncertain', confidence, reason, evidence[] }`；
  - **强防误封校验**：必须 `decision === 'ad' && confidence >= 0.95` 且每条 `evidence` 在原文中逐字存在才执行封禁；
  - 按群与全局每小时配额限流（如每群 20 次/小时、全局 100 次/小时），支持群自定义主题说明。
- **图片 OCR（`src/services/ocr.ts`）**：
  - 对含图消息（优先新人或无文字纯图广告）下载中等尺寸缩略图调用 Workers AI 视觉/OCR 模型提取文字，送入同一规则引擎；
  - 按群固定 1 小时配额窗口 + `file_unique_id` 缓存，超额跳过不阻塞正常消息。

### 域 D：跨群联防、样本审核、案例库与申诉闭环
- **全局广告样本库（D1 `ad_samples`）**：支持 `text`（归一化 >= 6 字符）、`domain`、`photo`（`file_unique_id`）；新增默认 `pending`（待审核），启用前必须经过案例库预览（15 分钟预览票据）防误杀。
- **人工确认案例库与相似度（D1 `review_cases` + `src/domain/similarity.ts`）**：保存脱敏后的正常消息与广告案例（90 天、上限 500 条），用于新样本启用预览、规则回放测试与 bigram 相似度辅助判断。
- **跨群联防与误封一键撤销（D1 `federation_groups` / `federation_cases` + 按群 DO 队列）**：
  - 只有加入联防的群才触发跨群封禁；目标群各自入队独立持久任务，单群失败不阻塞其他群；
  - 记录每个群的**封禁所有权**（`owned`）；点击通知上的「误封，解封并信任」时，停用命中样本、取消未执行任务、仅解封本 Bot 此次产生的封禁、自动把误封原文写入正常案例库，并汇总逐群解封结果。
- **误封申诉（D1 `appeals`）**：被封用户私聊 Bot 发 `/start` 可查看封禁原因并提交申诉（限流 20 次/小时），管理员收到带「解封 / 驳回」按钮的私聊通知。
- **规则试运行（DO `rule_trials`）**：新关键词或域名先观察命中与示例，不执行处罚，人工核对后再正式启用。

### 域 E：应急防护与群运营工具
- **应急防轰炸（Raid Mode）**：手动开启 5～120 分钟或短时间批量加群/广告爆发自动触发，临时开启按钮/Turnstile 验证并限制新人媒体与外链，到期自动恢复原策略。
- **欢迎语与群规（`/rules`）**：支持 `{name}` / `{group}` 占位符、自定义链接按钮、5 分钟内新人欢迎卡合并、定时清理旧欢迎语；群规 <= 190 字弹窗展示，更长则跳转私聊。
- **夜间静默（Quiet Hours）**：按群配置静默时段（如 `00:00-08:00`），保存群原有默认权限，到点自动 `setChatPermissions` 禁言与恢复，**全部由按群 DO Alarm 驱动**。
- **定时群公告 & 活跃度统计**：按群配置最多 10 条定时公告，记录每日发言与进退群统计。

### 域 F：持久化任务队列与运维保障
- **DO 持久化任务执行器（升级 `scheduled_tasks` -> `jobs`）**：
  - 每个处罚/联防/通知/删消息任务拆分为带完成标记的 `steps`，重试不重复扣警告或重复封禁；
  - 遇到 Telegram 429 自动按 `retry_after` 退避（最多 6 次）；永久失败转 `failed` 并附中文排障建议，支持后台手动重试或忽略。
- **运维闭环**：
  - **每日日报**（北京时间 09:00，按接收人/分段持久化进度，防重复发送）；
  - **每 5 分钟健康自检**（检查 Webhook 状态、逾期积压/失败任务、群权限异常，异常与恢复各提醒一次）；
  - **配置备份与恢复**（导出群配置+词库+样本+联防名单 JSON，恢复前强制差异预览，逐群落盘）；
  - **管理操作审计日志**（保留 90 天，记录操作人、目标、前后差异）。

---

## 3. 统一消息处理流水线（优先级约束）

在 `src/handlers/webhook.ts` 中严格按以下顺序分发，防止各模块互相抢占：

```text
Webhook Update (校验 Secret Token + ChatCoordinator update_id 去重)
  │
  ├── chat_join_request ──▶ CAS/昵称筛查 ──▶ 入群验证 (Turnstile / Math / Channel / Choice)
  │
  ├── chat_member ────────▶ Bot 自介 / 记录邀请来源
  │                         └─ 新成员入群 ──▶ CAS 筛查 ──▶ 全局超时黑名单 ──▶ 应急防轰炸统计
  │                                          ──▶ 入群验证 ──▶ (通过后发送合并欢迎语 + 进入新人观察期)
  │
  ├── callback_query ─────▶ 路由前缀分发:
  │                         - "appeal:*"   误封申诉审核
  │                         - "undo:*"     误封一键撤销联防
  │                         - "report:*"   成员举报处置 (封禁/忽略)
  │                         - "rules:*"    群规弹窗
  │                         - "verify:*"   频道验证 / 选项验证
  │                         - 其余         现有数学题 / 管理员 PASS-DENY
  │
  └── message / edited_message
        ├── [群聊]
        │    1. 成员退群服务消息 ──▶ 若未通过验证则撤销 DO 会话并删验证提示 + 删服务消息
        │    2. 进群服务消息 ──────▶ 删服务消息
        │    3. Guest Bot 消息 ────▶ block_all: 沿用现有严防封杀 | filter_only: 送入反广告规则引擎
        │    4. 待验证成员发言 ────▶ 立即删除并记日志
        │    5. 管理员/白名单豁免 ─▶ 仅执行群管命令 (/config, /help, /status, /spam, /addword, /ban ...)
        │    6. 普通成员指令 ──────▶ @admin, /report, /rules
        │    7. 反广告与秩序检测 ──▶ 富文本提取 ──▶ 内容锁 / 新人链接媒体限制 / 刷屏检测
        │                            ──▶ 规则试运行(仅记录) ──▶ 关键词/域名/全局样本/分段拼接/相似度
        │                            ──▶ (灰区且开启AI) Workers AI 二次判断 / (纯图) OCR
        │                            ──▶ 生成持久化 Job (删消息 / 警告 / 禁言 / 封禁 / 联防派发)
        │
        └── [私聊]
             - chat_shared / forward_origin / /start (Turnstile / config_ / 申诉入口 / rules_)
             - /config / /admin / /ping / /help
```

---

## 4. 存储与绑定扩展设计

### 4.1 D1 新增迁移（`migrations/0002_ad_guard.sql`）
只放需要**跨群检索、全局共享或管理后台分页查询**的表：
- `ad_samples (id, kind, value, label, status, created_by, created_at, reviewed_at, hits)`
- `review_cases (id, verdict, text_redacted, compact, source_chat_id, created_at)`
- `federation_groups (chat_id PRIMARY KEY, enabled, updated_at)`
- `federation_cases (id PRIMARY KEY, user_id, source_chat_id, sample_ids_json, reversed, groups_json, created_at)`
- `appeals (id PRIMARY KEY, user_id, chat_id, ban_action, reason_text, status, handled_by, created_at, updated_at)`
- `admin_audit (id, actor_id, operation, target, diff_json, status, created_at)`
- `backup_snapshots (id, created_by, payload_json, created_at)`

### 4.2 `ChatCoordinator` DO 内置 SQLite 新增表（单群高频实时状态）
- `group_guard_config (key PRIMARY KEY, value_json)`（存反广告策略、内容锁、新人观察期、欢迎语/群规、夜间静默、公告、AI/OCR 开关与主题）
- `group_keywords (word PRIMARY KEY, created_at)` & `group_domains (domain PRIMARY KEY, kind TEXT)`（`allow` / `deny`）
- `member_warnings (user_id PRIMARY KEY, count, last_at)` & `member_whitelist (user_id PRIMARY KEY, added_by, added_at)`
- `member_profiles (user_id PRIMARY KEY, username, display_name, joined_at, verified_at, last_seen)`
- `recent_messages (id, user_id, text_norm, fingerprint, created_at)`（支撑 60s 刷屏 + 3 分钟分段广告拼接 + 跨账号指纹）
- `moderation_logs (id, ts, user_id, action, outcome, score, reasons_json, summary)`（保留 30 天，支撑日报与后台检索）
- `rule_trials (id, kind, value, hits, examples_json, created_at)`
- `jobs (id PRIMARY KEY, plan_json, status, attempts, due_at, last_error, created_at)`（替代并兼容原 `scheduled_tasks`）

### 4.3 `wrangler.jsonc` 变更
- 新增 Workers AI 绑定（可选，不开启群 AI 时零调用）：
  ```jsonc
  "ai": { "binding": "AI" }
  ```
- Cron 扩展为每 5 分钟一次：
  ```jsonc
  "triggers": { "crons": ["*/5 * * * *"] }
  ```
  在 `scheduled()` 中按时间分流：每 5 分钟跑健康自检，每天 01:00 UTC（北京时间 09:00）发日报并清理过期 `turnstile_index`。

---

## 5. 分阶段实施规划（5 个 Phase）

| Phase | 核心交付 | 独立验收标准 |
| --- | --- | --- |
| **Phase 1：底座升级 + 核心反广告引擎** | DO 升级为持久化多步 `jobs` 执行器；富文本提取 + 繁简归一 + 规则引擎；按群词库/域名黑白名单；刷屏/内容锁/新人观察期；全套群管指令（`/status` `/addword` `/removeword` `/listwords` `/warnings` `/clearwarn` `/allow` `/unallow` `/ban` `/kick` `/unmute` `/unban` `/spam` `/report`）；验证前自行退群清理 | 模拟富文本隐藏链接、繁体变体、分段广告、刷屏、白名单豁免、管理员 `/spam` 全通过 `workerd` 集成测试 |
| **Phase 2：前置筛查 + 验证扩展 + 群运营** | CAS 黑名单 + 昵称/Bio 筛查；`channel` / `choice` 入群验证；Raid 应急防轰炸；欢迎语合并卡片 + `/rules` 群规；夜间静默（DO Alarm）；定时群公告与活跃统计 | 模拟 CAS 命中、频道验证、Raid 自动触发与到期恢复、静默开关恢复原权限测试全通过 |
| **Phase 3：Workers AI 二次审核 + 图片 OCR** | 接入 `env.AI`（Llama 3.3 70B + 视觉 OCR）；结构化 JSON + 原文 `evidence` 强校验；按群/全局小时配额；支持群自定义主题 Prompt | 模拟灰区广告 AI 确认、低置信度/伪造 evidence 拒判、OCR 配额耗尽降级测试全通过 |
| **Phase 4：跨群联防 + 样本/案例库 + 申诉闭环** | D1 `0002_ad_guard.sql`；全局样本审核 + 案例库预览票据；跨群联防派发、单群重试、误封一键逐群解封并信任；被封用户 `/start` 申诉流程；规则试运行 `rule_trials` | 模拟 3 群联防封禁、单群失败重试、一键撤销保留非本案封禁、误封申诉闭环测试全通过 |
| **Phase 5：Mini App 全功能面板 + 运维闭环** | 扩展 `/miniapp`：群配置页增加反广告/词库/欢迎语/静默/内容锁/试运行/Raid 卡片；Bot 管理页增加联防/样本/案例/申诉/失败任务重试/配置备份恢复/审计日志；每 5 分钟健康自检 + 北京时间 09:00 日报 | 全量 Mini App 权限隔离测试、备份差异预览与恢复测试、全套单元测试 + `workerd` 集成测试 + `wrangler deploy --dry-run` 全绿 |
