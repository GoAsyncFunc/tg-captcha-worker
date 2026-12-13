import { TelegramApiError, type TelegramClient } from '../telegram/client';
import type { TgChatMember } from '../telegram/types';
import type { FailedAction, MemberRights } from '../types';

export const NO_RIGHTS: MemberRights = {
  isAdmin: false,
  canDeleteMessages: false,
  canRestrictMembers: false,
  canConfigure: false,
};

export class ChatUnavailableError extends Error {
  constructor(message = 'Chat is unavailable') {
    super(message);
    this.name = 'ChatUnavailableError';
  }
}

export function extractMemberRights(member: TgChatMember): MemberRights {
  if (member.status === 'creator') {
    return {
      isAdmin: true,
      canDeleteMessages: true,
      canRestrictMembers: true,
      canConfigure: true,
    };
  }
  if (member.status !== 'administrator') {
    return NO_RIGHTS;
  }
  const canDelete = Boolean(member.can_delete_messages);
  const canRestrict = Boolean(member.can_restrict_members);
  return {
    isAdmin: true,
    canDeleteMessages: canDelete,
    canRestrictMembers: canRestrict,
    canConfigure: canDelete && canRestrict,
  };
}

/**
 * Always checks member rights in real-time via Telegram Bot API (never cached).
 */
export async function fetchMemberRights(
  client: TelegramClient,
  chatId: number,
  userId: number,
): Promise<MemberRights> {
  try {
    const member = await client.getChatMember(chatId, userId);
    return extractMemberRights(member);
  } catch (err) {
    if (err instanceof TelegramApiError) {
      if (err.isChatUnavailable) {
        throw new ChatUnavailableError(err.description);
      }
      const desc = err.description.toLowerCase();
      if (desc.includes('user not found') || desc.includes('user_not_participant') || desc.includes('participant')) {
        return NO_RIGHTS;
      }
    }
    throw err;
  }
}

export async function canRestrictMembers(
  client: TelegramClient,
  chatId: number,
  userId: number,
): Promise<boolean> {
  try {
    const rights = await fetchMemberRights(client, chatId, userId);
    return rights.canRestrictMembers;
  } catch {
    return false;
  }
}

export async function applyFailedAction(
  client: TelegramClient,
  chatId: number,
  userId: number,
  action: FailedAction,
): Promise<void> {
  try {
    if (action === 'ban') {
      await client.banChatMember(chatId, userId);
    } else {
      // Kick = temporary ban >= 31s (Telegram treats <30s as permanent ban!)
      const untilDate = Math.floor(Date.now() / 1000) + 35;
      await client.banChatMember(chatId, userId, { until_date: untilDate });
    }
  } catch (err) {
    if (err instanceof TelegramApiError && (err.isPermissionError || err.isChatUnavailable)) {
      console.warn('applyFailedAction skipped due to permissions/chat state', {
        chatId,
        userId,
        action,
        error: err.description,
      });
      return;
    }
    console.error('applyFailedAction failed', { chatId, userId, action, error: String(err) });
  }
}
