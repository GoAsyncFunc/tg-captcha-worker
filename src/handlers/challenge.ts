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
import { sha256Hex } from '../domain/operations';
import { parseRuntimeConfig, type Env } from '../env';
import { sendAuditLog } from '../services/audit';
import { applyFailedAction, canRestrictMembers } from '../services/permissions';
import { checkCasListed } from '../services/screening';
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
  TgInlineKeyboardMarkup,
  TgMessage,
} from '../telegram/types';
import type { ChallengeKind, ChallengeSession } from '../types';
import { maybeShowBanAppealEntry } from './appeals';
import { parseConfigStartPayload, sendMiniappEntry } from './config';
import { dispatchBanWithFederation } from './federation';
import { sendWelcomeOnVerified } from './welcome';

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

function channelGroupKeyboard(
  channel: string,
  choices: number[] | null,
  approveLabel: string,
  refuseLabel: string,
): TgInlineKeyboardMarkup {
  const rows = [
    [{ text: `📢 打开频道 ${channel}`, url: `https://t.me/${channel.replace(/^@/, '')}` }],
    [{ text: '✅ 我已加入，完成验证', callback_data: 'verify:channel' }],
  ];
  if (choices && choices.length > 0) {
    rows.push(choices.map((c) => ({ text: String(c), callback_data: String(c) })));
  }
  rows.push([
    { text: approveLabel, callback_data: '+' },
    { text: refuseLabel, callback_data: '-' },
  ]);
  return { inline_keyboard: rows };
}

function channelJoinRequestKeyboard(
  channel: string,
  chatId: number,
  choices: number[] | null,
): TgInlineKeyboardMarkup {
  const rows = [
    [{ text: `📢 打开频道 ${channel}`, url: `https://t.me/${channel.replace(/^@/, '')}` }],
    [{ text: '✅ 我已加入，完成验证', callback_data: `verify:channel|${chatId}` }],
  ];
  if (choices && choices.length > 0) {
    rows.push(choices.map((c) => ({ text: String(c), callback_data: `${c}|${chatId}` })));
  }
  return { inline_keyboard: rows };
}

