import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import {
  createMathChallenge,
  mathGroupKeyboard,
  mathJoinRequestKeyboard,
  newTurnstileId,
  turnstileAuthKeyboard,
  turnstileAuthUrl,
  turnstileGroupKeyboard,
} from '../domain/math';
import {
  formatDurationSeconds,
  formatTemplate,
  formatUtcTimestamp,
  MESSAGES,
} from '../domain/messages';
import { parseRuntimeConfig, type Env } from '../env';
import { sendAuditLog } from '../services/audit';
import { applyFailedAction, canRestrictMembers } from '../services/permissions';
import {
  FULL_MEMBER_PERMISSIONS,
  RESTRICTED_PERMISSIONS,
  TelegramApiError,
  type TelegramClient,
} from '../telegram/client';
import type {
  TgCallbackQuery,
  TgChatJoinRequest,
  TgChatMemberUpdated,
  TgMessage,
} from '../telegram/types';
import type { ChallengeSession } from '../types';
import { parseConfigStartPayload, sendMiniappEntry } from './config';

function botIdFromToken(token: string): number | null {
  const prefix = token.split(':')[0];
  if (!prefix || !/^\d+$/.test(prefix)) return null;
  const id = Number(prefix);
  return Number.isSafeInteger(id) ? id : null;
}

export async function restoreMemberPermissions(
  client: TelegramClient,
  chatId: number,
  userId: number,
): Promise<void> {
  let perms = FULL_MEMBER_PERMISSIONS;
  try {
    const chat = await client.getChat(chatId);
    if (chat.permissions) {
      perms = { ...FULL_MEMBER_PERMISSIONS, ...chat.permissions };
    }
  } catch {
    // Fall back to FULL_MEMBER_PERMISSIONS
  }
  await client.restrictChatMember(chatId, userId, perms, {
    use_independent_chat_permissions: false,
  });
}

export async function handleStartCommand(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
  arg: string | null,
): Promise<void> {
  if (!message.from || !arg) {
    await client.sendMessage(message.chat.id, MESSAGES.start_message);
    return;
  }

  const configChatId = parseConfigStartPayload(arg);
  if (configChatId !== null) {
    await sendMiniappEntry(env, client, message.chat.id, configChatId);
    return;
  }

  if (!/^-\d+$/.test(arg)) {
    await client.sendMessage(message.chat.id, MESSAGES.start_message);
    return;
  }
  const chatId = Number(arg);
  if (!Number.isSafeInteger(chatId) || chatId >= 0) {
    await client.sendMessage(message.chat.id, MESSAGES.start_message);
    return;
  }

  const coordinator = getChatCoordinator(env, chatId);
  const session = await coordinator.findChallengeByUser(message.from.id);
  if (!session || session.kind !== 'turnstile' || !session.turnstileId) {
    await client.sendMessage(message.chat.id, '这不是你的验证数据，请确认是否点击了正确的按钮');
    return;
  }

  const cfg = parseRuntimeConfig(env);
  const url = turnstileAuthUrl(cfg.publicUrl, session.turnstileId);
  await client.sendMessage(
    message.chat.id,
    '点击下方按钮完成验证，您需要使用浏览器来完成。如果您在访问页面时出现问题，请尝试关闭匿名代理。',
    { reply_markup: turnstileAuthKeyboard(url) },
  );
}

