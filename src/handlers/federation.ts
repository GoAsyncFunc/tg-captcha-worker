import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { escapeHtml } from '../domain/messages';
import { redactCaseText } from '../domain/operations';
import { similarityText } from '../domain/similarity';
import { parseRuntimeConfig, type Env } from '../env';
import { sendAuditLog } from '../services/audit';
import { TelegramClient } from '../telegram/client';
import type { FederationCaseRecord, FederationGroupState } from '../types';

export interface BanAndFederateParams {
  env: Env;
  client: TelegramClient;
  repo: Repository;
  sourceChatId: number;
  sourceChatTitle: string;
  userId: number;
  userName: string;
  messageId?: number;
  action: string;
  reason: string;
  messageExcerpt: string;
  sampleIds?: number[];
  triggerFederation?: boolean;
  /** True when the source ban was already executed directly rather than queued */
  sourceAlreadyBanned?: boolean;
}

export async function dispatchBanWithFederation(params: BanAndFederateParams): Promise<FederationCaseRecord | null> {
  const { env, client, repo, sourceChatId, userId, action, reason, messageExcerpt } = params;
  const fedGroups = await repo.listFederationGroups();
  const inFederation = Boolean(params.triggerFederation) && fedGroups.includes(sourceChatId);
  const targets = inFederation ? fedGroups.filter((id) => id !== sourceChatId) : [];

  const caseId = `fc_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const record = await repo.createFederationCase({
    id: caseId,
    userId,
    sourceChatId,
    targetChatIds: targets,
    sampleIds: params.sampleIds ?? [],
    reason,
    messageExcerpt,
  });

  const sourceDo = getChatCoordinator(env, sourceChatId);
  if (params.sourceAlreadyBanned) {
    await sourceDo.recordMemberBan(userId, action, caseId);
    await repo.updateFederationCaseGroup(caseId, sourceChatId, { status: 'success', owned: true });
  } else {
    const steps = [];
    if (params.messageId) {
      steps.push({
        method: 'deleteMessage',
        params: { chat_id: sourceChatId, message_id: params.messageId },
        optional: true,
      });
    }
    steps.push({
      method: 'banChatMember',
      params: { chat_id: sourceChatId, user_id: userId },
      federationCaseId: caseId,
    });
    await sourceDo.enqueueJob(`ban:${caseId}:${sourceChatId}`, {
      steps,
      log: { userId, action, reasons: [reason], summary: messageExcerpt },
    });
  }

  for (const targetChatId of targets) {
    const targetDo = getChatCoordinator(env, targetChatId);
    await targetDo.enqueueJob(`fed:${caseId}:${targetChatId}`, {
      steps: [
        {
          method: 'banChatMember',
          params: { chat_id: targetChatId, user_id: userId },
          federationCaseId: caseId,
        },
      ],
      log: { userId, action: 'federation-ban', reasons: [`联防来源群 ${sourceChatId}: ${reason}`], summary: messageExcerpt },
    });
  }

  // Real-time owner notice with one-click undo button
  const cfg = parseRuntimeConfig(env);
  const noticeText = [
    `🚫 <b>已拦截并封禁</b>`,
    `群组：${escapeHtml(params.sourceChatTitle)} (<code>${sourceChatId}</code>)`,
    `用户：${escapeHtml(params.userName)} (<code>${userId}</code>)`,
    `原因：${escapeHtml(reason)}`,
    targets.length > 0 ? `联防同步：已派发至 ${targets.length} 个联防群` : '',
    messageExcerpt ? `摘要：${escapeHtml(messageExcerpt.slice(0, 220))}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const markup = {
    inline_keyboard: [[{ text: '↩️ 误封，解封并信任', callback_data: `undo:${caseId}` }]],
  };

  for (const adminId of cfg.adminIds) {
    await client
      .sendMessage(adminId, noticeText, {
        parse_mode: 'HTML',
        reply_markup: markup,
        link_preview_options: { is_disabled: true },
      })
      .catch(() => {});
  }

  await sendAuditLog(
    env,
    client,
    `#AD_GUARD\n动作: ${action}\n群组: ${params.sourceChatTitle} (${sourceChatId})\n用户: ${params.userName} (${userId})\n原因: ${reason}\n联防群数: ${targets.length}\n内容: ${messageExcerpt.slice(0, 260) || '(无文字)'}`,
  );

  return record;
}

export async function reverseFederationCase(params: {
  env: Env;
  client: TelegramClient;
  repo: Repository;
  caseId: string;
  actorId: number;
}): Promise<{ record: FederationCaseRecord; results: FederationGroupState[] } | null> {
  const { env, client, repo, caseId, actorId } = params;
  const existing = await repo.getFederationCase(caseId);
  if (!existing) return null;

  await repo.markFederationCaseReversed(caseId);

  // Disable any global samples that triggered this false positive
  for (const sampleId of existing.sampleIds) {
    await repo.updateAdSampleStatus(sampleId, 'disabled').catch(() => {});
  }

  // Save redacted text as confirmed 'normal' review case to prevent future false positives
  const redacted = redactCaseText(existing.messageExcerpt);
  const compact = similarityText(redacted);
  if ([...compact].length >= 6) {
    await repo
      .addReviewCase({
        verdict: 'normal',
        textRedacted: redacted,
        compact,
        sourceChatId: existing.sourceChatId,
        createdBy: actorId,
      })
      .catch(() => {});
  }

  // Trust user in source group
  const sourceDo = getChatCoordinator(env, existing.sourceChatId);
  await sourceDo.setWhitelist(existing.userId, true, actorId);

  const results: FederationGroupState[] = [];
  for (const grp of existing.groups) {
    const grpDo = getChatCoordinator(env, grp.chatId);
    const currentBan = await grpDo.getMemberBan(existing.userId);
    // Respect ban ownership: only unban if this bot owned the ban for this case
    if (!grp.owned && currentBan?.caseId !== caseId) {
      const updated = { ...grp, undoStatus: 'skipped' as const };
      await repo.updateFederationCaseGroup(caseId, grp.chatId, { undoStatus: 'skipped' }, true);
      results.push(updated);
      continue;
    }

    try {
      await client.unbanChatMember(grp.chatId, existing.userId, true);
      await grpDo.clearMemberBan(existing.userId);
      const updated = { ...grp, undoStatus: 'success' as const };
      await repo.updateFederationCaseGroup(caseId, grp.chatId, { undoStatus: 'success' }, true);
      results.push(updated);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const updated = { ...grp, undoStatus: 'failed' as const, undoError: errMsg.slice(0, 160) };
      await repo.updateFederationCaseGroup(
        caseId,
        grp.chatId,
        { undoStatus: 'failed', undoError: errMsg.slice(0, 160) },
        true,
      );
      results.push(updated);
    }
  }

  await repo.recordAdminAudit({
    actorId,
    operation: 'federation-undo',
    target: caseId,
    diff: { userId: existing.userId, groups: results.map((g) => ({ chatId: g.chatId, undoStatus: g.undoStatus })) },
  });

  const finalRecord = (await repo.getFederationCase(caseId)) ?? existing;
  return { record: finalRecord, results };
}
