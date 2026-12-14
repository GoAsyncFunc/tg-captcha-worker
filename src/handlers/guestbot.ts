import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import type { Env } from '../env';
import { sendAuditLog } from '../services/audit';
import {
  collectGuestBotDeleteIds,
  extractGuestBotCaller,
  formatEntityName,
} from '../services/guestbot-utils';
import { ChatUnavailableError, fetchMemberRights } from '../services/permissions';
import { TelegramApiError, type TelegramClient } from '../telegram/client';
import type { TgChat, TgMessage, TgUser } from '../telegram/types';
import { handleGroupModeration } from './moderation';

const HANDLED_SECONDS = 300;
const NOTICE_DELETE_SECONDS = 60;
const LOG_TEXT_LIMIT = 300;

async function isCallerExempt(
  client: TelegramClient,
  chatId: number,
  callerUser: TgUser | null,
  callerChat: TgChat | null,
): Promise<boolean> {
  if (callerChat) {
    // Anonymous admin posting as the group itself
    if (callerChat.id === chatId) return true;
    try {
      const group = await client.getChat(chatId);
      return group.linked_chat_id !== undefined && group.linked_chat_id === callerChat.id;
    } catch {
      return false;
    }
  }
  if (!callerUser) return true;
  try {
    const rights = await fetchMemberRights(client, chatId, callerUser.id);
    return rights.isAdmin;
  } catch (err) {
    if (err instanceof ChatUnavailableError) return false;
    return false;
  }
}

async function banEntity(
  client: TelegramClient,
  chatId: number,
  targetUser: TgUser | null,
  targetChat: TgChat | null,
): Promise<string | null> {
  try {
    if (targetChat) {
      await client.banChatSenderChat(chatId, targetChat.id);
    } else if (targetUser) {
      await client.banChatMember(chatId, targetUser.id);
    } else {
      return '未知目标';
    }
    return null;
  } catch (err) {
    if (err instanceof TelegramApiError) {
      if (err.isPermissionError) return 'Bot 无权封禁';
      return `封禁失败 (${err.description})`;
    }
    return '封禁失败';
  }
}

/**
 * Handles Bot API 10.0 Guest Bot replies in groups.
 * Returns true if the message was a guest bot reply (handled or ignored by policy).
 */
export async function handleGuestBotMessage(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  message: TgMessage,
): Promise<boolean> {
  if (message.chat.type !== 'group' && message.chat.type !== 'supergroup') {
    return false;
  }
  const caller = extractGuestBotCaller(message);
  if (!caller) return false;

  const chatId = message.chat.id;
  const coordinator = getChatCoordinator(env, chatId);
  const [policy, guard] = await Promise.all([repo.getEffectivePolicy(chatId), coordinator.getGuardPolicy()]);
  if (!policy.block_guest_bots || guard.guest_bot_mode === 'off') {
    return true;
  }
  if (guard.guest_bot_mode === 'filter_only') {
    await handleGroupModeration(env, client, repo, message, { guestFilterOnly: true });
    return true;
  }

  if (await isCallerExempt(client, chatId, caller.user, caller.chat)) {
    return true;
  }

  const bot = message.from ?? null;
  const deleteIds = collectGuestBotDeleteIds(message, caller.callerId);
  let deleted = false;
  try {
    deleted = await client.deleteMessages(chatId, deleteIds);
  } catch {
    deleted = false;
  }

  const firstTime = await coordinator.claimGuestBotCaller(caller.callerId, HANDLED_SECONDS);
  if (!firstTime) {
    // Caller already handled within 5 minutes (same message can summon up to 3 guest bots): only ban the bot
    if (bot) {
      await banEntity(client, chatId, bot, null);
    }
    return true;
  }

  const callerError = await banEntity(client, chatId, caller.user, caller.chat);
  const botError = bot ? await banEntity(client, chatId, bot, null) : '未知 bot';
  const chatTitle = message.chat.title || String(chatId);
  const rawText = message.text || message.caption || '';
  const content = rawText.length <= LOG_TEXT_LIMIT ? rawText : `${rawText.slice(0, LOG_TEXT_LIMIT)}…`;

  await sendAuditLog(
    env,
    client,
    [
      '#GUEST_BOT',
      `群组: ${chatTitle} (${chatId})`,
      `召唤者: ${formatEntityName(caller.user, caller.chat)}`,
      `处置: ${callerError || '已封禁'}`,
      `Bot: ${formatEntityName(bot, null)}`,
      `处置: ${deleted ? '已删除回复' : '删除回复失败'}，${botError || '已封禁'}`,
      `内容: ${content || '(无文字)'}`,
    ].join('\n'),
  );

  if (callerError === null) {
    try {
      const notice = await client.sendMessage(
        chatId,
        `已封禁 ${formatEntityName(caller.user, caller.chat)}：召唤群外 bot 发送消息。`,
      );
      await coordinator.scheduleDeleteMessage(
        chatId,
        notice.message_id,
        NOTICE_DELETE_SECONDS,
        `delete-guest-bot-notice:${notice.message_id}`,
      );
    } catch {
      // Non-critical notice
    }
  }

  return true;
}
