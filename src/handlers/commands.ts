import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { escapeHtml, MESSAGES } from '../domain/messages';
import { isBotAdmin, type Env } from '../env';
import { formatRecaptchaLogLine } from '../services/audit';
import { fetchMemberRights } from '../services/permissions';
import type { TelegramClient } from '../telegram/client';
import type { TgMessage } from '../telegram/types';

export async function handlePingCommand(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
): Promise<void> {
  if (!message.from || !isBotAdmin(env, message.from.id)) return;
  await client.sendMessage(message.chat.id, 'poi~', {
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
  });
}

export async function handleHelpCommand(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
): Promise<void> {
  const chatId = message.chat.id;
  if (message.chat.type !== 'private' && message.from && !message.sender_chat) {
    let allowed = false;
    try {
      allowed = (await fetchMemberRights(client, chatId, message.from.id)).canConfigure;
    } catch {
      allowed = false;
    }
    if (!allowed) {
      const coordinator = getChatCoordinator(env, chatId);
      const reply = await client.sendMessage(chatId, '该命令需要群组管理员权限：删除消息、封禁/限制用户', {
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
      });
      await coordinator.scheduleDeleteMessage(chatId, reply.message_id, 3, `delete-help-reply:${reply.message_id}`);
      await coordinator.scheduleDeleteMessage(chatId, message.message_id, 3, `delete-help-cmd:${message.message_id}`);
      return;
    }
  }

  await client.sendMessage(chatId, MESSAGES.self_introduction, {
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    link_preview_options: { is_disabled: true },
  });
}

export async function handleCallAdminCommand(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
): Promise<void> {
  const chatId = message.chat.id;
  let admins;
  try {
    admins = await client.getChatAdministrators(chatId);
  } catch {
    return;
  }

  const mentions: string[] = [];
  for (const member of admins) {
    if (member.user.is_bot) continue;
    if (
      member.status !== 'creator' &&
      !(member.can_restrict_members && member.can_delete_messages)
    ) {
      continue;
    }
    const label = escapeHtml(member.user.first_name || 'admin');
    mentions.push(`<a href="tg://user?id=${member.user.id}">${label}</a>`);
  }

  if (mentions.length === 0) {
    await client.sendMessage(chatId, '没有找到可用的管理员', {
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    });
    return;
  }

  const reply = await client.sendMessage(chatId, mentions.join(' '), {
    parse_mode: 'HTML',
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
  });
  const coordinator = getChatCoordinator(env, chatId);
  await coordinator.scheduleDeleteMessage(chatId, reply.message_id, 300, `delete-admin-call:${reply.message_id}`);
}

export async function handleForwardedUserLookup(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  message: TgMessage,
): Promise<void> {
  if (!message.from || !isBotAdmin(env, message.from.id)) return;
  const origin = message.forward_origin;
  if (!origin) return;

  if (origin.type === 'hidden_user') {
    await client.sendMessage(message.chat.id, '该用户关闭了消息转发权限，无法获取用户 ID');
    return;
  }
  if (origin.type !== 'user' || !origin.sender_user) {
    await client.sendMessage(message.chat.id, '该消息来自频道或群组的匿名身份，无法查询');
    return;
  }

  const logs = await repo.logsByUser(origin.sender_user.id, 30);
  if (logs.length === 0) {
    await client.sendMessage(message.chat.id, '没有找到相关记录');
    return;
  }

  const text = logs.map(formatRecaptchaLogLine).join('\n');
  await client.sendMessage(message.chat.id, text.slice(0, 4000));
}