export async function handleStartCommand(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  message: TgMessage,
  arg: string | null,
): Promise<void> {
  if (!message.from || !arg) {
    if (await maybeShowBanAppealEntry(env, client, repo, message)) {
      return;
    }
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
  const chatTitle = request.chat.title || String(chatId);
  const user = request.from;
  const userId = user.id;
  const coordinator = getChatCoordinator(env, chatId);
  await repo.registerGroup(chatId, chatTitle).catch(() => {});

  if (await coordinator.containsUser(userId)) {
    return;
  }

  const [policy, guard] = await Promise.all([repo.getEffectivePolicy(chatId), coordinator.getGuardPolicy()]);
  if (guard.cas_enabled && (await checkCasListed(userId, coordinator))) {
    await client.declineChatJoinRequest(chatId, userId).catch(() => {});
    await sendAuditLog(env, client, `#CAS_DECLINED\n群组: ${chatTitle} (${chatId})\n用户: ${user.first_name} (${userId})`);
    return;
  }

  const cfg = parseRuntimeConfig(env);
  const now = Date.now();
  const expiresAt = now + policy.challenge_timeout * 1000;

  let messageId: number | null = null;
  let answer: number | null = null;
  let turnstileId: string | null = null;

  const useChannel =
    (policy.challenge_type === 'channel' || policy.challenge_type === 'choice') && Boolean(guard.verification_channel);
  const kind: ChallengeKind =
    policy.challenge_type === 'recaptcha'
      ? 'turnstile'
      : useChannel
        ? policy.challenge_type
        : 'math';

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
      }
    }
  } else if (kind === 'channel' || kind === 'choice') {
    const math = kind === 'choice' ? createMathChallenge() : null;
    answer = math ? math.answer : null;
    const text =
      kind === 'choice' && math
        ? `请在 ${policy.challenge_timeout} 秒内任选一种方式完成验证：\n1️⃣ 加入频道 ${guard.verification_channel} 后点「✅ 我已加入」\n2️⃣ 回答：${math.question}`
        : `请在 ${policy.challenge_timeout} 秒内加入频道 ${guard.verification_channel}，然后点击下方「✅ 我已加入」完成验证。`;
    try {
      const sent = await client.sendMessage(request.user_chat_id || userId, text, {
        reply_markup: channelJoinRequestKeyboard(guard.verification_channel, chatId, math?.choices ?? null),
      });
      messageId = sent.message_id;
    } catch {
      // User may have blocked bot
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
    } catch {
      // User may have blocked bot
    }
  }

  const session: ChallengeSession = {
    key: `${chatId}|${userId}`,
    kind,
    chatId,
    userId,
    chatTitle,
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
  await repo.registerGroup(chatId, chatTitle).catch(() => {});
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
  const coordinator = getChatCoordinator(env, chatId);
  await coordinator.rememberMember(target);
  await coordinator.incrementCounter('joins', 1);

  // Record invite link stats (hashed, never storing raw private links)
  if (update.invite_link?.invite_link) {
    const hash = (await sha256Hex(update.invite_link.invite_link)).slice(0, 16);
    await coordinator.recordInviteJoin(hash, update.invite_link.name || '未命名邀请链接');
  }

  const [policy, guard] = await Promise.all([repo.getEffectivePolicy(chatId), coordinator.getGuardPolicy()]);
  const now = Date.now();

  // Auto Raid detection on burst joins
  if (guard.raid_auto_enabled) {
    const triggered = await coordinator.recordRaidJoin(guard.raid_join_limit, guard.raid_duration_minutes);
    if (triggered) {
      await sendAuditLog(
        env,
        client,
        `🚨 #RAID_MODE\n群组 ${chatTitle} (${chatId}) 60 秒内入群突增，已自动开启应急防轰炸 ${guard.raid_duration_minutes} 分钟。`,
      );
    }
  }

  // CAS public anti-spam screening before issuing challenge
  if (guard.cas_enabled && (await checkCasListed(userId, coordinator))) {
    await dispatchBanWithFederation({
      env,
      client,
      repo,
      sourceChatId: chatId,
      sourceChatTitle: chatTitle,
      userId,
      userName: target.first_name,
      action: 'cas-join-ban',
      reason: '入群命中 CAS 全网广告号黑名单',
      messageExcerpt: '',
      triggerFederation: true,
    });
    return;
  }

  // Global timeout blacklist check (kick if within cooldown window, else release)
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

  const useChannel =
    (policy.challenge_type === 'channel' || policy.challenge_type === 'choice') && Boolean(guard.verification_channel);
  const kind: ChallengeKind =
    policy.challenge_type === 'recaptcha'
      ? 'turnstile'
      : useChannel
        ? policy.challenge_type
        : 'math';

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
    } else if (kind === 'channel' || kind === 'choice') {
      const math = kind === 'choice' ? createMathChallenge() : null;
      answer = math ? math.answer : null;
      const text =
        kind === 'choice' && math
          ? `用户 ${userId}，请在 ${policy.challenge_timeout} 秒内任选一种方式完成验证：\n1️⃣ 加入频道 ${guard.verification_channel} 后点「✅ 我已加入」\n2️⃣ 回答：${math.question}`
          : `用户 ${userId}，请在 ${policy.challenge_timeout} 秒内加入频道 ${guard.verification_channel}，然后点击「✅ 我已加入」完成验证。`;
      sent = await client.sendMessage(chatId, text, {
        reply_markup: channelGroupKeyboard(
          guard.verification_channel,
          math?.choices ?? null,
          MESSAGES.approve_manually,
          MESSAGES.refuse_manually,
        ),
      });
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
  repo: Repository,
  message: TgMessage,
): Promise<boolean> {
  const chatId = message.chat.id;
  const coordinator = getChatCoordinator(env, chatId);

  // Member left before finishing verification -> cancel session & remove prompt without blacklisting!
  if (message.left_chat_member) {
    const leaving = message.left_chat_member;
    if (!leaving.is_bot) {
      await coordinator.incrementCounter('leaves', 1);
    }
    if (message.from && message.from.id === leaving.id) {
      const claimed = await coordinator.claimChallengeByUser(leaving.id);
      if (claimed && !claimed.joinRequest) {
        if (claimed.turnstileId) {
          await repo.deleteTurnstileIndex(claimed.turnstileId).catch(() => {});
        }
        if (claimed.messageId !== null) {
          await client.deleteMessage(chatId, claimed.messageId).catch(() => {});
        }
      }
    }
    try {
      await client.deleteMessage(chatId, message.message_id);
    } catch {
      // Ignore if bot lacks delete permission
    }
    return true;
  }

  // Clean up join service messages
  if (message.new_chat_members && message.new_chat_members.length > 0) {
    try {
      await client.deleteMessage(chatId, message.message_id);
    } catch {
      // Ignore if bot lacks delete permission
    }
    return true;
  }

  if (!message.from) return false;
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

  if (data === 'verify:channel' || data.startsWith('verify:channel|')) {
    await handleChannelVerifyCallback(env, client, repo, query, data);
  } else if (data.includes('|')) {
    await handlePrivateMathCallback(env, client, query, data);
  } else if (data === '+' || data === '-') {
    await handleAdminCallback(env, client, repo, query, data);
  } else {
    await handleGroupMathCallback(env, client, repo, query, data);
  }
}

