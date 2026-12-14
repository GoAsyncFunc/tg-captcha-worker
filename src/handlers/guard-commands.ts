import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { validateSampleInput } from '../domain/filters';
import { extractModerationContent } from '../domain/message-content';
import { escapeHtml, MESSAGES } from '../domain/messages';
import { isBotAdmin, parseRuntimeConfig, type Env } from '../env';
import { canRestrictMembers, fetchMemberRights } from '../services/permissions';
import { RESTRICTED_PERMISSIONS, type TelegramClient } from '../telegram/client';
import type { TgCallbackQuery, TgMessage } from '../telegram/types';
import { restoreMemberPermissions } from './challenge';
import { dispatchBanWithFederation, reverseFederationCase } from './federation';
import { handleRulesCommand } from './welcome';

async function isModerator(env: Env, client: TelegramClient, chatId: number, userId: number): Promise<boolean> {
  if (isBotAdmin(env, userId)) return true;
  return canRestrictMembers(client, chatId, userId);
}

async function resolveTargetUser(
  env: Env,
  chatId: number,
  message: TgMessage,
  arg: string | null,
): Promise<{ userId: number; name: string } | null> {
  if (message.reply_to_message?.from) {
    const u = message.reply_to_message.from;
    return { userId: u.id, name: u.first_name || String(u.id) };
  }
  if (!arg) return null;
  const firstToken = arg.trim().split(/\s+/)[0] ?? '';
  if (/^\d{1,16}$/.test(firstToken)) {
    return { userId: Number(firstToken), name: firstToken };
  }
  if (firstToken.startsWith('@')) {
    const coordinator = getChatCoordinator(env, chatId);
    const found = await coordinator.findMemberByUsername(firstToken);
    if (found) return { userId: found.userId, name: found.displayName || `@${found.username}` };
  }
  return null;
}