export async function handleChatJoinRequest(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  request: TgChatJoinRequest,
): Promise<void> {
  const chatId = request.chat.id;
  const user = request.from;
  const userId = user.id;
  const coordinator = getChatCoordinator(env, chatId);

  if (await coordinator.containsUser(userId)) {
    return;
  }

  const policy = await repo.getEffectivePolicy(chatId);
  const cfg = parseRuntimeConfig(env);
  const now = Date.now();
  const expiresAt = now + policy.challenge_timeout * 1000;

  let messageId: number | null = null;
  let answer: number | null = null;
  let turnstileId: string | null = null;
  const kind = policy.challenge_type === 'recaptcha' ? 'turnstile' : 'math';

  if (kind === 'turnstile') {
    turnstileId = newTurnstileId();
    const url = turnstileAuthUrl(cfg.publicUrl, turnstileId);
    try {
      const sent = await client.sendMessage(
        request.user_chat_id || userId,
        `请在 ${policy.challenge_timeout} 秒内点击下方按钮完成验证，您需要使用浏览器来完成。`,
        { reply_markup: turnstileAuthKeyboard(url) },
      );
      messageId = sent.message_id;
    } catch (err) {
      if (err instanceof TelegramApiError && err.isUserBlocked) {
        await sendAuditLog(env, client, `用户 ${userId} 屏蔽了机器人，无法发送验证消息`);
      } else {
        console.warn('Failed to send private turnstile challenge', { userId, chatId, error: String(err) });
      }
    }
  } else {
    const math = createMathChallenge();
    answer = math.answer;
    try {
      const sent = await client.sendMessage(
        request.user_chat_id || userId,
        formatTemplate(MESSAGES.challenge_math_private, {
          challenge: math.question,
          timeout: policy.challenge_timeout,
        }),
        { reply_markup: mathJoinRequestKeyboard(math.choices, chatId) },
      );
      messageId = sent.message_id;
    } catch (err) {
      if (err instanceof TelegramApiError && err.isUserBlocked) {
        console.info('Join request user blocked bot', { userId, chatId });
      } else {
        console.warn('Failed to send private math challenge', { userId, chatId, error: String(err) });
      }
    }
  }

  const session: ChallengeSession = {
    key: `${chatId}|${userId}`,
    kind,
    chatId,
    userId,
    chatTitle: request.chat.title || String(chatId),
    messageId,
    answer,
    turnstileId,
    joinRequest: true,
    username: user.username ?? null,
    firstName: user.first_name ?? null,
    lastName: user.last_name ?? null,
    expiresAt,
  };

  const registered = await coordinator.registerChallenge(session);
  if (registered && turnstileId) {
    await repo.putTurnstileIndex(turnstileId, chatId, userId, expiresAt + 60_000);
  }
}