async function handleChannelVerifyCallback(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  query: TgCallbackQuery,
  data: string,
): Promise<void> {
  if (!query.message) return;
  const isJoinRequest = data.includes('|');
  const chatId = isJoinRequest ? Number(data.split('|')[1]) : query.message.chat.id;
  if (!Number.isSafeInteger(chatId) || chatId >= 0) return;

  const coordinator = getChatCoordinator(env, chatId);
  const key = isJoinRequest ? `${chatId}|${query.from.id}` : `${chatId}|${query.message.message_id}`;
  const current = await coordinator.getChallenge(key);
  if (!current || (current.kind !== 'channel' && current.kind !== 'choice')) {
    await client.answerCallbackQuery(query.id).catch(() => {});
    return;
  }
  if (query.from.id !== current.userId) {
    await client.answerCallbackQuery(query.id, MESSAGES.challenge_not_for_you).catch(() => {});
    return;
  }

  const guard = await coordinator.getGuardPolicy();
  if (!guard.verification_channel) {
    await client.answerCallbackQuery(query.id, '群组未配置验证频道').catch(() => {});
    return;
  }

  let subscribed = false;
  try {
    const res = await client.call<{ status: string }>('getChatMember', {
      chat_id: guard.verification_channel,
      user_id: query.from.id,
    });
    subscribed = ['member', 'administrator', 'creator', 'restricted'].includes(res.status);
  } catch {
    subscribed = false;
  }

  if (!subscribed) {
    await client
      .answerCallbackQuery(query.id, `请先加入频道 ${guard.verification_channel} 后再点确认`, true)
      .catch(() => {});
    return;
  }

  const session = await coordinator.claimChallenge(key);
  if (!session) {
    await client.answerCallbackQuery(query.id).catch(() => {});
    return;
  }

  const policy = await repo.getEffectivePolicy(chatId);
  if (isJoinRequest) {
    await client.approveChatJoinRequest(chatId, session.userId).catch(() => {});
    await client
      .editMessageText(query.message.chat.id, query.message.message_id, MESSAGES.challenge_passed)
      .catch(() => {});
  } else {
    await restoreMemberPermissions(client, chatId, session.userId).catch(() => {});
    await client.editMessageText(chatId, query.message.message_id, MESSAGES.challenge_passed).catch(() => {});
    if (policy.delete_passed_challenge) {
      await coordinator.scheduleDeleteMessage(
        chatId,
        query.message.message_id,
        policy.delete_passed_challenge_interval,
        `delete-passed:${key}`,
      );
    }
  }

  await sendWelcomeOnVerified({
    env,
    client,
    chatId,
    chatTitle: session.chatTitle,
    userId: session.userId,
    firstName: session.firstName || query.from.first_name,
  });

  await sendAuditLog(
    env,
    client,
    formatTemplate(MESSAGES.passed_answer, {
      targetuserid: session.userId,
      groupid: chatId,
      grouptitle: session.chatTitle,
    }),
  );
  await client.answerCallbackQuery(query.id, '验证通过！').catch(() => {});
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
    await sendWelcomeOnVerified({
      env,
      client,
      chatId,
      chatTitle: session.chatTitle,
      userId: session.userId,
      firstName: session.firstName || query.from.first_name,
    });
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
    await sendWelcomeOnVerified({
      env,
      client,
      chatId,
      chatTitle: session.chatTitle,
      userId: session.userId,
      firstName: session.firstName || String(session.userId),
    });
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
      await coordinator.recordMemberBan(session.userId, 'manual-refuse-ban');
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
  if (!current || (current.kind !== 'math' && current.kind !== 'choice')) {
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
    await sendWelcomeOnVerified({
      env,
      client,
      chatId,
      chatTitle: session.chatTitle,
      userId: session.userId,
      firstName: session.firstName || query.from.first_name,
    });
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
    if (policy.challenge_failed_action === 'ban') {
      await coordinator.recordMemberBan(session.userId, 'verification-failed-ban');
    }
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
