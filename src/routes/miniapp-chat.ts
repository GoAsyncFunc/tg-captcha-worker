import { Hono } from 'hono';
import {
  extractTmaInitData,
  InitDataError,
  validateInitData,
  type WebAppUser,
} from '../auth/miniapp';
import { verifyWebAdminCookie } from '../auth/web-session';
import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { GuardPolicyError, validateGuardPolicyPatch } from '../domain/guard-policy';
import {
  PolicyValidationError,
  toOverridesPayload,
  validateGroupOverrides,
} from '../domain/policy';
import { isBotAdmin, parseRuntimeConfig, type Env } from '../env';
import { ChatUnavailableError, fetchMemberRights } from '../services/permissions';
import { TelegramClient } from '../telegram/client';

class ForbiddenChatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenChatError';
  }
}

async function authenticateAndAuthorizeChat(
  env: Env,
  authHeader: string | undefined,
  cookieHeader: string | undefined,
  rawChatId: string,
): Promise<{ user: WebAppUser; chatId: number; title: string } | { error: string; status: 400 | 401 | 403 | 404 | 502 }> {
  if (!/^-\d+$/.test(rawChatId)) {
    return { error: '无效的群组 ID', status: 400 };
  }
  const chatId = Number(rawChatId);

  let user: WebAppUser | null = null;
  let viaOwnerCookie = false;
  if (!authHeader && cookieHeader) {
    user = await verifyWebAdminCookie(env, cookieHeader);
    viaOwnerCookie = user !== null;
  }

  if (!user) {
    try {
      const rawInitData = extractTmaInitData(authHeader);
      const cfg = parseRuntimeConfig(env);
      const validated = await validateInitData(rawInitData, env.BOT_TOKEN, {
        maxAgeSeconds: cfg.miniappInitDataTtl,
      });
      user = validated.user;
    } catch (err) {
      return { error: err instanceof InitDataError ? err.message : '认证失败', status: 401 };
    }
  }

  const cfg = parseRuntimeConfig(env);
  const client = new TelegramClient(env.BOT_TOKEN, cfg.telegramApiBase);
  if (viaOwnerCookie) {
    let title = String(chatId);
    try {
      const chat = await client.getChat(chatId);
      if (chat.title) title = chat.title;
    } catch {
      // keep fallback
    }
    return { user, chatId, title };
  }

  try {
    const rights = await fetchMemberRights(client, chatId, user.id);
    if (!rights.canConfigure) {
      throw new ForbiddenChatError('需要该群的管理员权限（删除消息 + 封禁/限制用户）');
    }
    let title = String(chatId);
    try {
      const chat = await client.getChat(chatId);
      if (chat.title) title = chat.title;
    } catch {
      // keep fallback
    }
    return { user, chatId, title };
  } catch (err) {
    if (err instanceof ChatUnavailableError) {
      return { error: 'Bot 不在该群组中或群组不可用', status: 404 };
    }
    if (err instanceof ForbiddenChatError) {
      return { error: err.message, status: 403 };
    }
    return { error: '权限校验失败，请稍后重试', status: 502 };
  }
}

