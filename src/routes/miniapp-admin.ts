import { Hono } from 'hono';
import {
  extractTmaInitData,
  InitDataError,
  validateInitData,
  type WebAppUser,
} from '../auth/miniapp';
import { Repository } from '../db/repository';
import {
  describeRule,
  IpRuleError,
  lookupAsnViaDoh,
  matchIpBlockRules,
  MAX_NOTE_LENGTH,
  parseIp,
  parseIpBlockRule,
  RULE_PAGE_SIZE,
} from '../domain/ipblock';
import { MESSAGES } from '../domain/messages';
import { PolicyValidationError, validateGlobalDefaultsPatch } from '../domain/policy';
import { isBotAdmin, parseRuntimeConfig, type Env } from '../env';
import { formatIpMeta } from '../services/audit';
import { TelegramApiError, TelegramClient } from '../telegram/client';
import type { IpBlockRecord, RecaptchaLogRecord } from '../types';

const MAX_SYNC_BAN_PER_REQUEST = 50;

class AdminAuthError extends Error {
  readonly status: 401 | 403;
  constructor(status: 401 | 403, message: string) {
    super(message);
    this.status = status;
  }
}

async function requireBotAdmin(env: Env, authHeader: string | undefined): Promise<WebAppUser> {
  let user: WebAppUser;
  try {
    const raw = extractTmaInitData(authHeader);
    const cfg = parseRuntimeConfig(env);
    const validated = await validateInitData(raw, env.BOT_TOKEN, {
      maxAgeSeconds: cfg.miniappInitDataTtl,
    });
    user = validated.user;
  } catch (err) {
    throw new AdminAuthError(401, err instanceof InitDataError ? err.message : '认证失败');
  }

  if (!isBotAdmin(env, user.id)) {
    throw new AdminAuthError(403, '需要 Bot 管理员权限');
  }
  return user;
}

function serializeLog(r: RecaptchaLogRecord): Record<string, unknown> {
  return {
    id: r.id,
    group_id: r.groupId,
    user_id: r.userId,
    challenge_id: r.challengeId,
    ip_addr: r.ipAddr,
    ip_display: formatIpMeta(r.ipAddr, r),
    asn: r.asn,
    as_org: r.asOrg,
    location: r.location,
    user_agent: r.userAgent,
    action: r.action,
    created_at: new Date(r.createdAt).toISOString(),
  };
}

function serializeRule(r: IpBlockRecord): Record<string, unknown> {
  return {
    id: r.id,
    kind: r.kind,
    value: r.value,
    label: describeRule(r),
    note: r.note,
    created_by: r.createdBy,
    created_at: new Date(r.createdAt).toISOString(),
    hits: r.hits,
    last_hit_at: r.lastHitAt ? new Date(r.lastHitAt).toISOString() : null,
  };
}

