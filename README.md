# Telegram CAPTCHA Bot (Cloudflare Workers Edition)

基于 **Cloudflare Workers + D1 + Durable Objects** 重写的 Telegram 入群验证与防骚扰机器人，核心业务与交互体验对齐 [NimaQu/Telegram-CAPTCHA-bot-pyrogram](https://github.com/NimaQu/Telegram-CAPTCHA-bot-pyrogram)，并结合 Cloudflare 边缘网络原生能力优化了 IP/ASN 封锁与定时任务可靠性。

## 功能范围

### 核心包含
1. **入群验证（普通入群 + 申请入群 Join Request）**
   - **Cloudflare Turnstile 网页验证**（默认支持私聊中转与申请入群直发链接）
   - **数学题验证**（四则运算 + Inline Keyboard 按钮）
   - **人工审核**：管理员点击「人工通过 PASS / 人工拒绝 DENY」
   - **超时与失败处置**：可按群配置 `kick` / `ban`、超时时间、自动删除验证与系统提示消息
   - **待验证发言拦截**：未通过验证前自动删除群内发言与进退群服务消息
2. **全局超时黑名单**
   - 验证超时的账号记入全局黑名单，短时间内再次入群自动踢出并累计尝试次数，超过移除窗口后自动释放
3. **IP / ASN 封锁与验证日志**
   - 支持 **IPv4/IPv6 CIDR** 与 **ASN** 规则封锁（针对人工打码农场）
   - 直接读取 Cloudflare 边缘原生 `CF-Connecting-IP` 与 `request.cf`（ASN、AS 组织、国家/城市），无需维护本地 MaxMind / 纯真数据库文件
   - 完整记录 `PageVisit / Failed / Passed / Blocked` 日志，支持按验证 ID、用户 ID、IP 反查并按群一键封禁
4. **Telegram Mini App 面板**
   - **群组配置面板（`/config`）**：支持群内跳转与私聊原生群组选择器（`request_chat`），实时校验群管权限
   - **Bot 管理面板（`/admin`）**：日志查询、按 IP 查人与封禁、IP/ASN 封锁规则增删查测、让 Bot 退群、全局默认配置热改
5. **拦截群外 Guest Bot**
   - 拦截 Telegram Bot API 10.0 Guest Mode 代发广告：默认严防（删回复与召唤消息、封禁召唤者与 bot，5 分钟去重），也可按群切换为仅送反广告检测或关闭
6. **全套反广告与群防能力（融合自 `tg-ad-guard-bot`，已剔除私人模块）**
   - **入群前置筛查 & 扩展验证**：CAS 公开黑名单（`api.cas.chat`）、昵称/简介广告筛查、新增 `channel`（关注频道）与 `choice`（关注频道或答题二选一）验证、验证前自行退群自动清理验证消息且不记黑名单、邀请链接来源统计
   - **群内反广告规则引擎**：富文本提取（内联按钮/隐藏链接/投票/清单/名片/地点）、繁简与零宽归一、按群独立关键词与域名黑白名单、3 分钟分段广告拼接、跨账号同文案指纹、60 秒刷屏检测、新人观察期外链/媒体保护、群内容锁、规则试运行（`trial` 观察期）
   - **Workers AI 二次审核 + 图片 OCR**：可选开启 `env.AI` 对灰区消息做 Llama 3.3 70B 高置信度（`>=0.95` + 原文 `evidence`）复核与纯图 OCR，支持按群自定义主题与小时配额
   - **跨群联防 + 样本审核 + 误封纠错 & 申诉闭环**：全局广告样本（启用前强制案例库预览票据）、人工确认案例库与 bigram 相似度、跨群联防封禁与一键逐群撤销误封并信任、被封用户私聊 `/start` 误封申诉
   - **应急防护与群运营**：Raid 应急防轰炸（自动/手动 5–120 分钟）、合并欢迎语与 `/rules` 群规、夜间静默（自动恢复原群权限）、定时公告、多步幂等持久任务队列、每 5 分钟健康自检、北京时间 09:00 日报、配置备份差异预览与恢复
   - **群管指令**：`/status`、`/addword`、`/removeword`、`/listwords`、`/warnings`、`/clearwarn`、`/allow`、`/unallow`、`/mute`、`/unmute`、`/kick`、`/ban`、`/unban`、`/spam`（`/漏拦` `/missed`）、`/report`、`/rules`、`@admin`、`/help`、`/ping`

### 明确不包含（Non-Goals）
- 原仓库作者私人业务（DMIT 补货、Waffo 支付通知、Bookscape、客服工单、私有频道群发）
- 依赖 MTProto 协议的 `/sender <消息链接>` 与 `/clean`（清理已删号用户）
- 本地 `qqwry.dat` 与 `GeoLite2-ASN.mmdb` 二进制库加载

## 技术栈

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 运行时 | Cloudflare Workers (TypeScript) | 无服务器边缘执行，原生 HTTPS、Turnstile 同源、自带 IP/ASN 元数据 |
| HTTP 路由 | Hono | 轻量、零 Node 依赖、TypeScript 友好 |
| 持久化数据库 | Cloudflare D1 (SQLite) | 存储群配置、全局黑名单、验证日志、IP/ASN 封锁规则、全局默认配置 |
| 实时状态与定时 | Cloudflare Durable Objects (SQLite + Alarms) | 按群管理活跃验证会话、原子 `claim` 并发互斥、精确秒级超时踢人与延迟删消息 |
| 前端与静态资源 | Workers Static Assets + Vanilla JS/CSS | 承载 Turnstile 验证页 (`/recaptcha`) 与 Telegram Mini App (`/miniapp`) |
| 测试 | Vitest + `@cloudflare/vitest-pool-workers` | 在真实 `workerd` 环境中做单元测试与端到端集成测试 |

## 文档导航

- [架构设计文档 (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)：系统架构、D1 表结构、Durable Object 状态机、业务时序与 API 契约
- [开发规划 (`docs/PLAN.md`)](docs/PLAN.md)：分阶段里程碑、交付清单与测试验收标准
- [工程与安全约束 (`docs/CONSTRAINTS.md`)](docs/CONSTRAINTS.md)：安全红线、幂等与并发约束、Cloudflare/Telegram 平台边界
