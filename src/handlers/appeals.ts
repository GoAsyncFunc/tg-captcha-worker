import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { escapeHtml } from '../domain/messages';
import { isBotAdmin, parseRuntimeConfig, type Env } from '../env';
import type { TelegramClient } from '../telegram/client';
import type { TgCallbackQuery, TgMessage } from '../telegram/types';

const APPEALS_PER_HOUR_LIMIT = 20;

const BAN_REASON_LABELS: Array<[string, string]> = [
  ['cas', '全网广告号黑名单'],
  ['profile', '昵称或简介含广告'],
  ['verification-timeout', '入群验证超时'],
  ['content-lock', '违反群内容限制'],
  ['federation', '跨群联防同步封禁'],
  ['spam', '管理员确认广告'],
  ['ban', '管理员手动封禁'],
];

function labelBanAction(action: string): string {
  return BAN_REASON_LABELS.find(([k]) => action.includes(k))?.[1] ?? '触发反广告规则';
}

/**
 * Checks whether a user sending plain `/start` in private chat has an active ban in any registered group.
 * Returns true if a ban appeal prompt was shown.
 */
export async function maybeShowBanAppealEntry(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  message: TgMessage,
): Promise<boolean> {
  if (!message.from) return false;
  const userId = message.from.id;
  const groups = await repo.listRegisteredGroups();

  const bannedGroups: Array<{ chatId: number; title: string; action: string }> = [];
  for (const g of groups.slice(0, 30)) {
    const coordinator = getChatCoordinator(env, g.chatId);
    const ban = await coordinator.getMemberBan(userId);
    if (ban) {
      bannedGroups.push({ chatId: g.chatId, title: g.title || String(g.chatId), action: ban.action });
    }
  }
  if (bannedGroups.length === 0) return false;

  const lines = bannedGroups.map(
    (b) => `• ${b.title} (${b.chatId})：${labelBanAction(b.action)}`,
  );
  const buttons = bannedGroups.slice(0, 5).map((b) => [
    { text: `📩 申诉解封：${b.title.slice(0, 28)}`, callback_data: `appeal:submit:${b.chatId}` },
  ]);

  await client.sendMessage(
    message.chat.id,
    `检测到你在以下群组存在封禁记录：\n${lines.join('\n')}\n\n如果认为属于误封，可点击下方按钮提交申诉，由管理员人工复核。`,
    { reply_markup: { inline_keyboard: buttons } },
  );
  return true;
}

export async function handleAppealCallback(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  query: TgCallbackQuery,
  data: string,
): Promise<void> {
  const parts = data.split(':');
  const action = parts[1];
  const target = parts[2];

  if (action === 'submit' && target) {
    const chatId = Number(target);
    if (!Number.isSafeInteger(chatId) || chatId >= 0) {
      await client.answerCallbackQuery(query.id, '无效群组').catch(() => {});
      return;
    }

    const recentCount = await repo.countRecentAppeals(Date.now() - 3600_000);
    if (recentCount >= APPEALS_PER_HOUR_LIMIT) {
      await client.answerCallbackQuery(query.id, '当前申诉通道繁忙，请稍后再试', true).catch(() => {});
      return;
    }

    const coordinator = getChatCoordinator(env, chatId);
    const ban = await coordinator.getMemberBan(query.from.id);
    if (!ban) {
      await client.answerCallbackQuery(query.id, '未找到有效封禁记录或已解封', true).catch(() => {});
      return;
    }

    const appealId = `ap_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    await repo.createAppeal({
      id: appealId,
      userId: query.from.id,
      chatId,
      banAction: ban.action,
      reasonText: `用户通过私聊提交误封申诉 (${labelBanAction(ban.action)})`,
    });

    await client.answerCallbackQuery(query.id, '申诉已提交，请耐心等待管理员处理', true).catch(() => {});
    if (query.message) {
      await client
        .editMessageText(query.message.chat.id, query.message.message_id, '✅ 您的误封申诉已提交，管理员审核后会通知结果。')
        .catch(() => {});
    }

    const cfg = parseRuntimeConfig(env);
    const userLabel = `${escapeHtml(query.from.first_name)} (${query.from.id})`;
    const notice = [
      '📩 <b>收到新的误封申诉</b>',
      `用户：${userLabel}`,
      `群组：<code>${chatId}</code>`,
      `原封禁类型：${escapeHtml(labelBanAction(ban.action))}`,
      `申诉单号：<code>${appealId}</code>`,
    ].join('\n');

    for (const adminId of cfg.adminIds) {
      await client
        .sendMessage(adminId, notice, {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [
                { text: '✅ 同意并解封信任', callback_data: `appeal:approve:${appealId}` },
                { text: '❌ 驳回申诉', callback_data: `appeal:reject:${appealId}` },
              ],
            ],
          },
        })
        .catch(() => {});
    }
    return;
  }

  if ((action === 'approve' || action === 'reject') && target) {
    if (!isBotAdmin(env, query.from.id)) {
      await client.answerCallbackQuery(query.id, '仅 Bot 管理员可审核申诉', true).catch(() => {});
      return;
    }
    const appeal = await repo.getAppeal(target);
    if (!appeal || appeal.status !== 'pending') {
      await client.answerCallbackQuery(query.id, '该申诉已处理').catch(() => {});
      return;
    }

    if (action === 'approve') {
      const coordinator = getChatCoordinator(env, appeal.chatId);
      await client.unbanChatMember(appeal.chatId, appeal.userId, true).catch(() => {});
      await coordinator.clearMemberBan(appeal.userId);
      await coordinator.setWhitelist(appeal.userId, true, query.from.id);
      await repo.resolveAppeal(appeal.id, 'approved', query.from.id);
      await repo.recordAdminAudit({
        actorId: query.from.id,
        operation: 'appeal-approve',
        target: appeal.id,
        diff: { userId: appeal.userId, chatId: appeal.chatId },
      });
      await client
        .sendMessage(appeal.userId, `✅ 您在群组 ${appeal.chatId} 的误封申诉已通过，已为您解封并加入白名单，现在可以重新加入群组。`)
        .catch(() => {});
      if (query.message) {
        await client
          .editMessageText(query.message.chat.id, query.message.message_id, `✅ 申诉 ${appeal.id} 已批准并解封。`)
          .catch(() => {});
      }
      await client.answerCallbackQuery(query.id, '已解封并通知用户').catch(() => {});
    } else {
      await repo.resolveAppeal(appeal.id, 'rejected', query.from.id);
      await repo.recordAdminAudit({
        actorId: query.from.id,
        operation: 'appeal-reject',
        target: appeal.id,
        diff: { userId: appeal.userId, chatId: appeal.chatId },
      });
      await client
        .sendMessage(appeal.userId, `❌ 您在群组 ${appeal.chatId} 的申诉未通过管理员复核。`)
        .catch(() => {});
      if (query.message) {
        await client
          .editMessageText(query.message.chat.id, query.message.message_id, `❌ 申诉 ${appeal.id} 已驳回。`)
          .catch(() => {});
      }
      await client.answerCallbackQuery(query.id, '已驳回').catch(() => {});
    }
  }
}
