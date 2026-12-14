import { Hono } from 'hono';
import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { describeRule, matchIpBlockRules, parseIp } from '../domain/ipblock';
import { escapeHtml, formatTemplate, MESSAGES } from '../domain/messages';
import { parseRuntimeConfig, type Env } from '../env';
import { restoreMemberPermissions } from '../handlers/challenge';
import { sendWelcomeOnVerified } from '../handlers/welcome';
import { extractCfGeoMeta, formatIpMeta, sendAuditLog } from '../services/audit';
import { verifyTurnstileToken } from '../services/turnstile';
import { TelegramClient } from '../telegram/client';
import type { ChallengeSession } from '../types';

const VERIFY_FAILED_NOTICE = '验证状态异常，请再试一次！';

function renderLayout(title: string, body: string, extraHead = ''): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="/site.css">
  ${extraHead}
</head>
<body>
  <main class="card">
    ${body}
  </main>
</body>
</html>`;
}

function renderStatusPage(): string {
  return renderLayout(
    'Telegram CAPTCHA Bot',
    `<h1>Telegram CAPTCHA Bot</h1>
     <p class="muted">入群验证服务运行正常（Cloudflare Workers）。</p>`,
  );
}

function renderResultPage(notice: string, category: 'success' | 'error'): string {
  return renderLayout(
    category === 'success' ? '验证成功' : '验证提示',
    `<div class="badge ${category}">${category === 'success' ? '✓ 通过' : '✕ 提示'}</div>
     <h1>${category === 'success' ? '验证已完成' : '无法完成验证'}</h1>
     <p class="notice">${escapeHtml(notice)}</p>`,
  );
}

function renderRecaptchaPage(siteKey: string, challengeId: string, error?: string): string {
  const errHtml = error ? `<p class="error">${escapeHtml(error)}</p>` : '';
  return renderLayout(
    '人机验证',
    `<h1>入群人机验证</h1>
     <p class="muted">请完成下方 Cloudflare Turnstile 验证后点击提交。</p>
     ${errHtml}
     <form method="POST" action="/recaptcha?challenge=${encodeURIComponent(challengeId)}" class="verify-form">
       <div class="cf-turnstile" data-sitekey="${escapeHtml(siteKey)}" data-theme="auto"></div>
       <button type="submit" class="btn">提交验证</button>
     </form>`,
    '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>',
  );
}

function getClientIp(req: Request): string {
  const cfIp = req.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp && parseIp(cfIp)) {
    return parseIp(cfIp)!.canonical;
  }
  return '127.0.0.1';
}

async function checkBlockedByIp(params: {
  env: Env;
  repo: Repository;
  client: TelegramClient;
  session: ChallengeSession;
  challengeId: string;
  remoteIp: string;
  userAgent: string;
  geo: { asn: number | null; asOrg: string | null; location: string | null };
}): Promise<boolean> {
  const policy = await params.repo.getEffectivePolicy(params.session.chatId);
  if (!policy.enable_ip_reputation) {
    return false;
  }
  try {
    const rules = await params.repo.listAllIpBlockRules();
    const matched = matchIpBlockRules(params.remoteIp, params.geo.asn, rules);
    if (!matched) return false;

    const firstHit = await params.repo.logRecaptcha({
      challengeId: params.challengeId,
      userId: params.session.userId,
      groupId: params.session.chatId,
      ipAddr: params.remoteIp,
      asn: params.geo.asn,
      asOrg: params.geo.asOrg,
      location: params.geo.location,
      userAgent: params.userAgent,
      action: 'Blocked',
    });

    if (firstHit) {
      await params.repo.recordIpBlockHit(matched.id, Date.now());
      const note = matched.note ? ` ${matched.note}` : '';
      await sendAuditLog(
        params.env,
        params.client,
        [
          `用户 ${params.session.userId} 在群组 ${params.session.chatTitle} (${params.session.chatId}) 的网页验证被 IP 封锁拒绝`,
          `IP: ${formatIpMeta(params.remoteIp, params.geo)}`,
          `规则: #${matched.id} ${describeRule(matched)}${note}`,
          `验证ID: ${params.challengeId}`,
        ].join('\n'),
      );
    }
    return true;
  } catch (err) {
    // Fail-open per constraint: never block legitimate humans if IP check throws unexpectedly
    console.error('IP block check failed (fail-open)', { challengeId: params.challengeId, error: String(err) });
    return false;
  }
}