export async function handleChatMemberUpdated(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  update: TgChatMemberUpdated,
): Promise<void> {
  if (update.via_join_request || update.chat.type === 'channel') {
    return;
  }

  const oldStatus = update.old_chat_member.status;
  const newStatus = update.new_chat_member.status;
  const wasNonMember = oldStatus === 'left' || oldStatus === 'kicked';
  if (!wasNonMember || newStatus !== 'member') {
    return;
  }

  const chatId = update.chat.id;
  const chatTitle = update.chat.title || String(chatId);
  const target = update.new_chat_member.user;
  const selfId = botIdFromToken(env.BOT_TOKEN);

  if (selfId !== null && target.id === selfId) {
    try {
      await client.sendMessage(chatId, MESSAGES.self_introduction, {
        link_preview_options: { is_disabled: true },
      });
      await sendAuditLog(
        env,
        client,
        formatTemplate(MESSAGES.into_group, { groupid: chatId, grouptitle: chatTitle }),
      );
    } catch {
      // Bot may not be allowed to post yet
    }
    return;
  }

  // Only challenge self-joins (skip members added directly by another user/admin)
  if (update.from.id !== target.id) {
    return;
  }

  const userId = target.id;
  const policy = await repo.getEffectivePolicy(chatId);
  const coordinator = getChatCoordinator(env, chatId);
  const now = Date.now();

  // Global timeout blacklist check (confirmed cooldown semantics: kick if within cooldown window, else release)
  if (policy.enable_global_blacklist) {
    const blacklisted = await repo.getBlacklistUser(userId);
    if (blacklisted) {
      const sinceLastAttemptSeconds = (now - blacklisted.lastAttempt) / 1000;
      if (sinceLastAttemptSeconds <= policy.global_timeout_user_blacklist_remove) {
        const autoSession: ChallengeSession = {
          key: `${chatId}|auto:${userId}`,
          kind: 'auto_kick',
          chatId,
          userId,
          chatTitle,
          messageId: null,
          answer: null,
          turnstileId: null,
          joinRequest: false,
          username: target.username ?? null,
          firstName: target.first_name ?? null,
          lastName: target.last_name ?? null,
          expiresAt: now + 5_000,
        };
        await coordinator.registerChallenge(autoSession);
        try {
          await client.banChatMember(chatId, userId, {
            until_date: Math.floor(now / 1000) + 35,
          });
        } catch (err) {
          console.warn('Auto-kick failed', { chatId, userId, error: String(err) });
          return;
        }
        const attempts = await repo.recordAutoKick(userId, now);
        await sendAuditLog(
          env,
          client,
          formatTemplate(MESSAGES.failed_auto_kick, {
            targetuserid: userId,
            targetusername: target.username || '未设置',
            targetfirstname: target.first_name || '未知',
            targetlastname: target.last_name || '未设置',
            groupid: chatId,
            grouptitle: chatTitle,
            lastattempt: formatUtcTimestamp(blacklisted.lastAttempt),
            sincelastattempt: formatDurationSeconds(sinceLastAttemptSeconds),
            trycount: attempts,
          }),
        );
        return;
      }
      await repo.removeBlacklistUser(userId);
    }
  }

  if (await coordinator.containsUser(userId)) {
    return;
  }

  try {
    await client.restrictChatMember(chatId, userId, RESTRICTED_PERMISSIONS);
  } catch (err) {
    if (err instanceof TelegramApiError) {
      if (err.isPermissionError || err.isChatUnavailable) {
        return;
      }
      if (err.description.toLowerCase().includes('supergroup')) {
        try {
          await client.sendMessage(chatId, '当前群组不是超级群组，Bot 无法工作，请先升级为超级群组。');
        } catch {
          // ignore
        }
        return;
      }
    }
    console.warn('restrictChatMember failed on join', { chatId, userId, error: String(err) });
    return;
  }

  const cfg = parseRuntimeConfig(env);
  const expiresAt = now + policy.challenge_timeout * 1000;
  let turnstileId: string | null = null;
  let answer: number | null = null;
  let sent: TgMessage;
  const kind = policy.challenge_type === 'recaptcha' ? 'turnstile' : 'math';

  try {
    if (kind === 'turnstile') {
      turnstileId = newTurnstileId();
      sent = await client.sendMessage(
        chatId,
        formatTemplate(MESSAGES.challenge_recaptcha, {
          target_id: userId,
          timeout: policy.challenge_timeout,
        }),
        {
          reply_markup: turnstileGroupKeyboard(
            cfg.botUsername,
            chatId,
            MESSAGES.approve_manually,
            MESSAGES.refuse_manually,
          ),
        },
      );
    } else {
      const math = createMathChallenge();
      answer = math.answer;
      sent = await client.sendMessage(
        chatId,
        formatTemplate(MESSAGES.challenge_math, {
          target_id: userId,
          timeout: policy.challenge_timeout,
          challenge: math.question,
        }),
        {
          reply_markup: mathGroupKeyboard(
            math.choices,
            MESSAGES.approve_manually,
            MESSAGES.refuse_manually,
          ),
        },
      );
    }
  } catch (err) {
    console.warn('Failed to send group challenge message', { chatId, userId, error: String(err) });
    return;
  }

  const session: ChallengeSession = {
    key: `${chatId}|${sent.message_id}`,
    kind,
    chatId,
    userId,
    chatTitle,
    messageId: sent.message_id,
    answer,
    turnstileId,
    joinRequest: false,
    username: target.username ?? null,
    firstName: target.first_name ?? null,
    lastName: target.last_name ?? null,
    expiresAt,
  };

  const registered = await coordinator.registerChallenge(session);
  if (registered && turnstileId) {
    await repo.putTurnstileIndex(turnstileId, chatId, userId, expiresAt + 60_000);
  }
}

