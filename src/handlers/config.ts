import { getChatCoordinator } from '../do/chat-coordinator';
import { isBotAdmin, parseRuntimeConfig, type Env } from '../env';
import { MESSAGES } from '../domain/messages';
import { fetchMemberRights } from '../services/permissions';
import type { TelegramClient } from '../telegram/client';
import type {
  TgInlineKeyboardMarkup,
  TgMessage,
  TgReplyKeyboardMarkup,
} from '../telegram/types';

export const CONFIG_START_PREFIX = 'config_';
export const CHAT_PICKER_REQUEST_ID = 1;
const REQUIRED_ADMIN_RIGHTS = '需要该群的管理员权限，且至少拥有「删除消息」和「封禁/限制用户」。';

export function parseConfigStartPayload(payload: string): number | null {
  if (!payload.startsWith(CONFIG_START_PREFIX)) return null;
  const raw = payload.slice(CONFIG_START_PREFIX.length);
  if (!/^-\d+$/.test(raw)) return null;
  const chatId = Number(raw);
  return Number.isSafeInteger(chatId) && chatId < 0 ? chatId : null;
}

export function miniappChatKeyboard(env: Env, chatId: number): TgInlineKeyboardMarkup {
  const cfg = parseRuntimeConfig(env);
  const url = `${cfg.miniappUrl}?chat_id=${encodeURIComponent(String(chatId))}`;
  return {
    inline_keyboard: [[{ text: '打开配置面板', web_app: { url } }]],
  };
}

export function adminPanelKeyboard(env: Env): TgInlineKeyboardMarkup {
  const cfg = parseRuntimeConfig(env);
  const url = `${cfg.miniappUrl}?view=admin`;
  return {
    inline_keyboard: [[{ text: '打开管理面板', web_app: { url } }]],
  };
}

export function chatPickerKeyboard(): TgReplyKeyboardMarkup {
  return {
    keyboard: [
      [
        {
          text: '选择要配置的群组',
          request_chat: {
            request_id: CHAT_PICKER_REQUEST_ID,
            chat_is_channel: false,
            bot_is_member: true,
            user_administrator_rights: {
              can_manage_chat: false,
              can_delete_messages: true,
              can_restrict_members: true,
            },
            request_title: true,
          },
        },
      ],
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

export async function sendMiniappEntry(
  env: Env,
  client: TelegramClient,
  chatId: number,
  targetGroupId: number,
  title?: string,
): Promise<void> {
  const label = title ? `「${title}」` : `${targetGroupId}`;
  await client.sendMessage(
    chatId,
    `点击下方按钮打开群组 ${label} 的配置面板。\n${REQUIRED_ADMIN_RIGHTS}`,
    { reply_markup: miniappChatKeyboard(env, targetGroupId) },
  );
}

export async function handleGroupConfigCommand(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
): Promise<void> {
  const chatId = message.chat.id;
  const coordinator = getChatCoordinator(env, chatId);
  await coordinator.scheduleDeleteMessage(chatId, message.message_id, 60, `delete-config-cmd:${message.message_id}`);

  if (!message.from || message.sender_chat) {
    const reply = await client.sendMessage(chatId, '请关闭匿名管理员后再使用 /config。', {
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    });
    await coordinator.scheduleDeleteMessage(chatId, reply.message_id, 15, `delete-config-reply:${reply.message_id}`);
    return;
  }

  let canConfigure = false;
  try {
    const rights = await fetchMemberRights(client, chatId, message.from.id);
    canConfigure = rights.canConfigure;
  } catch {
    canConfigure = false;
  }

  if (!canConfigure) {
    const reply = await client.sendMessage(chatId, `${MESSAGES.permission_denied}\n${REQUIRED_ADMIN_RIGHTS}`, {
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    });
    await coordinator.scheduleDeleteMessage(chatId, reply.message_id, 15, `delete-config-reply:${reply.message_id}`);
    return;
  }

  const cfg = parseRuntimeConfig(env);
  const link = `https://t.me/${cfg.botUsername}?start=${CONFIG_START_PREFIX}${chatId}`;
  const reply = await client.sendMessage(chatId, '请在私聊中打开配置面板：', {
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    reply_markup: {
      inline_keyboard: [[{ text: '前往配置', url: link }]],
    },
  });
  await coordinator.scheduleDeleteMessage(chatId, reply.message_id, 60, `delete-config-reply:${reply.message_id}`);
}

export async function handlePrivateConfigCommand(client: TelegramClient, message: TgMessage): Promise<void> {
  await client.sendMessage(
    message.chat.id,
    '请点击下方按钮选择要配置的群组。\n列表中只会出现您拥有「删除消息」和「封禁/限制用户」权限、且本 Bot 已加入的群组。',
    { reply_markup: chatPickerKeyboard() },
  );
}

export async function handleAdminPanelCommand(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
): Promise<void> {
  if (!message.from || !isBotAdmin(env, message.from.id)) return;
  await client.sendMessage(message.chat.id, '点击下方按钮打开 Bot 管理面板。', {
    reply_markup: adminPanelKeyboard(env),
  });
}

export async function handleChatShared(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
): Promise<void> {
  const shared = message.chat_shared;
  if (!shared || shared.request_id !== CHAT_PICKER_REQUEST_ID) return;
  await sendMiniappEntry(env, client, message.chat.id, shared.chat_id, shared.title);
}
