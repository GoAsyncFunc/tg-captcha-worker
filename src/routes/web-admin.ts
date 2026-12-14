import { Hono } from 'hono';
import {
  buildClearCookieHeader,
  buildSetCookieHeader,
  normalizeAdminPath,
  redeemWebLoginToken,
  revokeWebSessionByCookie,
  verifyWebAdminCookie,
} from '../auth/web-session';
import { isBotAdmin, type Env } from '../env';

function renderWebAdminHtml(adminPath: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow, noarchive">
  <title>Bot 管理控制台</title>
  <link rel="stylesheet" href="/web-admin.css">
</head>
<body data-admin-path="${adminPath}">
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-title">🛡 CAPTCHA &amp; Ad-Guard</div>
        <div class="brand-sub">个人隐藏管理后台</div>
      </div>
      <nav class="nav" id="nav">
        <button type="button" class="nav-item active" data-view="overview">📊 全群总览</button>
        <button type="button" class="nav-item" data-view="chat">⚙️ 群组策略与词库</button>
        <button type="button" class="nav-item" data-view="ipblock">🧱 IP / ASN 封锁</button>
        <button type="button" class="nav-item" data-view="logs">🔎 验证日志 &amp; 按 IP 封禁</button>
        <button type="button" class="nav-item" data-view="federation">🌐 跨群联防与撤销</button>
        <button type="button" class="nav-item" data-view="samples">🧬 样本审核 &amp; 案例库</button>
        <button type="button" class="nav-item" data-view="appeals">📩 误封申诉</button>
        <button type="button" class="nav-item" data-view="backup">📦 备份与审计日志</button>
      </nav>
      <div class="sidebar-footer">
        <button type="button" id="btn-logout" class="btn danger full">退出登录</button>
      </div>
    </aside>

    <main class="main">
      <div id="banner" class="banner hidden"></div>

      <section id="view-overview" class="view">
        <div class="view-head">
          <h1>全群健康总览</h1>
          <button type="button" id="btn-refresh-overview" class="btn">刷新</button>
        </div>
        <div class="stats" id="overview-stats"></div>
        <div class="card">
          <h2>已接入群组</h2>
          <div id="overview-chats" class="list"></div>
        </div>
      </section>

      <section id="view-chat" class="view hidden">
        <div class="view-head">
          <h1>群组策略与反广告配置</h1>
          <select id="chat-selector" class="select-inline"></select>
        </div>
        <div class="grid-2">
          <form id="chat-captcha-form" class="card">
            <h2>入群验证与基础防护</h2>
            <label class="field"><span>验证方式</span>
              <select name="challenge_type">
                <option value="math">数学题验证</option>
                <option value="recaptcha">Cloudflare Turnstile 网页验证</option>
                <option value="channel">关注指定频道验证</option>
                <option value="choice">关注频道或答题二选一</option>
              </select>
            </label>
            <div class="row">
              <label class="field"><span>超时（秒）</span><input type="number" name="challenge_timeout" min="1" max="3600"></label>
              <label class="field"><span>超时处置</span><select name="challenge_timeout_action"><option value="kick">kick</option><option value="ban">ban</option></select></label>
              <label class="field"><span>答错处置</span><select name="challenge_failed_action"><option value="kick">kick</option><option value="ban">ban</option></select></label>
            </div>
            <label class="check"><input type="checkbox" name="enable_global_blacklist"><span>启用全局超时黑名单</span></label>
            <label class="check"><input type="checkbox" name="enable_ip_reputation"><span>启用 IP / ASN 封锁检测</span></label>
            <label class="check"><input type="checkbox" name="block_guest_bots"><span>拦截群外 Guest Bot</span></label>
            <button type="submit" class="btn primary">保存入群验证策略</button>
          </form>

          <form id="chat-guard-form" class="card">
            <h2>反广告、AI 与群运营</h2>
            <label class="check"><input type="checkbox" name="ad_guard_enabled"><span>启用反广告引擎</span></label>
            <label class="check"><input type="checkbox" name="cas_enabled"><span>启用 CAS 黑名单筛查</span></label>
            <label class="check"><input type="checkbox" name="profile_check_enabled"><span>启用昵称 / Bio 广告筛查</span></label>
            <label class="check"><input type="checkbox" name="vps_preset_enabled"><span>启用 VPS/账号特化规则包</span></label>
            <div class="row">
              <label class="field"><span>Guest Bot 模式</span>
                <select name="guest_bot_mode">
                  <option value="block_all">严防 (block_all)</option>
                  <option value="filter_only">仅过滤 (filter_only)</option>
                  <option value="off">关闭 (off)</option>
                </select>
              </label>
              <label class="field"><span>验证频道</span><input type="text" name="verification_channel" placeholder="@channel"></label>
            </div>
            <label class="check"><input type="checkbox" name="ai_review_enabled"><span>Workers AI 二次审核</span></label>
            <label class="field"><span>AI 群主题</span><input type="text" name="ai_group_topic"></label>
            <label class="check"><input type="checkbox" name="ocr_enabled"><span>图片 OCR 识图</span></label>
            <label class="check"><input type="checkbox" name="new_member_link_guard"><span>新人禁外链</span></label>
            <label class="check"><input type="checkbox" name="new_member_media_guard"><span>新人禁媒体</span></label>
            <label class="check"><input type="checkbox" name="welcome_enabled"><span>合并欢迎语</span></label>
            <label class="field"><span>欢迎语模板</span><input type="text" name="welcome_message"></label>
            <label class="field"><span>群规 (/rules)</span><textarea name="rules_message" rows="3"></textarea></label>
            <div class="row">
              <label class="check"><input type="checkbox" name="quiet_enabled"><span>夜间静默</span></label>
              <input type="text" name="quiet_start" placeholder="00:00">
              <input type="text" name="quiet_end" placeholder="08:00">
            </div>
            <label class="field"><span>关键词黑名单（逗号分隔）</span><textarea name="keywords_csv" rows="2"></textarea></label>
            <label class="field"><span>域名黑名单（逗号分隔）</span><input type="text" name="domain_deny_csv"></label>
            <label class="field"><span>域名白名单（逗号分隔）</span><input type="text" name="domain_allow_csv"></label>
            <button type="submit" class="btn primary">保存反广告与词库</button>
          </form>
        </div>

        <div class="grid-2">
          <div class="card">
            <h2>🚨 应急防轰炸 (Raid Mode)</h2>
            <div id="raid-info" class="muted">状态加载中…</div>
            <div class="row">
              <button type="button" id="btn-raid-on" class="btn danger">开启 30 分钟</button>
              <button type="button" id="btn-raid-off" class="btn">关闭</button>
            </div>
          </div>
          <div class="card">
            <h2>🧪 规则试运行（观察不处罚）</h2>
            <div class="row">
              <select id="trial-kind"><option value="keyword">关键词</option><option value="domain">域名</option></select>
              <input id="trial-val" type="text" placeholder="输入试运行词或域名">
              <button type="button" id="btn-add-trial" class="btn primary">添加</button>
            </div>
            <div id="trials-list" class="list"></div>
          </div>
        </div>

        <div class="card">
          <h2>近期处置日志 &amp; 失败任务队列</h2>
          <div id="chat-jobs" class="list"></div>
          <div id="chat-logs" class="list"></div>
        </div>
      </section>

      <section id="view-ipblock" class="view hidden">
        <h1>IP / ASN 封锁规则</h1>
        <div class="card">
          <div class="row">
            <input id="rule-input" type="text" placeholder="CIDR 或 ASN，如 108.187.4.0/24 或 AS138995">
            <input id="rule-note" type="text" placeholder="备注（可选）">
            <button type="button" id="btn-add-rule" class="btn primary">添加规则</button>
          </div>
          <div class="row">
            <input id="rule-check-ip" type="text" placeholder="输入任意 IP 测试是否会被拦">
            <button type="button" id="btn-check-ip" class="btn">检测 IP</button>
            <input id="rule-search" type="text" placeholder="搜索规则或备注">
            <button type="button" id="btn-search-rules" class="btn">搜索</button>
          </div>
          <div id="rule-check-out" class="muted"></div>
          <div id="rules-list" class="list"></div>
          <div id="rules-pager" class="pager"></div>
        </div>
      </section>

      <section id="view-logs" class="view hidden">
        <h1>Turnstile 验证日志 &amp; 按 IP 封禁</h1>
        <div class="grid-2">
          <div class="card">
            <h2>按用户 ID / 验证 ID 查日志</h2>
            <div class="row">
              <input id="log-query" type="text" placeholder="用户 ID 或验证 ID">
              <button type="button" id="btn-search-logs" class="btn primary">查询</button>
            </div>
            <div id="logs-out" class="list"></div>
          </div>
          <div class="card">
            <h2>按 IP 查已通过用户并封禁</h2>
            <div class="row">
              <input id="ip-query" type="text" placeholder="例如 1.2.3.4">
              <button type="button" id="btn-search-ip" class="btn primary">查询</button>
            </div>
            <div id="ip-out" class="list"></div>
          </div>
        </div>
      </section>

      <section id="view-federation" class="view hidden">
        <h1>跨群联防与误封撤销</h1>
        <div class="card">
          <div class="row">
            <input id="fed-chat-id" type="text" placeholder="群组 ID（如 -1001234567890）">
            <button type="button" id="btn-fed-add" class="btn primary">加入联防</button>
            <button type="button" id="btn-fed-rm" class="btn">移出联防</button>
          </div>
          <div id="fed-groups" class="muted"></div>
          <div id="fed-cases" class="list"></div>
        </div>
      </section>

      <section id="view-samples" class="view hidden">
        <h1>全局广告样本与人工案例库</h1>
        <div class="grid-2">
          <div class="card">
            <h2>广告样本（启用前强制预览）</h2>
            <div class="row">
              <select id="sample-kind"><option value="text">文字</option><option value="domain">域名</option></select>
              <input id="sample-val" type="text" placeholder="样本内容（文字≥6字）">
              <button type="button" id="btn-add-sample" class="btn primary">新增</button>
            </div>
            <div id="samples-list" class="list"></div>
          </div>
          <div class="card">
            <h2>人工确认案例库（用于防误杀预览）</h2>
            <div class="row">
              <select id="case-verdict"><option value="normal">正常消息</option><option value="advertisement">确认广告</option></select>
              <input id="case-text" type="text" placeholder="输入样例文字（自动脱敏）">
              <button type="button" id="btn-add-case" class="btn primary">入库</button>
            </div>
            <div id="cases-list" class="list"></div>
          </div>
        </div>
      </section>

      <section id="view-appeals" class="view hidden">
        <h1>误封申诉处理</h1>
        <div class="card">
          <div id="appeals-list" class="list"></div>
        </div>
      </section>

      <section id="view-backup" class="view hidden">
        <h1>配置备份恢复与管理审计</h1>
        <div class="grid-2">
          <div class="card">
            <h2>导出 / 差异预览恢复</h2>
            <div class="row">
              <button type="button" id="btn-export-bk" class="btn primary">导出全部配置 JSON</button>
            </div>
            <textarea id="bk-input" rows="6" placeholder="粘贴备份 JSON 后先点「预览差异」，再点「确认恢复」"></textarea>
            <div class="row">
              <button type="button" id="btn-preview-bk" class="btn">1. 预览差异</button>
              <button type="button" id="btn-restore-bk" class="btn danger" disabled>2. 确认恢复</button>
            </div>
            <div id="bk-info" class="muted"></div>
          </div>
          <div class="card">
            <h2>最近管理操作审计（90 天）</h2>
            <div id="audit-list" class="list"></div>
          </div>
        </div>
      </section>
    </main>
  </div>
  <script src="/web-admin.js"></script>
</body>
</html>`;
}

export function createWebAdminRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.all('*', async (c, next) => {
    const adminPath = normalizeAdminPath(c.env.ADMIN_PATH);
    if (!adminPath) return next();

    const url = new URL(c.req.url);
    const pathname = url.pathname;
    if (pathname !== adminPath && !pathname.startsWith(`${adminPath}/`)) {
      return next();
    }

    // Strict anti-indexing & no-store headers on all hidden admin routes
    c.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
    c.header('Cache-Control', 'no-store');
    c.header('X-Frame-Options', 'DENY');
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );

    // 1. One-time login token redemption: GET /<ADMIN_PATH>/auth?token=...
    if (c.req.method === 'GET' && pathname === `${adminPath}/auth`) {
      const token = url.searchParams.get('token') ?? '';
      const redeemed = await redeemWebLoginToken(c.env.DB, token);
      if (!redeemed || !isBotAdmin(c.env, redeemed.userId)) {
        return c.text('Not Found', 404);
      }
      c.header('Set-Cookie', buildSetCookieHeader(redeemed.cookieValue, redeemed.maxAgeSeconds));
      return c.redirect(`${adminPath}/`, 302);
    }

    // 2. Logout endpoint: POST /<ADMIN_PATH>/logout
    if (c.req.method === 'POST' && pathname === `${adminPath}/logout`) {
      await revokeWebSessionByCookie(c.env.DB, c.req.header('Cookie'));
      c.header('Set-Cookie', buildClearCookieHeader());
      return c.json({ ok: true });
    }

    // 3. All other paths under /<ADMIN_PATH> require an active owner session cookie (else 404 stealth)
    const user = await verifyWebAdminCookie(c.env, c.req.header('Cookie'));
    if (!user) {
      return c.text('Not Found', 404);
    }

    if (c.req.method === 'GET' && (pathname === adminPath || pathname === `${adminPath}/`)) {
      return c.html(renderWebAdminHtml(adminPath));
    }

    return c.text('Not Found', 404);
  });

  return app;
}
