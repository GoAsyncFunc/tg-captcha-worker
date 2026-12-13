import { Hono } from 'hono';
import {
  extractTmaInitData,
  InitDataError,
  validateInitData,
  type WebAppUser,
} from '../auth/miniapp';
import { Repository } from '../db/repository';
import {
  PolicyValidationError,
  toOverridesPayload,
  validateGroupOverrides,
} from '../domain/policy';
import { isBotAdmin, parseRuntimeConfig, type Env } from '../env';
import { ChatUnavailableError, fetchMemberRights } from '../services/permissions';
import { TelegramClient } from '../telegram/client';

async function authenticateUser(env: Env, authHeader: string | undefined): Promise<WebAppUser> {
  const rawInitData = extractTmaInitData(authHeader);
  const cfg = parseRuntimeConfig(env);
  const validated = await validateInitData(rawInitData, env.BOT_TOKEN, {
    maxAgeSeconds: cfg.miniappInitDataTtl,
  });
  return validated.user;
}

async function authorizeChat(
  env: Env,
  user: WebAppUser,
  chatId: number,
): Promise<{ chatId: number; title: string }> {
  const cfg = parseRuntimeConfig(env);
  const client = new TelegramClient(env.BOT_TOKEN, cfg.telegramApiBase);
  const rights = await fetchMemberRights(client, chatId, user.id);
  if (!rights.canConfigure) {
    throw new ForbiddenChatError('需要该群的管理员权限（删除消息 + 封禁/限制用户）');
  }
  let title = String(chatId);
  try {
    const chat = await client.getChat(chatId);
    if (chat.title) title = chat.title;
  } catch {
    // Keep fallback title
  }
  return { chatId, title };
}

class ForbiddenChatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenChatError';
  }
}

export function createMiniappChatRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get('/miniapp/api/chats/:chatId', async (c) => {
    const rawChatId = c.req.param('chatId');
    if (!/^-\d+$/.test(rawChatId)) {
      return c.json({ error: '无效的群组 ID' }, 400);
    }
    const chatId = Number(rawChatId);

    let user: WebAppUser;
    try {
      user = await authenticateUser(c.env, c.req.header('Authorization'));
    } catch (err) {
      return c.json({ error: err instanceof InitDataError ? err.message : '认证失败' }, 401);
    }

    let authorized: { chatId: number; title: string };
    try {
      authorized = await authorizeChat(c.env, user, chatId);
    } catch (err) {
      if (err instanceof ChatUnavailableError) {
        return c.json({ error: 'Bot 不在该群组中或群组不可用' }, 404);
      }
      if (err instanceof ForbiddenChatError) {
        return c.json({ error: err.message }, 403);
      }
      return c.json({ error: '权限校验失败，请稍后重试' }, 502);
    }

    const repo = new Repository(c.env.DB);
    const policy = await repo.getEffectivePolicy(chatId);
    return c.json({
      chat: { id: authorized.chatId, title: authorized.title },
      policy: toOverridesPayload(policy),
      is_bot_admin: isBotAdmin(c.env, user.id),
    });
  });

  app.put('/miniapp/api/chats/:chatId', async (c) => {
    const rawChatId = c.req.param('chatId');
    if (!/^-\d+$/.test(rawChatId)) {
      return c.json({ error: '无效的群组 ID' }, 400);
    }
    const chatId = Number(rawChatId);

    let user: WebAppUser;
    try {
      user = await authenticateUser(c.env, c.req.header('Authorization'));
    } catch (err) {
      return c.json({ error: err instanceof InitDataError ? err.message : '认证失败' }, 401);
    }

    let authorized: { chatId: number; title: string };
    try {
      authorized = await authorizeChat(c.env, user, chatId);
    } catch (err) {
      if (err instanceof ChatUnavailableError) {
        return c.json({ error: 'Bot 不在该群组中或群组不可用' }, 404);
      }
      if (err instanceof ForbiddenChatError) {
        return c.json({ error: err.message }, 403);
      }
      return c.json({ error: '权限校验失败，请稍后重试' }, 502);
    }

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
    await repo.saveGroupOverrides(chatId, overrides);
    const updated = await repo.getEffectivePolicy(chatId);

    return c.json({
      chat: { id: authorized.chatId, title: authorized.title },
      policy: toOverridesPayload(updated),
    });
  });

  return app;
}