export function createRecaptchaRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get('/', (c) => c.html(renderStatusPage()));

  app.get('/healthz', async (c) => {
    const repo = new Repository(c.env.DB);
    const dbOk = await repo.healthcheck();
    return c.json({ status: dbOk ? 'ok' : 'degraded', db: dbOk }, dbOk ? 200 : 503);
  });

  app.on(['GET', 'POST'], '/recaptcha', async (c) => {
    const challengeId = c.req.query('challenge')?.trim();
    if (!challengeId) {
      return c.html(renderResultPage('没有这条验证数据！', 'error'), 404);
    }

    const repo = new Repository(c.env.DB);
    const idx = await repo.getTurnstileIndex(challengeId);
    if (!idx) {
      return c.html(renderResultPage('没有这条验证数据！', 'error'), 404);
    }

    const coordinator = getChatCoordinator(c.env, idx.chatId);
    const session = await coordinator.getChallengeByTurnstileId(challengeId);
    if (!session) {
      await repo.deleteTurnstileIndex(challengeId).catch(() => {});
      return c.html(renderResultPage('没有这条验证数据！', 'error'), 404);
    }

    const cfg = parseRuntimeConfig(c.env);
    const remoteIp = getClientIp(c.req.raw);
    const userAgent = c.req.header('User-Agent') ?? '';
    const geo = extractCfGeoMeta(c.req.raw.cf as IncomingRequestCfProperties | undefined);

    if (c.req.method === 'GET') {
      await repo.logRecaptcha({
        challengeId,
        userId: session.userId,
        groupId: session.chatId,
        ipAddr: remoteIp,
        asn: geo.asn,
        asOrg: geo.asOrg,
        location: geo.location,
        userAgent,
        action: 'PageVisit',
      });
      return c.html(renderRecaptchaPage(cfg.turnstileSiteKey, challengeId));
    }

    const body = await c.req.parseBody();
    const rawToken = body['cf-turnstile-response'] ?? body['g-recaptcha-response'] ?? '';
    const responseToken = typeof rawToken === 'string' ? rawToken : '';

    const turnstileRes = await verifyTurnstileToken({
      verifyUrl: cfg.turnstileVerifyUrl,
      secretKey: c.env.TURNSTILE_SECRET_KEY,
      token: responseToken,
      remoteIp,
    });

    if (!turnstileRes.success) {
      console.error('Turnstile verification failed', {
        challengeId,
        errorCodes: turnstileRes.errorCodes,
        tokenLength: responseToken.length,
        remoteIp,
      });
      await repo.logRecaptcha({
        challengeId,
        userId: session.userId,
        groupId: session.chatId,
        ipAddr: remoteIp,
        asn: geo.asn,
        asOrg: geo.asOrg,
        location: geo.location,
        userAgent,
        action: 'Failed',
      });
      return c.html(renderRecaptchaPage(cfg.turnstileSiteKey, challengeId, VERIFY_FAILED_NOTICE));
    }

    const client = new TelegramClient(c.env.BOT_TOKEN, cfg.telegramApiBase);
    const blocked = await checkBlockedByIp({
      env: c.env,
      repo,
      client,
      session,
      challengeId,
      remoteIp,
      userAgent,
      geo,
    });

    if (blocked) {
      // Oracle protection: identical error message & status as Turnstile failure; session stays pending until timeout
      return c.html(renderRecaptchaPage(cfg.turnstileSiteKey, challengeId, VERIFY_FAILED_NOTICE));
    }

    const claimed = await coordinator.claimChallengeByTurnstileId(challengeId);
    await repo.deleteTurnstileIndex(challengeId).catch(() => {});
    if (!claimed) {
      return c.html(renderResultPage('验证已过期或已完成。', 'error'));
    }

    try {
      if (claimed.joinRequest) {
        await client.approveChatJoinRequest(claimed.chatId, claimed.userId);
      } else {
        await restoreMemberPermissions(client, claimed.chatId, claimed.userId);
      }
      await sendWelcomeOnVerified({
        env: c.env,
        client,
        chatId: claimed.chatId,
        chatTitle: claimed.chatTitle,
        userId: claimed.userId,
        firstName: claimed.firstName || String(claimed.userId),
      });
    } catch (err) {
      console.warn('Failed to approve/unrestrict after Turnstile pass', {
        challengeId,
        chatId: claimed.chatId,
        userId: claimed.userId,
        error: String(err),
      });
    }

    await repo.logRecaptcha({
      challengeId,
      userId: claimed.userId,
      groupId: claimed.chatId,
      ipAddr: remoteIp,
      asn: geo.asn,
      asOrg: geo.asOrg,
      location: geo.location,
      userAgent,
      action: 'Passed',
    });

    await sendAuditLog(
      c.env,
      client,
      formatTemplate(MESSAGES.passed_answer, {
        targetuserid: claimed.userId,
        groupid: claimed.chatId,
        grouptitle: claimed.chatTitle,
      }) + `\nIP: ${formatIpMeta(remoteIp, geo)}\n验证ID: ${challengeId}`,
    );

    const policy = await repo.getEffectivePolicy(claimed.chatId);
    if (claimed.messageId !== null) {
      if (policy.delete_passed_challenge && !claimed.joinRequest) {
        await client.deleteMessage(claimed.chatId, claimed.messageId).catch(() => {});
      } else {
        const targetChatId = claimed.joinRequest ? claimed.userId : claimed.chatId;
        await client.editMessageText(targetChatId, claimed.messageId, MESSAGES.challenge_passed).catch(() => {});
      }
    }

    return c.html(
      renderResultPage('您已通过验证，欢迎加入本群！如果仍然无法发言，请重启 Telegram 客户端。', 'success'),
    );
  });

  return app;
}
