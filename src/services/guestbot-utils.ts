import type { TgChat, TgMessage, TgUser } from '../telegram/types';

export interface GuestBotCaller {
  user: TgUser | null;
  chat: TgChat | null;
  callerId: number;
}

/**
 * Extracts Bot API 10.0 Guest Mode caller metadata from a Telegram message.
 */
export function extractGuestBotCaller(message: TgMessage): GuestBotCaller | null {
  const user = message.guest_bot_caller_user ?? message.caller_user ?? null;
  const chat = message.guest_bot_caller_chat ?? message.caller_chat ?? null;
  const callerId = user?.id ?? chat?.id ?? null;
  if (callerId === null) return null;
  return { user, chat, callerId };
}

export function formatEntityName(user: TgUser | null, chat: TgChat | null): string {
  if (user) {
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || String(user.id);
    const username = user.username ? ` @${user.username}` : '';
    return `${name}${username} (${user.id})`;
  }
  if (chat) {
    const username = chat.username ? ` @${chat.username}` : '';
    return `${chat.title || chat.id}${username} (${chat.id})`;
  }
  return '未知';
}

export function collectGuestBotDeleteIds(message: TgMessage, callerId: number): number[] {
  const ids = [message.message_id];
  const summon = message.reply_to_message;
  if (summon) {
    const sender = summon.sender_chat ?? summon.from;
    if (sender && sender.id === callerId) {
      ids.push(summon.message_id);
    }
  }
  return ids;
}