export async function handlePendingGroupMessage(
  env: Env,
  client: TelegramClient,
  message: TgMessage,
): Promise<boolean> {
  const chatId = message.chat.id;

  // Clean up join/leave service messages
  if ((message.new_chat_members && message.new_chat_members.length > 0) || message.left_chat_member) {
    try {
      await client.deleteMessage(chatId, message.message_id);
    } catch {
      // Ignore if bot lacks delete permission
    }
    return true;
  }

  if (!message.from) return false;
  const coordinator = getChatCoordinator(env, chatId);
  if (!(await coordinator.containsUser(message.from.id))) {
    return false;
  }

  try {
    await client.deleteMessage(chatId, message.message_id);
  } catch {
    return true;
  }

  await sendAuditLog(
    env,
    client,
    formatTemplate(MESSAGES.message_deleted, {
      targetuserid: message.from.id,
      messageid: message.message_id,
      groupid: chatId,
      grouptitle: message.chat.title || String(chatId),
    }),
  );
  return true;
}

export async function handleCallbackQuery(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  query: TgCallbackQuery,
): Promise<void> {
  const data = query.data ?? '';
  if (!data || !query.message) return;

  if (data.includes('|')) {
    await handlePrivateMathCallback(env, client, query, data);
  } else if (data === '+' || data === '-') {
    await handleAdminCallback(env, client, repo, query, data);
  } else {
    await handleGroupMathCallback(env, client, repo, query, data);
  }
}

async function handlePrivateMathCallback(
  env: Env,
  client: TelegramClient,
  query: TgCallbackQuery,
  data: string,
): Promise<void> {
  const parts = data.split('|');
  if (parts.length !== 2 || !query.message) return;
  const answerText = parts[0]!;
  const chatId = Number(parts[1]);
  if (!Number.isSafeInteger(chatId)) return;

  const coordinator = getChatCoordinator(env, chatId);
  const key = `${chatId}|${query.from.id}`;
  const current = await coordinator.getChallenge(key);
  if (!current || current.userId !== query.from.id) {
    await client.answerCallbackQuery(query.id).catch(() => {});
    return;
  }

  const session = await coordinator.claimChallenge(key);
  if (!session) {
    await client.answerCallbackQuery(query.id).catch(() => {});
    return;
  }

  const correct = String(session.answer) === answerText;
  if (correct) {
    await client.approveChatJoinRequest(chatId, session.userId).catch(() => {});
    await client
      .editMessageText(query.message.chat.id, query.message.message_id, MESSAGES.challenge_passed)
      .catch(() => {});
    await sendAuditLog(
      env,
      client,
      formatTemplate(MESSAGES.passed_answer, {
        targetuserid: session.userId,
        groupid: chatId,
        grouptitle: session.chatTitle,
      }),
    );
  } else {
    await client
      .editMessageText(query.message.chat.id, query.message.message_id, MESSAGES.challenge_failed)
      .catch(() => {});
    await client.declineChatJoinRequest(chatId, session.userId).catch(() => {});
    await sendAuditLog(
      env,
      client,
      formatTemplate(MESSAGES.failed_answer, {
        targetuserid: session.userId,
        groupid: chatId,
        grouptitle: session.chatTitle,
      }),
    );
  }

  await client.answerCallbackQuery(query.id).catch(() => {});
}

