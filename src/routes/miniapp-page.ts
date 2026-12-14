import { Hono } from 'hono';
import type { Env } from '../env';

const MINIAPP_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CAPTCHA &amp; Ad-Guard 配置面板</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <link rel="stylesheet" href="/miniapp.css">
</head>
<body>
  <div class="app">
    <nav id="tabs" class="tabs hidden">
      <button type="button" class="tab active" data-tab="chat">群组配置</button>
      <button type="button" class="tab" data-tab="admin">Bot 管理</button>
    </nav>

    <div id="status-banner" class="banner hidden"></div>

    <section id="tab-chat" class="panel">
      <h1 id="chat-title">加载群组配置中…</h1>
      <form id="chat-form" class="form hidden">
        <h2>入群验证与基础防护</h2>
        <label class="field">
          <span>验证方式</span>
          <select name="challenge_type">
            <option value="math">数学题验证</option>
            <option value="recaptcha">Cloudflare Turnstile 网页验证</option>
            <option value="channel">关注指定频道验证</option>
            <option value="choice">关注频道或答题二选一</option>
          </select>
        </label>
        <label class="field">
          <span>验证超时时间（秒，1-3600）</span>
          <input type="number" name="challenge_timeout" min="1" max="3600" required>
        </label>
        <label class="field">
          <span>验证超时处理</span>
          <select name="challenge_timeout_action">
            <option value="kick">移出群组 (kick)</option>
            <option value="ban">永久封禁 (ban)</option>
          </select>
        </label>
        <label class="field">
          <span>验证答错处理</span>
          <select name="challenge_failed_action">
            <option value="kick">移出群组 (kick)</option>
            <option value="ban">永久封禁 (ban)</option>
          </select>
        </label>
        <label class="toggle">
          <input type="checkbox" name="enable_global_blacklist">
          <span>启用全局超时黑名单</span>
        </label>
        <label class="toggle">
          <input type="checkbox" name="enable_ip_reputation">
          <span>启用 IP / ASN 封锁检测（仅网页验证生效）</span>
        </label>
        <label class="toggle">
          <input type="checkbox" name="block_guest_bots">
          <span>拦截群外 Guest Bot 广告回复</span>
        </label>
        <button type="submit" class="btn primary">保存入群验证配置</button>
      </form>

      <form id="guard-form" class="form hidden">
        <h2>反广告引擎与群运营</h2>
        <label class="toggle"><input type="checkbox" name="ad_guard_enabled"><span>启用群内反广告引擎</span></label>
        <label class="toggle"><input type="checkbox" name="cas_enabled"><span>启用 CAS 全网广告号筛查</span></label>
        <label class="toggle"><input type="checkbox" name="profile_check_enabled"><span>启用昵称 / 简介广告筛查</span></label>
        <label class="toggle"><input type="checkbox" name="vps_preset_enabled"><span>启用 VPS/账号卡段特化广告规则包</span></label>
        <label class="field">
          <span>Guest Bot 处置模式</span>
          <select name="guest_bot_mode">
            <option value="block_all">严防（删回复+删召唤+封召唤者与 Bot）</option>
            <option value="filter_only">仅送反广告检测（不封召唤者）</option>
            <option value="off">关闭</option>
          </select>
        </label>
        <label class="field">
          <span>验证频道（@username，用于频道验证模式）</span>
          <input type="text" name="verification_channel" placeholder="@your_channel">
        </label>
        <label class="toggle"><input type="checkbox" name="new_member_link_guard"><span>新人保护期内禁止发外链</span></label>
        <label class="toggle"><input type="checkbox" name="new_member_media_guard"><span>新人保护期内禁止发媒体</span></label>
        <label class="toggle"><input type="checkbox" name="ai_review_enabled"><span>启用 Cloudflare Workers AI 二次审核</span></label>
        <label class="field">
          <span>AI 审核群主题描述</span>
          <input type="text" name="ai_group_topic" placeholder="例如：综合技术交流群">
        </label>
        <label class="toggle"><input type="checkbox" name="ocr_enabled"><span>启用图片 OCR 广告识别</span></label>
        <label class="toggle"><input type="checkbox" name="welcome_enabled"><span>启用合并欢迎语</span></label>
        <label class="field">
          <span>欢迎语模板（支持 {name} 与 {group}）</span>
          <input type="text" name="welcome_message">
        </label>
        <label class="field">
          <span>群规内容（留空关闭 /rules）</span>
          <input type="text" name="rules_message" placeholder="输入本群规则">
        </label>
        <label class="toggle"><input type="checkbox" name="quiet_enabled"><span>启用夜间静默（北京时间）</span></label>
        <div class="row">
          <input type="text" name="quiet_start" placeholder="00:00">
          <input type="text" name="quiet_end" placeholder="08:00">
        </div>
        <label class="field">
          <span>本群关键词黑名单（逗号分隔）</span>
          <input type="text" name="keywords_csv" placeholder="日结,兼职,刷单">
        </label>
        <label class="field">
          <span>域名黑名单（逗号分隔）</span>
          <input type="text" name="domain_deny_csv" placeholder="spam.example.com">
        </label>
        <label class="field">
          <span>域名白名单（逗号分隔）</span>
          <input type="text" name="domain_allow_csv" placeholder="github.com">
        </label>
        <button type="submit" class="btn primary">保存反广告与群防配置</button>
      </form>

      <div id="raid-card" class="card hidden">
        <h2>应急防轰炸 (Raid Mode)</h2>
        <div id="raid-status" class="muted">当前状态：关闭</div>
        <div class="row">
          <button type="button" id="btn-raid-on" class="btn danger">开启 30 分钟防轰炸</button>
          <button type="button" id="btn-raid-off" class="btn">关闭防轰炸</button>
        </div>
      </div>

      <div id="modlogs-card" class="card hidden">
        <h2>近期反广告记录 &amp; 队列状态</h2>
        <div id="chat-modlogs" class="list"></div>
      </div>
    </section>

    <section id="tab-admin" class="panel hidden">
      <h1>Bot 管理面板</h1>

      <div class="card">
        <h2>全群总览与健康状态</h2>
        <div class="row">
          <button type="button" id="btn-refresh-overview" class="btn">刷新状态</button>
          <button type="button" id="btn-export-backup" class="btn primary">导出配置备份 JSON</button>
        </div>
        <div id="overview-result" class="list"></div>
      </div>

      <div class="card">
        <h2>跨群联防与误封撤销</h2>
        <div class="row">
          <input id="fed-chat-id" type="text" placeholder="群组 ID（如 -1001234567890）">
          <button type="button" id="btn-fed-add" class="btn primary">加入联防</button>
          <button type="button" id="btn-fed-remove" class="btn">移出联防</button>
        </div>
        <div id="fed-list" class="list"></div>
      </div>

      <div class="card">
        <h2>全局广告样本库 &amp; 误封申诉</h2>
        <div class="row">
          <button type="button" id="btn-load-samples" class="btn">刷新样本</button>
          <button type="button" id="btn-load-appeals" class="btn">刷新申诉</button>
        </div>
        <div id="samples-list" class="list"></div>
        <div id="appeals-list" class="list"></div>
      </div>

      <div class="card">
        <h2>验证日志查询</h2>
        <div class="row">
          <input id="log-query" type="text" placeholder="输入用户 ID 或验证 ID">
          <button type="button" id="btn-search-logs" class="btn">查询</button>
        </div>
        <div id="logs-result" class="list"></div>
      </div>

      <div class="card">
        <h2>按 IP 查询已通过用户 &amp; 封禁</h2>
        <div class="row">
          <input id="ip-query" type="text" placeholder="输入 IP 地址，例如 1.2.3.4">
          <button type="button" id="btn-search-ip" class="btn">查询</button>
        </div>
        <div id="ip-result" class="list"></div>
      </div>

      <div class="card">
        <h2>IP / ASN 封锁规则</h2>
        <div class="row">
          <input id="rule-input" type="text" placeholder="CIDR 或 ASN（如 108.187.4.0/24 或 AS138995）">
          <input id="rule-note" type="text" placeholder="备注（可选）">
          <button type="button" id="btn-add-rule" class="btn primary">添加</button>
        </div>
        <div class="row">
          <input id="rule-check-ip" type="text" placeholder="测试 IP 是否命中规则">
          <button type="button" id="btn-check-ip" class="btn">检测</button>
        </div>
        <div id="rule-check-result" class="muted"></div>
        <div class="row">
          <input id="rule-search" type="text" placeholder="搜索规则或备注">
          <button type="button" id="btn-search-rules" class="btn">搜索</button>
        </div>
        <div id="rules-list" class="list"></div>
        <div id="rules-pager" class="pager"></div>
      </div>

      <div class="card">
        <h2>让 Bot 离开群组</h2>
        <div class="row">
          <input id="leave-chat-id" type="text" placeholder="群组 ID（如 -1001234567890）">
          <button type="button" id="btn-leave-chat" class="btn danger">退群</button>
        </div>
      </div>
    </section>
  </div>
  <script src="/miniapp.js"></script>
</body>
</html>`;

export function createMiniappPageRoute(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  app.get('/miniapp', (c) => c.html(MINIAPP_HTML));
  return app;
}