export async function handleGuardGroupCommand(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  message: TgMessage,
  command: string,
  arg: string | null,
): Promise<boolean> {
  const chatId = message.chat.id;
  const chatTitle = message.chat.title || String(chatId);
  const coordinator = getChatCoordinator(env, chatId);

  // Public member commands
  if (command === 'rules') {
    await handleRulesCommand(env, client, message);
    return true;
  }

  if (command === 'report') {
    await handleMemberReport(env, client, message);
    return true;
  }

  // Moderator-only commands
  const guardCmds = new Set([
    'status',
    'addword',
    'removeword',
    'listwords',
    'warnings',
    'clearwarn',
    'allow',
    'unallow',
    'mute',
    'unmute',
    'kick',
    'ban',
    'unban',
    'spam',
    'missed',
    '漏拦',
  ]);
  if (!guardCmds.has(command)) return false;

  const actor = message.from;
  if (!actor || !(await isModerator(env, client, chatId, actor.id))) {
    const reply = await client
      .sendMessage(chatId, MESSAGES.permission_denied, {
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
      })
      .catch(() => null);
    if (reply) {
      await coordinator.scheduleDeleteMessage(chatId, reply.message_id, 5);
    }
    return true;
  }

  if (command === 'status') {
    const [captchaPolicy, guard, keywords, domains, raid, diag, fedGroups] = await Promise.all([
      repo.getEffectivePolicy(chatId),
      coordinator.getGuardPolicy(),
      coordinator.listKeywords(),
      coordinator.listDomains(),
      coordinator.getRaidState(),
      coordinator.queueDiagnostics(),
      repo.listFederationGroups(),
    ]);
    let botRightsText = '未知';
    try {
      const me = await client.getMe();
      const rights = await fetchMemberRights(client, chatId, me.id);
      botRightsText = rights.canConfigure
        ? '✅ 正常（可删消息 + 可封禁）'
        : `⚠️ 权限不足（删消息:${rights.canDeleteMessages ? '✅' : '❌'} / 封禁:${rights.canRestrictMembers ? '✅' : '❌'}）`;
    } catch {
      botRightsText = '⚠️ 无法检测';
    }

    const lines = [
      `📊 群组状态：${chatTitle} (${chatId})`,
      `• Bot 权限：${botRightsText}`,
      `• 入群验证：${captchaPolicy.challenge_type}（超时 ${captchaPolicy.challenge_timeout}s / ${captchaPolicy.challenge_timeout_action}）`,
      `• 全局黑名单：${captchaPolicy.enable_global_blacklist ? '开' : '关'}｜IP/ASN 封锁：${captchaPolicy.enable_ip_reputation ? '开' : '关'}`,
      `• Guest Bot 策略：${guard.guest_bot_mode}`,
      `• 反广告引擎：${guard.ad_guard_enabled ? '开' : '关'}（关键词 ${keywords.length} / 域名白 ${domains.allowlist.length} 黑 ${domains.denylist.length}）`,
      `• CAS 筛查：${guard.cas_enabled ? '开' : '关'}｜昵称/Bio 筛查：${guard.profile_check_enabled ? '开' : '关'}`,
      `• AI 二次审核：${guard.ai_review_enabled ? '开' : '关'}｜OCR：${guard.ocr_enabled ? '开' : '关'}`,
      `• 跨群联防：${fedGroups.includes(chatId) ? '已加入' : '未加入'}｜应急防轰炸：${raid.active ? '🚨 进行中' : '关'}`,
      `• 队列：待处理 ${diag.pending} / 重试中 ${diag.retrying} / 失败 ${diag.failed}`,
    ];
    await client.sendMessage(chatId, lines.join('\n'), {
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    });
    return true;
  }

  if (command === 'addword') {
    if (!arg) {
      await client.sendMessage(chatId, '用法：/addword 广告词');
      return true;
    }
    try {
      const res = await coordinator.addKeyword(arg);
      await client.sendMessage(chatId, res.added ? `✅ 已添加关键词：${res.word}` : `关键词已存在：${res.word}`);
    } catch (err) {
      await client.sendMessage(chatId, err instanceof Error ? err.message : '添加失败');
    }
    return true;
  }

  if (command === 'removeword') {
    if (!arg) {
      await client.sendMessage(chatId, '用法：/removeword 广告词');
      return true;
    }
    try {
      const removed = await coordinator.removeKeyword(arg);
      await client.sendMessage(chatId, removed ? `✅ 已移除关键词：${arg}` : `未找到关键词：${arg}`);
    } catch (err) {
      await client.sendMessage(chatId, err instanceof Error ? err.message : '移除失败');
    }
    return true;
  }

  if (command === 'listwords') {
    const words = await coordinator.listKeywords();
    const text = words.length > 0 ? `本群关键词（${words.length}）：\n${words.join('、')}` : '本群词库为空。';
    await client.sendMessage(chatId, text.slice(0, 3900));
    return true;
  }

  if (command === 'spam' || command === 'missed' || command === '漏拦') {
    await client.deleteMessage(chatId, message.message_id).catch(() => {});
    const targetMsg = message.reply_to_message;
    if (!targetMsg || !targetMsg.from) {
      const hint = await client.sendMessage(chatId, '请回复要处置的广告消息再发送 /spam。').catch(() => null);
      if (hint) await coordinator.scheduleDeleteMessage(chatId, hint.message_id, 10);
      return true;
    }
    const extracted = extractModerationContent(targetMsg);
    // Add pending global sample for review
    if (extracted.text.trim()) {
      try {
        const s = validateSampleInput('text', extracted.text, `来自群 ${chatId} /${command}`);
        await repo.addAdSample(s.kind, s.value, s.label, actor.id, 'pending');
      } catch {
        // Text too short for global sample; still ban
      }
    }
    if (extracted.photoUniqueIds[0]) {
      await repo
        .addAdSample('photo', extracted.photoUniqueIds[0], `图片来自群 ${chatId} /${command}`, actor.id, 'pending')
        .catch(() => {});
    }

    const triggerFederation = command === 'missed' || command === '漏拦';
    await dispatchBanWithFederation({
      env,
      client,
      repo,
      sourceChatId: chatId,
      sourceChatTitle: chatTitle,
      userId: targetMsg.from.id,
      userName: targetMsg.from.first_name,
      messageId: targetMsg.message_id,
      action: 'spam-delete-and-permanent-ban',
      reason: `管理员 ${actor.first_name} 手动标记广告 (/${command})`,
      messageExcerpt: extracted.text,
      triggerFederation,
    });
    return true;
  }

  // Target-user moderation commands
  const target = await resolveTargetUser(env, chatId, message, arg);
  if (!target) {
    await client.sendMessage(chatId, `请回复目标用户消息，或提供用户 ID / @用户名（例如 /${command} 123456）。`);
    return true;
  }

  if (command === 'warnings') {
    const [count, allowed] = await Promise.all([
      coordinator.getWarnings(target.userId),
      coordinator.isWhitelisted(target.userId),
    ]);
    await client.sendMessage(
      chatId,
      `用户 ${target.name} (${target.userId})：当前警告 ${count} 次｜白名单：${allowed ? '是' : '否'}`,
    );
    return true;
  }

  if (command === 'clearwarn') {
    await coordinator.clearWarnings(target.userId);
    await client.sendMessage(chatId, `✅ 已清除 ${target.name} (${target.userId}) 的警告与刷屏记录。`);
    return true;
  }

  if (command === 'allow') {
    await coordinator.setWhitelist(target.userId, true, actor.id);
    await client.sendMessage(chatId, `✅ 已将 ${target.name} (${target.userId}) 加入本群白名单。`);
    return true;
  }

  if (command === 'unallow') {
    await coordinator.setWhitelist(target.userId, false, actor.id);
    await client.sendMessage(chatId, `✅ 已将 ${target.name} (${target.userId}) 移出本群白名单。`);
    return true;
  }

  if (command === 'mute') {
    const tokens = (arg || '').trim().split(/\s+/);
    const maybeMins = Number(message.reply_to_message ? tokens[0] : tokens[1]);
    const mins = Number.isInteger(maybeMins) && maybeMins > 0 && maybeMins <= 10080 ? maybeMins : 10;
    const untilDate = Math.floor(Date.now() / 1000) + mins * 60;
    await client.restrictChatMember(chatId, target.userId, RESTRICTED_PERMISSIONS, { until_date: untilDate }).catch(() => {});
    await client.sendMessage(chatId, `🔇 已禁言 ${target.name} (${target.userId}) ${mins} 分钟。`);
    return true;
  }

  if (command === 'unmute') {
    await restoreMemberPermissions(client, chatId, target.userId).catch(() => {});
    await client.sendMessage(chatId, `🔊 已解除 ${target.name} (${target.userId}) 的发言限制。`);
    return true;
  }

  if (command === 'kick') {
    await client
      .banChatMember(chatId, target.userId, { until_date: Math.floor(Date.now() / 1000) + 35 })
      .catch(() => {});
    await client.sendMessage(chatId, `👢 已将 ${target.name} (${target.userId}) 移出本群。`);
    return true;
  }

  if (command === 'ban') {
    if (message.reply_to_message) {
      await client.deleteMessage(chatId, message.reply_to_message.message_id).catch(() => {});
    }
    await client.banChatMember(chatId, target.userId).catch(() => {});
    await coordinator.recordMemberBan(target.userId, 'manual-ban');
    await client.sendMessage(chatId, `🚫 已永久封禁 ${target.name} (${target.userId})。`);
    return true;
  }

  if (command === 'unban') {
    await client.unbanChatMember(chatId, target.userId, true).catch(() => {});
    await coordinator.clearMemberBan(target.userId);
    await client.sendMessage(chatId, `✅ 已解封 ${target.name} (${target.userId})，允许其重新加入。`);
    return true;
  }

  return false;
}

