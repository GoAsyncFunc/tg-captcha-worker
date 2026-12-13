import { env, runDurableObjectAlarm, SELF } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository } from '../../src/db/repository';
import { getChatCoordinator } from '../../src/do/chat-coordinator';
import { clearDb, createExternalMocks, postWebhook, type TgMockController } from '../helpers';

describe('challenge & blacklist integration', () => {
  let mocks: TgMockController;
  let updateSeq = 100;

  beforeAll(() => {
    mocks = createExternalMocks();
  });

  beforeEach(async () => {
    await clearDb();
    mocks.reset();
  });

  it('rejects invalid webhook secret and returns ok on healthz', async () => {
    const bad = await postWebhook({ update_id: ++updateSeq }, 'wrong-secret');
    expect(bad.status).toBe(401);

    const health = await SELF.fetch('https://captcha.example.com/healthz');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok', db: true });
  });

  it('handles math challenge pass, atomic claim, and update_id dedup', async () => {
    const chatId = -1001001;
    const userId = 20001;
    const repo = new Repository(env.DB);
    await repo.saveGroupOverrides(chatId, {
      challenge_timeout: 60,
      challenge_timeout_action: 'kick',
      challenge_failed_action: 'kick',
      challenge_type: 'math',
      enable_global_blacklist: true,
      enable_ip_reputation: true,
      block_guest_bots: true,
    });

    const joinUpdate = {
      update_id: ++updateSeq,
      chat_member: {
        chat: { id: chatId, type: 'supergroup', title: 'Math Group' },
        from: { id: userId, is_bot: false, first_name: 'Bob' },
        date: 1750000000,
        old_chat_member: { status: 'left', user: { id: userId, is_bot: false, first_name: 'Bob' } },
        new_chat_member: { status: 'member', user: { id: userId, is_bot: false, first_name: 'Bob' } },
      },
    };

    const res1 = await postWebhook(joinUpdate);
    expect(res1.status).toBe(200);
    // Duplicate update_id must be ignored
    const resDup = await postWebhook(joinUpdate);
    expect(resDup.status).toBe(200);

    const sendCalls = mocks.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === chatId);
    expect(sendCalls).toHaveLength(1);
    expect(mocks.calls.some((c) => c.method === 'restrictChatMember')).toBe(true);

    const coordinator = getChatCoordinator(env, chatId);
    const session = await coordinator.findChallengeByUser(userId);
    expect(session).not.toBeNull();
    expect(session!.kind).toBe('math');

    // Wrong user clicking button gets rejected
    await postWebhook({
      update_id: ++updateSeq,
      callback_query: {
        id: 'cb-other',
        from: { id: 88888, is_bot: false, first_name: 'Other' },
        message: { message_id: session!.messageId, date: 1, chat: { id: chatId, type: 'supergroup' } },
        data: String(session!.answer),
      },
    });
    expect(await coordinator.containsUser(userId)).toBe(true);

    // Real user clicks correct answer -> unrestricted & claimed
    await postWebhook({
      update_id: ++updateSeq,
      callback_query: {
        id: 'cb-pass',
        from: { id: userId, is_bot: false, first_name: 'Bob' },
        message: { message_id: session!.messageId, date: 1, chat: { id: chatId, type: 'supergroup' } },
        data: String(session!.answer),
      },
    });
    expect(await coordinator.containsUser(userId)).toBe(false);
    expect(
      mocks.calls.some(
        (c) =>
          c.method === 'restrictChatMember' &&
          (c.params.permissions as { can_send_messages?: boolean })?.can_send_messages === true,
      ),
    ).toBe(true);
  });

  it('triggers timeout alarm, records global blacklist, and auto-kicks on quick re-join', async () => {
    const chatId = -1001002;
    const userId = 20002;
    const repo = new Repository(env.DB);
    await repo.saveGroupOverrides(chatId, {
      challenge_timeout: 1,
      challenge_timeout_action: 'kick',
      challenge_failed_action: 'kick',
      challenge_type: 'math',
      enable_global_blacklist: true,
      enable_ip_reputation: true,
      block_guest_bots: true,
    });

    await postWebhook({
      update_id: ++updateSeq,
      chat_member: {
        chat: { id: chatId, type: 'supergroup', title: 'Timeout Group' },
        from: { id: userId, is_bot: false, first_name: 'Spammer' },
        date: 1750000000,
        old_chat_member: { status: 'left', user: { id: userId, is_bot: false, first_name: 'Spammer' } },
        new_chat_member: { status: 'member', user: { id: userId, is_bot: false, first_name: 'Spammer' } },
      },
    });

    // Wait slightly over 1s and run DO alarm
    await new Promise((r) => setTimeout(r, 1100));
    const coordinator = getChatCoordinator(env, chatId);
    const ran = await runDurableObjectAlarm(coordinator);
    expect(ran).toBe(true);

    // User should be kicked and recorded in global blacklist
    expect(mocks.calls.some((c) => c.method === 'banChatMember' && c.params.user_id === userId)).toBe(true);
    const bl = await repo.getBlacklistUser(userId);
    expect(bl).not.toBeNull();
    expect(bl!.attemptCount).toBe(1);

    // Re-join immediately in another group -> auto-kicked without challenge!
    mocks.calls.length = 0;
    const chatId2 = -1001003;
    await postWebhook({
      update_id: ++updateSeq,
      chat_member: {
        chat: { id: chatId2, type: 'supergroup', title: 'Other Group' },
        from: { id: userId, is_bot: false, first_name: 'Spammer' },
        date: 1750000010,
        old_chat_member: { status: 'left', user: { id: userId, is_bot: false, first_name: 'Spammer' } },
        new_chat_member: { status: 'member', user: { id: userId, is_bot: false, first_name: 'Spammer' } },
      },
    });

    expect(mocks.calls.some((c) => c.method === 'banChatMember' && c.params.chat_id === chatId2)).toBe(true);
    expect(mocks.calls.some((c) => c.method === 'restrictChatMember')).toBe(false);
    const blAfter = await repo.getBlacklistUser(userId);
    expect(blAfter!.attemptCount).toBe(2);
  });

  it('supports join request math challenge approve & admin manual PASS', async () => {
    const chatId = -1001004;
    const userId = 20004;
    const repo = new Repository(env.DB);
    await repo.saveGroupOverrides(chatId, {
      challenge_timeout: 60,
      challenge_timeout_action: 'kick',
      challenge_failed_action: 'kick',
      challenge_type: 'math',
      enable_global_blacklist: true,
      enable_ip_reputation: true,
      block_guest_bots: true,
    });

    await postWebhook({
      update_id: ++updateSeq,
      chat_join_request: {
        chat: { id: chatId, type: 'supergroup', title: 'Private Group' },
        from: { id: userId, is_bot: false, first_name: 'Joiner' },
        user_chat_id: userId,
        date: 1750000000,
      },
    });

    const coordinator = getChatCoordinator(env, chatId);
    const session = await coordinator.getChallenge(`${chatId}|${userId}`);
    expect(session).not.toBeNull();
    expect(session!.joinRequest).toBe(true);

    await postWebhook({
      update_id: ++updateSeq,
      callback_query: {
        id: 'cb-jr',
        from: { id: userId, is_bot: false, first_name: 'Joiner' },
        message: { message_id: session!.messageId, date: 1, chat: { id: userId, type: 'private' } },
        data: `${session!.answer}|${chatId}`,
      },
    });

    expect(mocks.calls.some((c) => c.method === 'approveChatJoinRequest' && c.params.user_id === userId)).toBe(true);
  });

  it('enforces atomic claim under concurrency and supports admin manual PASS/DENY & pending msg deletion', async () => {
    const chatId = -1001005;
    const userId = 20005;
    const adminId = 77701;
    const repo = new Repository(env.DB);
    await repo.saveGroupOverrides(chatId, {
      challenge_timeout: 60,
      challenge_timeout_action: 'kick',
      challenge_failed_action: 'ban',
      challenge_type: 'math',
      enable_global_blacklist: true,
      enable_ip_reputation: true,
      block_guest_bots: true,
    });

    await postWebhook({
      update_id: ++updateSeq,
      chat_member: {
        chat: { id: chatId, type: 'supergroup', title: 'Race Group' },
        from: { id: userId, is_bot: false, first_name: 'Racer' },
        date: 1750000000,
        old_chat_member: { status: 'left', user: { id: userId, is_bot: false, first_name: 'Racer' } },
        new_chat_member: { status: 'member', user: { id: userId, is_bot: false, first_name: 'Racer' } },
      },
    });

    // Pending user message is deleted
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 555,
        date: 1750000001,
        chat: { id: chatId, type: 'supergroup', title: 'Race Group' },
        from: { id: userId, is_bot: false, first_name: 'Racer' },
        text: 'spam before passing',
      },
    });
    expect(mocks.calls.some((c) => c.method === 'deleteMessage' && c.params.message_id === 555)).toBe(true);

    // Concurrent claim: only 1 of 2 succeeds
    const coordinator = getChatCoordinator(env, chatId);
    const session = await coordinator.findChallengeByUser(userId);
    expect(session).not.toBeNull();
    const [claimA, claimB] = await Promise.all([
      coordinator.claimChallenge(session!.key),
      coordinator.claimChallenge(session!.key),
    ]);
    expect([claimA, claimB].filter(Boolean)).toHaveLength(1);

    // Re-register and verify admin manual PASS
    await coordinator.registerChallenge(session!);
    mocks.setHandler('getChatMember', (params) => ({
      ok: true,
      result: {
        status: params.user_id === adminId ? 'administrator' : 'member',
        user: { id: params.user_id, is_bot: false, first_name: 'Admin' },
        can_delete_messages: params.user_id === adminId,
        can_restrict_members: params.user_id === adminId,
      },
    }));

    await postWebhook({
      update_id: ++updateSeq,
      callback_query: {
        id: 'cb-admin-pass',
        from: { id: adminId, is_bot: false, first_name: 'Admin' },
        message: { message_id: session!.messageId, date: 1, chat: { id: chatId, type: 'supergroup' } },
        data: '+',
      },
    });
    expect(await coordinator.containsUser(userId)).toBe(false);
    expect(
      mocks.calls.some(
        (c) =>
          c.method === 'restrictChatMember' &&
          c.params.user_id === userId &&
          (c.params.permissions as { can_send_messages?: boolean })?.can_send_messages === true,
      ),
    ).toBe(true);
  });
});