export function createMiniappAdminRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get('/miniapp/api/admin/me', async (c) => {
    try {
      const user = await requireBotAdmin(c.env, c.req.header('Authorization'));
      return c.json({ ok: true, user });
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
  });

  app.get('/miniapp/api/admin/logs', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const challengeId = c.req.query('challenge_id')?.trim();
    const userIdRaw = c.req.query('user_id')?.trim();
    const repo = new Repository(c.env.DB);

    if (challengeId) {
      const logs = await repo.logsByChallenge(challengeId, 50);
      return c.json({ logs: logs.map(serializeLog) });
    }
    if (userIdRaw) {
      if (!/^\d+$/.test(userIdRaw)) {
        return c.json({ error: '无效的用户 ID' }, 400);
      }
      const logs = await repo.logsByUser(Number(userIdRaw), 50);
      return c.json({ logs: logs.map(serializeLog) });
    }
    return c.json({ error: '请提供 challenge_id 或 user_id' }, 400);
  });

  app.get('/miniapp/api/admin/ip/:ip', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const parsed = parseIp(c.req.param('ip'));
    if (!parsed) {
      return c.json({ error: 'IP 格式无效' }, 400);
    }

    const repo = new Repository(c.env.DB);
    const rows = await repo.passedUsersByIp(parsed.canonical);
    const cfg = parseRuntimeConfig(c.env);
    const client = new TelegramClient(c.env.BOT_TOKEN, cfg.telegramApiBase);

    const groupsMap = new Map<number, { group_id: number; title: string; users: Array<{ user_id: number; last_passed_at: string }> }>();
    for (const row of rows) {
      let group = groupsMap.get(row.groupId);
      if (!group) {
        let title = '无法获取群名';
        try {
          const chat = await client.getChat(row.groupId);
          title = chat.title || String(row.groupId);
        } catch {
          // keep fallback
        }
        group = { group_id: row.groupId, title, users: [] };
        groupsMap.set(row.groupId, group);
      }
      group.users.push({
        user_id: row.userId,
        last_passed_at: new Date(row.lastPassedAt).toISOString(),
      });
    }

    return c.json({
      ip: parsed.canonical,
      groups: [...groupsMap.values()],
    });
  });

  app.post('/miniapp/api/admin/ip/:ip/ban', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const parsed = parseIp(c.req.param('ip'));
    if (!parsed) {
      return c.json({ error: 'IP 格式无效' }, 400);
    }

    let payload: { group_id?: unknown; offset?: unknown };
    try {
      payload = (await c.req.json()) as { group_id?: unknown; offset?: unknown };
    } catch {
      return c.json({ error: '无效的 JSON 请求体' }, 400);
    }

    const groupId = Number(payload.group_id);
    if (!Number.isSafeInteger(groupId) || groupId >= 0) {
      return c.json({ error: '无效的群组 ID' }, 400);
    }
    const offset = typeof payload.offset === 'number' && Number.isInteger(payload.offset) && payload.offset >= 0 ? payload.offset : 0;

    const repo = new Repository(c.env.DB);
    const allUserIds = await repo.passedUserIdsByIpAndGroup(parsed.canonical, groupId);
    if (allUserIds.length === 0) {
      return c.json({ error: '该 IP 在该群没有通过记录' }, 404);
    }

    const batch = allUserIds.slice(offset, offset + MAX_SYNC_BAN_PER_REQUEST);
    const remaining = Math.max(0, allUserIds.length - (offset + batch.length));
    const cfg = parseRuntimeConfig(c.env);
    const client = new TelegramClient(c.env.BOT_TOKEN, cfg.telegramApiBase);

    let success = 0;
    const failures: Array<{ user_id: number; reason: string }> = [];

    for (const userId of batch) {
      try {
        await client.banChatMember(groupId, userId);
        success++;
      } catch (err) {
        if (err instanceof TelegramApiError && err.isPermissionError) {
          return c.json({ error: 'Bot 缺少该群封禁成员权限' }, 403);
        }
        failures.push({ user_id: userId, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    return c.json({
      success,
      failures,
      processed: batch.length,
      remaining,
      next_offset: remaining > 0 ? offset + batch.length : null,
    });
  });

  app.get('/miniapp/api/admin/ipblock', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const rawPage = Number(c.req.query('page') ?? '1');
    let page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
    const search = c.req.query('search')?.trim() || undefined;
    const repo = new Repository(c.env.DB);

    let result = await repo.listIpBlockRulesPage((page - 1) * RULE_PAGE_SIZE, RULE_PAGE_SIZE, search);
    const pages = Math.max(1, Math.ceil(result.total / RULE_PAGE_SIZE));
    if (page > pages) {
      page = pages;
      result = await repo.listIpBlockRulesPage((page - 1) * RULE_PAGE_SIZE, RULE_PAGE_SIZE, search);
    }

    return c.json({
      rules: result.rules.map(serializeRule),
      total: result.total,
      page,
      pages,
      page_size: RULE_PAGE_SIZE,
    });
  });

  app.post('/miniapp/api/admin/ipblock', async (c) => {
    let adminUser: WebAppUser;
    try {
      adminUser = await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    let body: { rule?: unknown; note?: unknown };
    try {
      body = (await c.req.json()) as { rule?: unknown; note?: unknown };
    } catch {
      return c.json({ error: '无效的 JSON 请求体' }, 400);
    }

    const ruleText = typeof body.rule === 'string' ? body.rule : '';
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    if (note.length > MAX_NOTE_LENGTH) {
      return c.json({ error: `备注不能超过 ${MAX_NOTE_LENGTH} 字` }, 400);
    }

    let parsed;
    try {
      parsed = parseIpBlockRule(ruleText);
    } catch (err) {
      return c.json({ error: err instanceof IpRuleError ? err.message : '规则格式无效' }, 400);
    }

    const repo = new Repository(c.env.DB);
    const created = await repo.addIpBlockRule(parsed.kind, parsed.value, note, adminUser.id);
    if (!created) {
      const label = parsed.kind === 'asn' ? `AS${parsed.value}` : parsed.value;
      return c.json({ error: `规则 ${label} 已存在` }, 409);
    }
    return c.json({ rule: serializeRule(created) }, 201);
  });

  app.delete('/miniapp/api/admin/ipblock/:ruleId', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const rawId = c.req.param('ruleId');
    if (!/^\d+$/.test(rawId)) {
      return c.json({ error: '无效的规则 ID' }, 400);
    }
    const repo = new Repository(c.env.DB);
    const deleted = await repo.deleteIpBlockRule(Number(rawId));
    if (!deleted) {
      return c.json({ error: '规则不存在' }, 404);
    }
    return c.json({ deleted: serializeRule(deleted) });
  });

  app.get('/miniapp/api/admin/ipblock/check/:ip', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const parsed = parseIp(c.req.param('ip'));
    if (!parsed) {
      return c.json({ error: 'IP 格式无效' }, 400);
    }

    const cfg = parseRuntimeConfig(c.env);
    const asnInfo = cfg.enableDohAsnLookup ? await lookupAsnViaDoh(parsed.canonical) : null;
    const repo = new Repository(c.env.DB);
    const rules = await repo.listAllIpBlockRules();
    const matched = matchIpBlockRules(parsed.canonical, asnInfo?.number ?? null, rules);

    return c.json({
      ip: parsed.canonical,
      asn: asnInfo ? { number: asnInfo.number, organization: asnInfo.organization } : null,
      blocked: matched !== null,
      rule: matched ? serializeRule(matched) : null,
    });
  });

  app.post('/miniapp/api/admin/leave', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    let payload: { chat_id?: unknown };
    try {
      payload = (await c.req.json()) as { chat_id?: unknown };
    } catch {
      return c.json({ error: '无效的 JSON 请求体' }, 400);
    }

    const chatId = Number(payload.chat_id);
    if (!Number.isSafeInteger(chatId) || chatId >= 0) {
      return c.json({ error: '无效的群组 ID' }, 400);
    }

    const cfg = parseRuntimeConfig(c.env);
    const client = new TelegramClient(c.env.BOT_TOKEN, cfg.telegramApiBase);
    await client.sendMessage(chatId, MESSAGES.leave_message).catch(() => {});
    try {
      await client.leaveChat(chatId);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '退群失败' }, 502);
    }
    return c.json({ ok: true, chat_id: chatId });
  });

  app.get('/miniapp/api/admin/defaults', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const repo = new Repository(c.env.DB);
    const defaults = await repo.getGlobalDefaults();
    return c.json({ defaults });
  });

  app.put('/miniapp/api/admin/defaults', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '无效的 JSON 请求体' }, 400);
    }

    const repo = new Repository(c.env.DB);
    const current = await repo.getGlobalDefaults();
    let updated;
    try {
      updated = validateGlobalDefaultsPatch(body, current);
    } catch (err) {
      return c.json({ error: err instanceof PolicyValidationError ? err.message : '参数无效' }, 400);
    }

    await repo.saveGlobalDefaults(updated);
    return c.json({ defaults: updated });
  });

  return app;
}