async function handleMemberReport(env: Env, client: TelegramClient, message: TgMessage): Promise<void> {
  const chatId = message.chat.id;
  const coordinator = getChatCoordinator(env, chatId);
  await client.deleteMessage(chatId, message.message_id).catch(() => {});

  const target = message.reply_to_message;
  if (!target || !target.from || !message.from) {
    const hint = await client.sendMessage(chatId, '请回复要举报的可疑消息再发送 /report。').catch(() => null);
    if (hint) await coordinator.scheduleDeleteMessage(chatId, hint.message_id, 10);
    return;
  }

  const extracted = extractModerationContent(target);
  const cfg = parseRuntimeConfig(env);
  const notice = [
    '🚨 <b>收到群成员举报</b>',
    `群组：${escapeHtml(message.chat.title || String(chatId))} (<code>${chatId}</code>)`,
    `举报人：${escapeHtml(message.from.first_name)} (<code>${message.from.id}</code>)`,
    `被举报：${escapeHtml(target.from.first_name)} (<code>${target.from.id}</code>)`,
    `内容：${escapeHtml(extracted.text.slice(0, 300) || '(无文字/媒体消息)')}`,
  ].join('\n');

  const markup = {
    inline_keyboard: [
      [
        { text: '🚫 删除并封禁', callback_data: `report:ban:${chatId}:${target.from.id}:${target.message_id}` },
        { text: '忽略', callback_data: 'report:ignore' },
      ],
    ],
  };

  for (const adminId of cfg.adminIds) {
    await client
      .sendMessage(adminId, notice, { parse_mode: 'HTML', reply_markup: markup, link_preview_options: { is_disabled: true } })
      .catch(() => {});
  }
  await coordinator.addModerationLog({
    userId: target.from.id,
    action: 'member-report',
    outcome: 'pending',
    reasons: [`由 ${message.from.id} 举报`],
    summary: extracted.text.slice(0, 200),
  });
}

