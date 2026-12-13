import { Hono } from 'hono';
import type { Env } from '../env';

const MINIAPP_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CAPTCHA Bot 配置面板</title>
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
        <label class="field">
          <span>验证方式</span>
          <select name="challenge_type">
            <option value="recaptcha">Cloudflare Turnstile 网页验证</option>
            <option value="math">数学题验证</option>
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
        <button type="submit" class="btn primary">保存配置</button>
      </form>
    </section>

    <section id="tab-admin" class="panel hidden">
      <h1>Bot 管理面板</h1>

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
