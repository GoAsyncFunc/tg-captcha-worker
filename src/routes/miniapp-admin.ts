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
import { matchGlobalSamples, validateSampleInput } from '../domain/filters';
import { validateGuardPolicyPatch } from '../domain/guard-policy';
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
import { redactCaseText, sha256Hex } from '../domain/operations';
import { PolicyValidationError, validateGlobalDefaultsPatch } from '../domain/policy';
import { similarityText } from '../domain/similarity';
import { isBotAdmin, parseRuntimeConfig, type Env } from '../env';
import { reverseFederationCase } from '../handlers/federation';
import { formatIpMeta } from '../services/audit';
import { TelegramApiError, TelegramClient } from '../telegram/client';
import type { IpBlockRecord, RecaptchaLogRecord, SampleKind, SampleStatus } from '../types';

const MAX_SYNC_BAN_PER_REQUEST = 50;

class AdminAuthError extends Error {
  readonly status: 401 | 403;
  constructor(status: 401 | 403, message: string) {
    super(message);
    this.status = status;
  }
}

async function requireBotAdmin(
  env: Env,
  authHeader: string | undefined,
  cookieHeader?: string | undefined,
): Promise<WebAppUser> {
  if (!authHeader && cookieHeader) {
    const cookieUser = await verifyWebAdminCookie(env, cookieHeader);
    if (cookieUser) return cookieUser;
  }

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
      const user = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
      return c.json({ ok: true, user });
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
  });

  app.get('/miniapp/api/admin/overview', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const repo = new Repository(c.env.DB);
    const [groups, fedGroups, pendingAppeals, pendingSamples] = await Promise.all([
      repo.listRegisteredGroups(),
      repo.listFederationGroups(),
      repo.listAppeals('pending', 50),
      repo.listAdSamples('pending'),
    ]);

    const fedSet = new Set(fedGroups);
    const chatStatuses = await Promise.all(
      groups.slice(0, 50).map(async (g) => {
        const coordinator = getChatCoordinator(c.env, g.chatId);
        const [queue, raid] = await Promise.all([coordinator.queueDiagnostics(), coordinator.getRaidState()]);
        return {
          chat_id: g.chatId,
          title: g.title || String(g.chatId),
          federation: fedSet.has(g.chatId),
          raid_active: raid.active,
          queue,
        };
      }),
    );

    return c.json({
      chats: chatStatuses,
      pending_appeals: pendingAppeals.length,
      pending_samples: pendingSamples.length,
    });
  });

  // ---- Recaptcha Logs, IP Lookup & IP/ASN Blocklist ----

  app.get('/miniapp/api/admin/logs', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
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
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const parsed = parseIp(c.req.param('ip'));
    if (!parsed) return c.json({ error: 'IP 格式无效' }, 400);

    const repo = new Repository(c.env.DB);
    const rows = await repo.passedUsersByIp(parsed.canonical);
    const cfg = parseRuntimeConfig(c.env);
    const client = new TelegramClient(c.env.BOT_TOKEN, cfg.telegramApiBase);

    const groupsMap = new Map<
      number,
      { group_id: number; title: string; users: Array<{ user_id: number; last_passed_at: string }> }
    >();
    for (const row of rows) {
      let group = groupsMap.get(row.groupId);
      if (!group) {
        let title = '无法获取群名';
        try {
          const chat = await client.getChat(row.groupId);
          title = chat.title || String(row.groupId);
        } catch {
          // fallback
        }
        group = { group_id: row.groupId, title, users: [] };
        groupsMap.set(row.groupId, group);
      }
      group.users.push({ user_id: row.userId, last_passed_at: new Date(row.lastPassedAt).toISOString() });
    }

    return c.json({ ip: parsed.canonical, groups: [...groupsMap.values()] });
  });

  app.post('/miniapp/api/admin/ip/:ip/ban', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const parsed = parseIp(c.req.param('ip'));
    if (!parsed) return c.json({ error: 'IP 格式无效' }, 400);

    let payload: { group_id?: unknown; offset?: unknown };
    try {
      payload = (await c.req.json()) as { group_id?: unknown; offset?: unknown };
    } catch {
      return c.json({ error: '无效的 JSON 请求体' }, 400);
    }

    const groupId = Number(payload.group_id);
    if (!Number.isSafeInteger(groupId) || groupId >= 0) return c.json({ error: '无效的群组 ID' }, 400);
    const offset =
      typeof payload.offset === 'number' && Number.isInteger(payload.offset) && payload.offset >= 0
        ? payload.offset
        : 0;

    const repo = new Repository(c.env.DB);
    const allUserIds = await repo.passedUserIdsByIpAndGroup(parsed.canonical, groupId);
    if (allUserIds.length === 0) return c.json({ error: '该 IP 在该群没有通过记录' }, 404);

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

    await repo.recordAdminAudit({
      actorId: admin.id,
      operation: 'ip-ban',
      target: `${parsed.canonical}@${groupId}`,
      diff: { success, failures: failures.length },
    });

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
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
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
      adminUser = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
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
    if (note.length > MAX_NOTE_LENGTH) return c.json({ error: `备注不能超过 ${MAX_NOTE_LENGTH} 字` }, 400);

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
    await repo.recordAdminAudit({
      actorId: adminUser.id,
      operation: 'ipblock-add',
      target: describeRule(created),
      diff: { note },
    });
    return c.json({ rule: serializeRule(created) }, 201);
  });

  app.delete('/miniapp/api/admin/ipblock/:ruleId', async (c) => {
    let adminUser: WebAppUser;
    try {
      adminUser = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const rawId = c.req.param('ruleId');
    if (!/^\d+$/.test(rawId)) return c.json({ error: '无效的规则 ID' }, 400);
    const repo = new Repository(c.env.DB);
    const deleted = await repo.deleteIpBlockRule(Number(rawId));
    if (!deleted) return c.json({ error: '规则不存在' }, 404);
    await repo.recordAdminAudit({
      actorId: adminUser.id,
      operation: 'ipblock-delete',
      target: describeRule(deleted),
    });
    return c.json({ deleted: serializeRule(deleted) });
  });

  app.get('/miniapp/api/admin/ipblock/check/:ip', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const parsed = parseIp(c.req.param('ip'));
    if (!parsed) return c.json({ error: 'IP 格式无效' }, 400);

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

  // ---- Global Ad Samples (with mandatory preview ticket before activation) ----

  app.get('/miniapp/api/admin/samples', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const status = c.req.query('status') as SampleStatus | undefined;
    const repo = new Repository(c.env.DB);
    return c.json({ samples: await repo.listAdSamples(status) });
  });

  app.post('/miniapp/api/admin/samples', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    let body: { kind?: unknown; value?: unknown; label?: unknown };
    try {
      body = (await c.req.json()) as { kind?: unknown; value?: unknown; label?: unknown };
    } catch {
      return c.json({ error: '无效 JSON' }, 400);
    }
    let validated;
    try {
      validated = validateSampleInput(body.kind as SampleKind, String(body.value ?? ''), String(body.label ?? ''));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '样本格式无效' }, 400);
    }
    const repo = new Repository(c.env.DB);
    const created = await repo.addAdSample(validated.kind, validated.value, validated.label, admin.id, 'pending');
    if (!created) return c.json({ error: '该样本已存在' }, 409);
    return c.json({ sample: created }, 201);
  });

  app.post('/miniapp/api/admin/samples/:id/preview', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '无效 ID' }, 400);
    const repo = new Repository(c.env.DB);
    const sample = await repo.getAdSample(id);
    if (!sample) return c.json({ error: '样本不存在' }, 404);

    const cases = await repo.listReviewCases(500);
    const activeCopy = { ...sample, status: 'active' as const };
    const normalHits: string[] = [];
    const adHits: string[] = [];
    for (const item of cases) {
      const hit = matchGlobalSamples({ text: item.textRedacted, links: [], photoUniqueIds: [] }, [activeCopy]).length > 0;
      if (hit) {
        if (item.verdict === 'normal') normalHits.push(item.textRedacted);
        else adHits.push(item.textRedacted);
      }
    }

    const hash = await sha256Hex(`sample:${sample.id}:${sample.value}:${cases.length}`);
    const ticket = await repo.createPreviewTicket('sample-activate', hash);
    return c.json({
      sample,
      normal_hits: normalHits,
      ad_hits: adHits,
      total_cases: cases.length,
      ticket,
    });
  });

  app.put('/miniapp/api/admin/samples/:id/status', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '无效 ID' }, 400);
    let body: { status?: unknown; ticket?: unknown };
    try {
      body = (await c.req.json()) as { status?: unknown; ticket?: unknown };
    } catch {
      return c.json({ error: '无效 JSON' }, 400);
    }
    if (body.status !== 'active' && body.status !== 'disabled' && body.status !== 'pending') {
      return c.json({ error: 'status 无效' }, 400);
    }
    const repo = new Repository(c.env.DB);
    const sample = await repo.getAdSample(id);
    if (!sample) return c.json({ error: '样本不存在' }, 404);

    if (body.status === 'active') {
      const cases = await repo.listReviewCases(500);
      const expectedHash = await sha256Hex(`sample:${sample.id}:${sample.value}:${cases.length}`);
      const ok =
        typeof body.ticket === 'string' &&
        (await repo.consumePreviewTicket(body.ticket, 'sample-activate', expectedHash));
      if (!ok) {
        return c.json({ error: '启用样本前必须先执行预览并使用有效的 15 分钟预览票据' }, 400);
      }
    }

    const updated = await repo.updateAdSampleStatus(id, body.status);
    await repo.recordAdminAudit({
      actorId: admin.id,
      operation: 'sample-status',
      target: `#${id}`,
      diff: { from: sample.status, to: body.status },
    });
    return c.json({ sample: updated });
  });

  app.delete('/miniapp/api/admin/samples/:id', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '无效 ID' }, 400);
    const repo = new Repository(c.env.DB);
    const ok = await repo.deleteAdSample(id);
    return ok ? c.json({ ok: true }) : c.json({ error: '样本不存在' }, 404);
  });

  // ---- Confirmed Review Cases ----

  app.get('/miniapp/api/admin/cases', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const repo = new Repository(c.env.DB);
    return c.json({ cases: await repo.listReviewCases(500) });
  });

  app.post('/miniapp/api/admin/cases', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    let body: { verdict?: unknown; text?: unknown; source_chat_id?: unknown };
    try {
      body = (await c.req.json()) as { verdict?: unknown; text?: unknown; source_chat_id?: unknown };
    } catch {
      return c.json({ error: '无效 JSON' }, 400);
    }
    if (body.verdict !== 'advertisement' && body.verdict !== 'normal') {
      return c.json({ error: 'verdict 必须为 advertisement 或 normal' }, 400);
    }
    const redacted = redactCaseText(String(body.text ?? ''));
    const compact = similarityText(redacted);
    if ([...compact].length < 4) return c.json({ error: '案例内容过短' }, 400);
    const repo = new Repository(c.env.DB);
    const created = await repo.addReviewCase({
      verdict: body.verdict,
      textRedacted: redacted,
      compact,
      sourceChatId: typeof body.source_chat_id === 'number' ? body.source_chat_id : null,
      createdBy: admin.id,
    });
    return c.json({ case: created }, 201);
  });

  app.delete('/miniapp/api/admin/cases/:id', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const id = Number(c.req.param('id'));
    const repo = new Repository(c.env.DB);
    const ok = await repo.deleteReviewCase(id);
    return ok ? c.json({ ok: true }) : c.json({ error: '案例不存在' }, 404);
  });

  // ---- Cross-Group Federation ----

  app.get('/miniapp/api/admin/federation', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const repo = new Repository(c.env.DB);
    const [groups, cases] = await Promise.all([repo.listFederationGroups(), repo.listFederationCases({ limit: 50 })]);
    return c.json({ groups, cases });
  });

  app.put('/miniapp/api/admin/federation', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    let body: { chat_id?: unknown; enabled?: unknown };
    try {
      body = (await c.req.json()) as { chat_id?: unknown; enabled?: unknown };
    } catch {
      return c.json({ error: '无效 JSON' }, 400);
    }
    const chatId = Number(body.chat_id);
    if (!Number.isSafeInteger(chatId) || chatId >= 0) return c.json({ error: '无效群组 ID' }, 400);
    const repo = new Repository(c.env.DB);
    const groups = await repo.setFederationGroup(chatId, Boolean(body.enabled));
    await repo.recordAdminAudit({
      actorId: admin.id,
      operation: body.enabled ? 'federation-join' : 'federation-leave',
      target: String(chatId),
    });
    return c.json({ groups });
  });

  app.post('/miniapp/api/admin/federation/cases/:caseId/undo', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const repo = new Repository(c.env.DB);
    const cfg = parseRuntimeConfig(c.env);
    const client = new TelegramClient(c.env.BOT_TOKEN, cfg.telegramApiBase);
    const outcome = await reverseFederationCase({
      env: c.env,
      client,
      repo,
      caseId: c.req.param('caseId'),
      actorId: admin.id,
    });
    if (!outcome) return c.json({ error: '联防记录不存在' }, 404);
    return c.json({ case: outcome.record, results: outcome.results });
  });

  // ---- Appeals & Audit Log ----

  app.get('/miniapp/api/admin/appeals', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const repo = new Repository(c.env.DB);
    return c.json({ appeals: await repo.listAppeals(undefined, 50) });
  });

  app.post('/miniapp/api/admin/appeals/:id/resolve', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    let body: { status?: unknown };
    try {
      body = (await c.req.json()) as { status?: unknown };
    } catch {
      return c.json({ error: '无效 JSON' }, 400);
    }
    if (body.status !== 'approved' && body.status !== 'rejected') {
      return c.json({ error: 'status 必须为 approved 或 rejected' }, 400);
    }
    const repo = new Repository(c.env.DB);
    const appeal = await repo.getAppeal(c.req.param('id'));
    if (!appeal) return c.json({ error: '申诉不存在' }, 404);

    const cfg = parseRuntimeConfig(c.env);
    const client = new TelegramClient(c.env.BOT_TOKEN, cfg.telegramApiBase);
    if (body.status === 'approved') {
      const coordinator = getChatCoordinator(c.env, appeal.chatId);
      await client.unbanChatMember(appeal.chatId, appeal.userId, true).catch(() => {});
      await coordinator.clearMemberBan(appeal.userId);
      await coordinator.setWhitelist(appeal.userId, true, admin.id);
      await client
        .sendMessage(appeal.userId, `✅ 您在群组 ${appeal.chatId} 的误封申诉已通过并解封。`)
        .catch(() => {});
    } else {
      await client.sendMessage(appeal.userId, `❌ 您在群组 ${appeal.chatId} 的申诉未通过复核。`).catch(() => {});
    }
    const updated = await repo.resolveAppeal(appeal.id, body.status, admin.id);
    await repo.recordAdminAudit({ actorId: admin.id, operation: `appeal-${body.status}`, target: appeal.id });
    return c.json({ appeal: updated });
  });

  app.get('/miniapp/api/admin/audit', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const repo = new Repository(c.env.DB);
    return c.json({ audit: await repo.listAdminAudit(50) });
  });

  // ---- Backup Export & Preview/Restore ----

  app.get('/miniapp/api/admin/backup/export', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const repo = new Repository(c.env.DB);
    const [groups, defaults, ipRules, samples, federation] = await Promise.all([
      repo.listRegisteredGroups(),
      repo.getGlobalDefaults(),
      repo.listAllIpBlockRules(),
      repo.listAdSamples(),
      repo.listFederationGroups(),
    ]);

    const chats: Record<string, unknown> = {};
    for (const g of groups.slice(0, 100)) {
      const coordinator = getChatCoordinator(c.env, g.chatId);
      const [captcha, guard, keywords, domains] = await Promise.all([
        repo.getGroupOverrides(g.chatId),
        coordinator.getGuardPolicy(),
        coordinator.listKeywords(),
        coordinator.listDomains(),
      ]);
      chats[String(g.chatId)] = { title: g.title, captcha, guard, keywords, domains };
    }

    return c.json({
      version: 2,
      exported_at: new Date().toISOString(),
      defaults,
      federation,
      ip_rules: ipRules.map((r) => ({ kind: r.kind, value: r.value, note: r.note })),
      samples: samples.map((s) => ({ kind: s.kind, value: s.value, label: s.label, status: s.status })),
      chats,
    });
  });

  app.post('/miniapp/api/admin/backup/preview', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    const rawText = await c.req.text();
    if (rawText.length > 512 * 1024) return c.json({ error: '备份文件不能超过 500 KB' }, 400);
    let data: { chats?: Record<string, unknown>; samples?: unknown[]; federation?: unknown[] };
    try {
      data = JSON.parse(rawText) as { chats?: Record<string, unknown>; samples?: unknown[]; federation?: unknown[] };
    } catch {
      return c.json({ error: '备份 JSON 格式无效' }, 400);
    }

    const hash = await sha256Hex(rawText);
    const repo = new Repository(c.env.DB);
    const ticket = await repo.createPreviewTicket('backup-restore', hash);
    return c.json({
      ticket,
      chat_count: Object.keys(data.chats ?? {}).length,
      sample_count: Array.isArray(data.samples) ? data.samples.length : 0,
      federation_count: Array.isArray(data.federation) ? data.federation.length : 0,
    });
  });

  app.post('/miniapp/api/admin/backup/restore', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }
    let body: { ticket?: unknown; backup_text?: unknown };
    try {
      body = (await c.req.json()) as { ticket?: unknown; backup_text?: unknown };
    } catch {
      return c.json({ error: '无效 JSON' }, 400);
    }
    const backupText = typeof body.backup_text === 'string' ? body.backup_text : '';
    const repo = new Repository(c.env.DB);
    const hash = await sha256Hex(backupText);
    if (typeof body.ticket !== 'string' || !(await repo.consumePreviewTicket(body.ticket, 'backup-restore', hash))) {
      return c.json({ error: '恢复前必须先执行差异预览并使用有效票据' }, 400);
    }

    const parsed = JSON.parse(backupText) as {
      federation?: number[];
      chats?: Record<
        string,
        {
          guard?: unknown;
          keywords?: string[];
          domains?: { allowlist?: string[]; denylist?: string[] };
        }
      >;
    };

    // Save snapshot of current federation state before restoring
    await repo.saveBackupSnapshot(admin.id, { federation: await repo.listFederationGroups() });

    let restoredChats = 0;
    for (const [chatIdStr, chatData] of Object.entries(parsed.chats ?? {})) {
      if (!/^-\d+$/.test(chatIdStr)) continue;
      const chatId = Number(chatIdStr);
      const coordinator = getChatCoordinator(c.env, chatId);
      if (chatData.guard) {
        const cur = await coordinator.getGuardPolicy();
        await coordinator.saveGuardPolicy(validateGuardPolicyPatch(chatData.guard, cur));
      }
      if (Array.isArray(chatData.keywords)) await coordinator.setKeywords(chatData.keywords);
      if (chatData.domains) {
        await coordinator.setDomains(chatData.domains.allowlist ?? [], chatData.domains.denylist ?? []);
      }
      restoredChats++;
    }

    if (Array.isArray(parsed.federation)) {
      for (const cid of parsed.federation) {
        if (Number.isSafeInteger(cid) && cid < 0) {
          await repo.setFederationGroup(cid, true);
        }
      }
    }

    await repo.recordAdminAudit({
      actorId: admin.id,
      operation: 'backup-restore',
      target: `${restoredChats} chats`,
    });
    return c.json({ ok: true, restored_chats: restoredChats });
  });

  // ---- Leave Group & Global Defaults ----

  app.post('/miniapp/api/admin/leave', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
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
    if (!Number.isSafeInteger(chatId) || chatId >= 0) return c.json({ error: '无效的群组 ID' }, 400);

    const cfg = parseRuntimeConfig(c.env);
    const client = new TelegramClient(c.env.BOT_TOKEN, cfg.telegramApiBase);
    await client.sendMessage(chatId, MESSAGES.leave_message).catch(() => {});
    try {
      await client.leaveChat(chatId);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '退群失败' }, 502);
    }
    const repo = new Repository(c.env.DB);
    await repo.recordAdminAudit({ actorId: admin.id, operation: 'leave-group', target: String(chatId) });
    return c.json({ ok: true, chat_id: chatId });
  });

  app.get('/miniapp/api/admin/defaults', async (c) => {
    try {
      await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
    } catch (err) {
      if (err instanceof AdminAuthError) return c.json({ error: err.message }, err.status);
      return c.json({ error: '认证失败' }, 401);
    }

    const repo = new Repository(c.env.DB);
    return c.json({ defaults: await repo.getGlobalDefaults() });
  });

  app.put('/miniapp/api/admin/defaults', async (c) => {
    let admin: WebAppUser;
    try {
      admin = await requireBotAdmin(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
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
    await repo.recordAdminAudit({ actorId: admin.id, operation: 'defaults-update', target: 'global' });
    return c.json({ defaults: updated });
  });

  return app;
}
