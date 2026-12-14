import { issueWebLoginToken, normalizeAdminPath, revokeWebSessionById } from '../auth/web-session';
import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { escapeHtml, MESSAGES } from '../domain/messages';
import { isBotAdmin, parseRuntimeConfig, type Env } from '../env';
import { formatRecaptchaLogLine } from '../services/audit';
import { fetchMemberRights } from '../services/permissions';
import type { TelegramClient } from '../telegram/client';
import type { TgCallbackQuery, TgMessage } from '../telegram/types';

export async function handleWebLoginCommand(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
): Promise<void> {
  if (!message.from || !isBotAdmin(env, message.from.id)) return;
  const adminPath = normalizeAdminPath(env.ADMIN_PATH);
  if (!adminPath) {
    await client.sendMessage(
      message.chat.id,
      'Web 后台未开启。请先配置自定义隐藏路径 Secret：\n`npx wrangler secret put ADMIN_PATH`\n（6–64 位字母/数字/短横线，避免使用 admin/login 等常见词）',
    );
    return;
  }

  const cfg = parseRuntimeConfig(env);
  const { token, sessionId } = await issueWebLoginToken(env.DB, message.from.id);
  const loginUrl = `${cfg.publicUrl}${adminPath}/auth?token=${token}`;

  await client.sendMessage(
    message.chat.id,
    '🔐 已生成一次性 Web 后台登录链接（5 分钟内有效，打开一次即失效，登录后会话有效期 12 小时）。\n\n使用完毕可随时点击下方「撤销本次登录」立即作废会话：',
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🌐 打开 Web 管理后台', url: loginUrl }],
          [{ text: '🗑 撤销本次登录', callback_data: `weblogin:revoke:${sessionId}` }],
        ],
      },
      link_preview_options: { is_disabled: true },
    },
  );
}

export async function handleWebLoginRevokeCallback(
  env: Env,
  client: TelegramClient,
  query: TgCallbackQuery,
  sessionId: string,
): Promise<void> {
  if (!isBotAdmin(env, query.from.id)) {
    await client.answerCallbackQuery(query.id, '权限不足', true).catch(() => {});
    return;
  }
  await revokeWebSessionById(env.DB, sessionId);
  if (query.message) {
    await client
      .editMessageText(query.message.chat.id, query.message.message_id, '🗑 该 Web 后台登录链接与会话已立即撤销作废。')
      .catch(() => {});
  }
  await client.answerCallbackQuery(query.id, '已撤销').catch(() => {});
}

export async function handleIdCommand(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
): Promise<void> {
  const lines: string[] = [];
  if (message.from) {
    const adminTag = isBotAdmin(env, message.from.id) ? '（Bot 管理员）' : '';
    lines.push(`您的用户 ID: <code>${message.from.id}</code>${adminTag}`);
  }
  if (message.chat.type !== 'private') {
    lines.push(`当前群组 ID: <code>${message.chat.id}</code>`);
    if (message.reply_to_message?.from) {
      const target = message.reply_to_message.from;
      lines.push(`被回复用户 ID: <code>${target.id}</code> (${escapeHtml(target.first_name)})`);
    }
  }
  if (lines.length === 0) return;

  const sent = await client.sendMessage(message.chat.id, lines.join('\n'), {
    parse_mode: 'HTML',
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
  });

  if (message.chat.type !== 'private') {
    const coordinator = getChatCoordinator(env, message.chat.id);
    await coordinator.scheduleDeleteMessage(message.chat.id, sent.message_id, 30, `delete-id-reply:${sent.message_id}`);
  }
}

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