export function createMiniappChatRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get('/miniapp/api/chats/:chatId', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);

    const repo = new Repository(c.env.DB);
    const policy = await repo.getEffectivePolicy(auth.chatId);
    return c.json({
      chat: { id: auth.chatId, title: auth.title },
      policy: toOverridesPayload(policy),
      is_bot_admin: isBotAdmin(c.env, auth.user.id),
    });
  });

  app.put('/miniapp/api/chats/:chatId', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '无效的 JSON 请求体' }, 400);
    }

    let overrides;
    try {
      overrides = validateGroupOverrides(body);
    } catch (err) {
      return c.json({ error: err instanceof PolicyValidationError ? err.message : '参数无效' }, 400);
    }

    const repo = new Repository(c.env.DB);
    await repo.saveGroupOverrides(auth.chatId, overrides);
    const updated = await repo.getEffectivePolicy(auth.chatId);

    return c.json({
      chat: { id: auth.chatId, title: auth.title },
      policy: toOverridesPayload(updated),
    });
  });

  // ---- Extended Ad-Guard Policy, Keywords, Domains, Raid, Trials, Logs, Jobs ----

  app.get('/miniapp/api/chats/:chatId/guard', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);

    const coordinator = getChatCoordinator(c.env, auth.chatId);
    const [guard, keywords, domains, raid, queue, trials] = await Promise.all([
      coordinator.getGuardPolicy(),
      coordinator.listKeywords(),
      coordinator.listDomains(),
      coordinator.getRaidState(),
      coordinator.queueDiagnostics(),
      coordinator.listRuleTrials(),
    ]);

    return c.json({
      chat: { id: auth.chatId, title: auth.title },
      guard,
      keywords,
      domains,
      raid,
      queue,
      trials,
    });
  });

  app.put('/miniapp/api/chats/:chatId/guard', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);

    let body: {
      guard?: unknown;
      keywords?: unknown;
      domains?: { allowlist?: unknown; denylist?: unknown };
    };
    try {
      body = (await c.req.json()) as {
        guard?: unknown;
        keywords?: unknown;
        domains?: { allowlist?: unknown; denylist?: unknown };
      };
    } catch {
      return c.json({ error: '无效的 JSON 请求体' }, 400);
    }

    const coordinator = getChatCoordinator(c.env, auth.chatId);
    if (body.guard !== undefined) {
      const current = await coordinator.getGuardPolicy();
      try {
        const next = validateGuardPolicyPatch(body.guard, current);
        await coordinator.saveGuardPolicy(next);
        // Immediately sync quiet hours if toggled off
        if (current.quiet_enabled && !next.quiet_enabled) {
          await coordinator.syncQuietHours(auth.chatId).catch(() => {});
        }
      } catch (err) {
        return c.json({ error: err instanceof GuardPolicyError ? err.message : '反广告配置无效' }, 400);
      }
    }

    if (Array.isArray(body.keywords)) {
      await coordinator.setKeywords(body.keywords.filter((x): x is string => typeof x === 'string'));
    }

    if (body.domains && typeof body.domains === 'object') {
      const currentDomains = await coordinator.listDomains();
      const allow = Array.isArray(body.domains.allowlist)
        ? body.domains.allowlist.filter((x): x is string => typeof x === 'string')
        : currentDomains.allowlist;
      const deny = Array.isArray(body.domains.denylist)
        ? body.domains.denylist.filter((x): x is string => typeof x === 'string')
        : currentDomains.denylist;
      await coordinator.setDomains(allow, deny);
    }

    const [guard, keywords, domains] = await Promise.all([
      coordinator.getGuardPolicy(),
      coordinator.listKeywords(),
      coordinator.listDomains(),
    ]);
    return c.json({ guard, keywords, domains });
  });

  app.get('/miniapp/api/chats/:chatId/logs', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);

    const before = Number(c.req.query('before') ?? '0');
    const coordinator = getChatCoordinator(c.env, auth.chatId);
    const [logs, jobs, queue] = await Promise.all([
      coordinator.listModerationLogs(50, Number.isInteger(before) && before > 0 ? before : undefined),
      coordinator.listJobs(30),
      coordinator.queueDiagnostics(),
    ]);
    return c.json({ logs, jobs, queue });
  });

  app.post('/miniapp/api/chats/:chatId/jobs/:jobId/retry', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);
    const coordinator = getChatCoordinator(c.env, auth.chatId);
    const ok = await coordinator.retryJob(c.req.param('jobId'));
    return ok ? c.json({ ok: true }) : c.json({ error: '任务不存在' }, 404);
  });

  app.post('/miniapp/api/chats/:chatId/jobs/:jobId/ignore', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);
    const coordinator = getChatCoordinator(c.env, auth.chatId);
    const ok = await coordinator.ignoreJob(c.req.param('jobId'));
    return ok ? c.json({ ok: true }) : c.json({ error: '任务不存在' }, 404);
  });

  app.post('/miniapp/api/chats/:chatId/raid', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);

    let body: { active?: unknown; duration_minutes?: unknown };
    try {
      body = (await c.req.json()) as { active?: unknown; duration_minutes?: unknown };
    } catch {
      return c.json({ error: '无效的 JSON 请求体' }, 400);
    }
    const active = Boolean(body.active);
    const mins = typeof body.duration_minutes === 'number' ? body.duration_minutes : 30;
    const coordinator = getChatCoordinator(c.env, auth.chatId);
    const raid = await coordinator.setRaidMode(active, mins, `管理员 ${auth.user.first_name} 手动操作`);
    return c.json({ raid });
  });

  app.get('/miniapp/api/chats/:chatId/trials', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);
    const coordinator = getChatCoordinator(c.env, auth.chatId);
    return c.json({ trials: await coordinator.listRuleTrials() });
  });

  app.post('/miniapp/api/chats/:chatId/trials', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);

    let body: { kind?: unknown; value?: unknown };
    try {
      body = (await c.req.json()) as { kind?: unknown; value?: unknown };
    } catch {
      return c.json({ error: '无效的 JSON 请求体' }, 400);
    }
    if (body.kind !== 'keyword' && body.kind !== 'domain') {
      return c.json({ error: 'kind 必须为 keyword 或 domain' }, 400);
    }
    const coordinator = getChatCoordinator(c.env, auth.chatId);
    try {
      const trial = await coordinator.addRuleTrial(body.kind, String(body.value ?? ''));
      if (!trial) return c.json({ error: '该试运行规则已存在' }, 409);
      return c.json({ trial }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '规则格式无效' }, 400);
    }
  });

  app.delete('/miniapp/api/chats/:chatId/trials/:trialId', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);
    const id = Number(c.req.param('trialId'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '无效 ID' }, 400);
    const coordinator = getChatCoordinator(c.env, auth.chatId);
    const ok = await coordinator.deleteRuleTrial(id);
    return ok ? c.json({ ok: true }) : c.json({ error: '试运行规则不存在' }, 404);
  });

  app.get('/miniapp/api/chats/:chatId/invites', async (c) => {
    const auth = await authenticateAndAuthorizeChat(c.env, c.req.header('Authorization'), c.req.header('Cookie'), c.req.param('chatId'));
    if ('error' in auth) return c.json({ error: auth.error }, auth.status);
    const coordinator = getChatCoordinator(c.env, auth.chatId);
    return c.json({ invites: await coordinator.listInviteStats() });
  });

  return app;
}
