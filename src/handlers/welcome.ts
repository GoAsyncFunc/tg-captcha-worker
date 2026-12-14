import { getChatCoordinator } from '../do/chat-coordinator';
import { escapeHtml } from '../domain/messages';
import { parseRuntimeConfig, type Env } from '../env';
import type { TelegramClient } from '../telegram/client';
import type { TgCallbackQuery, TgInlineKeyboardButton, TgMessage } from '../telegram/types';

const MERGE_WINDOW_MS = 5 * 60_000;
const RULES_POPUP_LIMIT = 190;

function formatWelcomeHtml(template: string, mentionsHtml: string, groupTitle: string): string {
  return escapeHtml(template)
    .replace(/\*\*([^*\n][^\n]*?)\*\*/g, '<b>$1</b>')
    .replaceAll('{name}', mentionsHtml)
    .replaceAll('{group}', escapeHtml(groupTitle));
}

export async function sendWelcomeOnVerified(params: {
  env: Env;
  client: TelegramClient;
  chatId: number;
  chatTitle: string;
  userId: number;
  firstName: string;
}): Promise<void> {
  const { env, client, chatId, chatTitle, userId, firstName } = params;
  const coordinator = getChatCoordinator(env, chatId);
  await coordinator.markMemberVerified(userId);

  const policy = await coordinator.getGuardPolicy();
  if (!policy.welcome_enabled || !policy.welcome_message) return;

  const now = Date.now();
  const prev = (await coordinator.getKv('welcome:latest')) as {
    messageId: number;
    members: Array<{ id: number; name: string }>;
    at: number;
  } | null;

  let members: Array<{ id: number; name: string }>;
  let reuseMessageId: number | null = null;
  if (prev && now - prev.at < MERGE_WINDOW_MS) {
    members = [...prev.members.filter((m) => m.id !== userId), { id: userId, name: firstName }].slice(-10);
    reuseMessageId = prev.messageId;
  } else {
    members = [{ id: userId, name: firstName }];
  }

  const mentions = members
    .map((m) => `<a href="tg://user?id=${m.id}">${escapeHtml(m.name || '新成员')}</a>`)
    .join('、');
  const html = formatWelcomeHtml(policy.welcome_message, mentions, chatTitle);

  const rows: TgInlineKeyboardButton[][] = [];
  for (let i = 0; i < policy.welcome_buttons.length; i += 2) {
    rows.push(
      policy.welcome_buttons.slice(i, i + 2).map((b) => ({
        text: b.text,
        url: b.url,
      })),
    );
  }
  if (policy.rules_message) {
    rows.push([{ text: '📜 查看群规', callback_data: `rules:${chatId}` }]);
  }
  const replyMarkup = rows.length > 0 ? { inline_keyboard: rows } : undefined;

  let finalMessageId: number | null = null;
  if (reuseMessageId !== null) {
    try {
      await client.editMessageText(chatId, reuseMessageId, html, {
        parse_mode: 'HTML',
        reply_markup: replyMarkup,
        link_preview_options: { is_disabled: true },
      });
      finalMessageId = reuseMessageId;
    } catch {
      reuseMessageId = null;
    }
  }

  if (finalMessageId === null) {
    try {
      const sent = await client.sendMessage(chatId, html, {
        parse_mode: 'HTML',
        reply_markup: replyMarkup,
        link_preview_options: { is_disabled: true },
      });
      finalMessageId = sent.message_id;
    } catch {
      return;
    }
  }

  await coordinator.setKv('welcome:latest', { messageId: finalMessageId, members, at: now }, MERGE_WINDOW_MS);
  if (policy.welcome_delete_minutes > 0) {
    await coordinator.scheduleDeleteMessage(
      chatId,
      finalMessageId,
      policy.welcome_delete_minutes * 60,
      `delete-welcome:${chatId}`,
    );
  }
}

export async function handleRulesCommand(env: Env, client: TelegramClient, message: TgMessage): Promise<void> {
  const chatId = message.chat.id;
  const coordinator = getChatCoordinator(env, chatId);
  const policy = await coordinator.getGuardPolicy();
  if (!policy.rules_message) {
    await client.sendMessage(chatId, '本群暂未设置群规。', {
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    });
    return;
  }
  const sent = await client.sendMessage(chatId, `📜 本群群规：\n\n${policy.rules_message}`, {
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    link_preview_options: { is_disabled: true },
  });
  await coordinator.scheduleDeleteMessage(chatId, sent.message_id, 180, `delete-rules:${sent.message_id}`);
}

export async function handleRulesCallback(
  env: Env,
  client: TelegramClient,
  query: TgCallbackQuery,
  chatId: number,
): Promise<void> {
  const coordinator = getChatCoordinator(env, chatId);
  const policy = await coordinator.getGuardPolicy();
  if (!policy.rules_message) {
    await client.answerCallbackQuery(query.id, '本群暂未设置群规', true).catch(() => {});
    return;
  }
  if (policy.rules_message.length <= RULES_POPUP_LIMIT) {
    await client.answerCallbackQuery(query.id, policy.rules_message, true).catch(() => {});
    return;
  }
  const cfg = parseRuntimeConfig(env);
  await client
    .answerCallbackQuery(
      query.id,
      `群规较长，请私聊 @${cfg.botUsername} 或在群内发送 /rules 查看完整群规。`,
      true,
    )
    .catch(() => {});
}