export async function handleUndoFederationCallback(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  query: TgCallbackQuery,
  caseId: string,
): Promise<void> {
  if (!isBotAdmin(env, query.from.id)) {
    await client.answerCallbackQuery(query.id, '仅 Bot 管理员可撤销联防封禁', true).catch(() => {});
    return;
  }
  const outcome = await reverseFederationCase({
    env,
    client,
    repo,
    caseId,
    actorId: query.from.id,
  });
  if (!outcome) {
    await client.answerCallbackQuery(query.id, '未找到对应封禁记录').catch(() => {});
    return;
  }

  const lines = outcome.results.map((g) => {
    const label =
      g.undoStatus === 'success'
        ? '✅ 已解封'
        : g.undoStatus === 'skipped'
          ? '➖ 保留原状（非本案封禁）'
          : `❌ 解封失败 (${g.undoError || '未知错误'})`;
    return `• 群 ${g.chatId}：${label}`;
  });

  if (query.message) {
    await client
      .editMessageText(
        query.message.chat.id,
        query.message.message_id,
        `↩️ 已由 ${query.from.first_name} 撤销误封并加入白名单（原文已存入正常案例库）：\n${lines.join('\n')}`,
      )
      .catch(() => {});
  }
  await client.answerCallbackQuery(query.id, '已完成误封撤销').catch(() => {});
}

export async function handleReportCallback(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  query: TgCallbackQuery,
  data: string,
): Promise<void> {
  if (!isBotAdmin(env, query.from.id)) {
    await client.answerCallbackQuery(query.id, '权限不足', true).catch(() => {});
    return;
  }
  if (data === 'report:ignore') {
    if (query.message) {
      await client
        .editMessageText(query.message.chat.id, query.message.message_id, `已由 ${query.from.first_name} 忽略此举报。`)
        .catch(() => {});
    }
    await client.answerCallbackQuery(query.id, '已忽略').catch(() => {});
    return;
  }

  // report:ban:<chatId>:<userId>:<messageId>
  const parts = data.split(':');
  const chatId = Number(parts[2]);
  const userId = Number(parts[3]);
  const msgId = Number(parts[4]);
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId)) return;

  await dispatchBanWithFederation({
    env,
    client,
    repo,
    sourceChatId: chatId,
    sourceChatTitle: String(chatId),
    userId,
    userName: String(userId),
    messageId: Number.isSafeInteger(msgId) ? msgId : undefined,
    action: 'report-confirmed-ban',
    reason: `管理员 ${query.from.first_name} 确认举报并封禁`,
    messageExcerpt: '',
    triggerFederation: true,
  });

  if (query.message) {
    await client
      .editMessageText(query.message.chat.id, query.message.message_id, `🚫 已由 ${query.from.first_name} 确认举报并封禁用户 ${userId}。`)
      .catch(() => {});
  }
  await client.answerCallbackQuery(query.id, '已执行删除与封禁').catch(() => {});
}