async function handleAdminCallback(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  query: TgCallbackQuery,
  action: '+' | '-',
): Promise<void> {
  if (!query.message) return;
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const coordinator = getChatCoordinator(env, chatId);
  const key = `${chatId}|${messageId}`;

  const current = await coordinator.getChallenge(key);
  if (!current) {
    await client.answerCallbackQuery(query.id).catch(() => {});
    return;
  }

  if (!(await canRestrictMembers(client, chatId, query.from.id))) {
    await client.answerCallbackQuery(query.id, MESSAGES.permission_denied).catch(() => {});
    return;
  }

  const session = await coordinator.claimChallenge(key);
  if (!session) {
    await client.answerCallbackQuery(query.id).catch(() => {});
    return;
  }
  if (session.turnstileId) {
    await repo.deleteTurnstileIndex(session.turnstileId).catch(() => {});
  }

  const policy = await repo.getEffectivePolicy(chatId);
  if (action === '+') {
    try {
      await restoreMemberPermissions(client, chatId, session.userId);
    } catch (err) {
      if (err instanceof TelegramApiError && err.isPermissionError) {
        await client.answerCallbackQuery(query.id, MESSAGES.bot_no_permission).catch(() => {});
        return;
      }
    }
    await client
      .editMessageText(
        chatId,
        messageId,
        formatTemplate(MESSAGES.approved, { user: query.from.first_name }),
      )
      .catch(() => {});
    if (policy.delete_passed_challenge) {
      await coordinator.scheduleDeleteMessage(
        chatId,
        messageId,
        policy.delete_passed_challenge_interval,
        `delete-passed:${key}`,
      );
    }
    await sendAuditLog(
      env,
      client,
      formatTemplate(MESSAGES.passed_admin, {
        targetuserid: session.userId,
        groupid: chatId,
        grouptitle: session.chatTitle,
      }),
    );
  } else {
    try {
      await client.banChatMember(chatId, session.userId);
    } catch (err) {
      if (err instanceof TelegramApiError && err.isPermissionError) {
        await client.answerCallbackQuery(query.id, MESSAGES.bot_no_permission).catch(() => {});
        return;
      }
    }
    await client
      .editMessageText(
        chatId,
        messageId,
        formatTemplate(MESSAGES.refused, { user: query.from.first_name }),
      )
      .catch(() => {});
    if (policy.delete_failed_challenge) {
      await coordinator.scheduleDeleteMessage(
        chatId,
        messageId,
        policy.delete_failed_challenge_interval,
        `delete-failed:${key}`,
      );
    }
    await sendAuditLog(
      env,
      client,
      formatTemplate(MESSAGES.failed_admin, {
        targetuserid: session.userId,
        groupid: chatId,
        grouptitle: session.chatTitle,
      }),
    );
  }

  await client.answerCallbackQuery(query.id).catch(() => {});
}

async function handleGroupMathCallback(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  query: TgCallbackQuery,
  answer: string,
): Promise<void> {
  if (!query.message) return;
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const coordinator = getChatCoordinator(env, chatId);
  const key = `${chatId}|${messageId}`;

  const current = await coordinator.getChallenge(key);
  if (!current || current.kind !== 'math') {
    await client.answerCallbackQuery(query.id).catch(() => {});
    return;
  }

  if (query.from.id !== current.userId) {
    await client.answerCallbackQuery(query.id, MESSAGES.challenge_not_for_you).catch(() => {});
    return;
  }

  const session = await coordinator.claimChallenge(key);
  if (!session) {
    await client.answerCallbackQuery(query.id).catch(() => {});
    return;
  }

  const policy = await repo.getEffectivePolicy(chatId);
  const correct = String(session.answer) === answer;

  if (correct) {
    await restoreMemberPermissions(client, chatId, session.userId).catch(() => {});
    await client.editMessageText(chatId, messageId, MESSAGES.challenge_passed).catch(() => {});
    await sendAuditLog(
      env,
      client,
      formatTemplate(MESSAGES.passed_answer, {
        targetuserid: session.userId,
        groupid: chatId,
        grouptitle: session.chatTitle,
      }),
    );
    if (policy.delete_passed_challenge) {
      await coordinator.scheduleDeleteMessage(
        chatId,
        messageId,
        policy.delete_passed_challenge_interval,
        `delete-passed:${key}`,
      );
    }
  } else {
    await client.editMessageText(chatId, messageId, MESSAGES.challenge_failed).catch(() => {});
    await sendAuditLog(
      env,
      client,
      formatTemplate(MESSAGES.failed_answer, {
        targetuserid: session.userId,
        groupid: chatId,
        grouptitle: session.chatTitle,
      }),
    );
    await applyFailedAction(client, chatId, session.userId, policy.challenge_failed_action);
    if (policy.delete_failed_challenge) {
      await coordinator.scheduleDeleteMessage(
        chatId,
        messageId,
        policy.delete_failed_challenge_interval,
        `delete-failed:${key}`,
      );
    }
  }

  await client.answerCallbackQuery(query.id).catch(() => {});
}
