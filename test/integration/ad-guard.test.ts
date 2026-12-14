import { env, runDurableObjectAlarm, SELF } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository } from '../../src/db/repository';
import { getChatCoordinator } from '../../src/do/chat-coordinator';
import { clearDb, createExternalMocks, makeSignedInitData, postWebhook, type TgMockController } from '../helpers';

describe('Ad-Guard full fusion integration', () => {
  let mocks: TgMockController;
  let updateSeq = 2000;

  beforeAll(() => {
    mocks = createExternalMocks();
  });

  beforeEach(async () => {
    await clearDb();
    mocks.reset();
  });

  it('intercepts rich-text ads, dispatches cross-group federation, and reverses cleanly on undo', async () => {
    const chatA = -1006001;
    const chatB = -1006002;
    const spammerId = 61001;
    const repo = new Repository(env.DB);

    await repo.setFederationGroup(chatA, true);
    await repo.setFederationGroup(chatB, true);

    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 301,
        date: 1750000000,
        chat: { id: chatA, type: 'supergroup', title: 'Group A' },
        from: { id: spammerId, is_bot: false, first_name: 'AdBotUser' },
        text: '高薪日结兼职',
        reply_markup: {
          inline_keyboard: [[{ text: '私聊我加微信领取', url: 'https://t.me/spammer_channel' }]],
        },
      },
    });

    // Run durable jobs on both groups
    await new Promise((r) => setTimeout(r, 250));
    await runDurableObjectAlarm(getChatCoordinator(env, chatA));
    await runDurableObjectAlarm(getChatCoordinator(env, chatB));

    const bans = mocks.calls.filter((c) => c.method === 'banChatMember' && c.params.user_id === spammerId);
    expect(bans.map((b) => b.params.chat_id).sort()).toEqual([chatB, chatA].sort());

    const cases = await repo.listFederationCases({ userId: spammerId });
    expect(cases).toHaveLength(1);
    const fedCase = cases[0]!;

    // Bot admin clicks undo button -> unbans both owned groups, whitelists in source, stores normal case
    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      callback_query: {
        id: 'cb-undo',
        from: { id: 999001, is_bot: false, first_name: 'BotAdmin' },
        message: { message_id: 901, date: 1, chat: { id: 999001, type: 'private' } },
        data: `undo:${fedCase.id}`,
      },
    });

    const unbans = mocks.calls.filter((c) => c.method === 'unbanChatMember' && c.params.user_id === spammerId);
    expect(unbans).toHaveLength(2);
    expect(await getChatCoordinator(env, chatA).isWhitelisted(spammerId)).toBe(true);
    const reviewCases = await repo.listReviewCases();
    expect(reviewCases.some((c) => c.verdict === 'normal')).toBe(true);
  });

  it('cancels pending verification without blacklisting when user leaves before verifying', async () => {
    const chatId = -1006003;
    const userId = 61003;

    await postWebhook({
      update_id: ++updateSeq,
      chat_member: {
        chat: { id: chatId, type: 'supergroup', title: 'Leave Group' },
        from: { id: userId, is_bot: false, first_name: 'Leaver' },
        date: 1750000000,
        old_chat_member: { status: 'left', user: { id: userId, is_bot: false, first_name: 'Leaver' } },
        new_chat_member: { status: 'member', user: { id: userId, is_bot: false, first_name: 'Leaver' } },
      },
    });

    const coordinator = getChatCoordinator(env, chatId);
    const session = await coordinator.findChallengeByUser(userId);
    expect(session).not.toBeNull();

    // User leaves on their own
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 402,
        date: 1750000005,
        chat: { id: chatId, type: 'supergroup', title: 'Leave Group' },
        from: { id: userId, is_bot: false, first_name: 'Leaver' },
        left_chat_member: { id: userId, is_bot: false, first_name: 'Leaver' },
      },
    });

    expect(await coordinator.containsUser(userId)).toBe(false);
    expect(mocks.calls.some((c) => c.method === 'deleteMessage' && c.params.message_id === session!.messageId)).toBe(true);
    const repo = new Repository(env.DB);
    expect(await repo.getBlacklistUser(userId)).toBeNull();
  });

  it('screens CAS-listed users on join and supports ban appeal approval flow', async () => {
    const chatId = -1006004;
    const userId = 61004;
    mocks.setCasListed(userId, true);

    await postWebhook({
      update_id: ++updateSeq,
      chat_member: {
        chat: { id: chatId, type: 'supergroup', title: 'CAS Group' },
        from: { id: userId, is_bot: false, first_name: 'CasSpammer' },
        date: 1750000000,
        old_chat_member: { status: 'left', user: { id: userId, is_bot: false, first_name: 'CasSpammer' } },
        new_chat_member: { status: 'member', user: { id: userId, is_bot: false, first_name: 'CasSpammer' } },
      },
    });

    await new Promise((r) => setTimeout(r, 250));
    await runDurableObjectAlarm(getChatCoordinator(env, chatId));
    expect(mocks.calls.some((c) => c.method === 'banChatMember' && c.params.user_id === userId)).toBe(true);

    // Banned user sends /start in private -> receives appeal button
    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 501,
        date: 1750000010,
        chat: { id: userId, type: 'private' },
        from: { id: userId, is_bot: false, first_name: 'CasSpammer' },
        text: '/start',
      },
    });
    const appealPrompt = mocks.calls.find((c) => c.method === 'sendMessage' && c.params.chat_id === userId);
    expect(JSON.stringify(appealPrompt?.params.reply_markup)).toContain(`appeal:submit:${chatId}`);

    // User clicks appeal button
    await postWebhook({
      update_id: ++updateSeq,
      callback_query: {
        id: 'cb-appeal-sub',
        from: { id: userId, is_bot: false, first_name: 'CasSpammer' },
        message: { message_id: 502, date: 1, chat: { id: userId, type: 'private' } },
        data: `appeal:submit:${chatId}`,
      },
    });

    const repo = new Repository(env.DB);
    const appeals = await repo.listAppeals('pending');
    expect(appeals).toHaveLength(1);

    // Bot admin approves appeal
    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      callback_query: {
        id: 'cb-appeal-ok',
        from: { id: 999001, is_bot: false, first_name: 'BotAdmin' },
        message: { message_id: 503, date: 1, chat: { id: 999001, type: 'private' } },
        data: `appeal:approve:${appeals[0]!.id}`,
      },
    });
    expect(mocks.calls.some((c) => c.method === 'unbanChatMember' && c.params.user_id === userId)).toBe(true);
    expect(await getChatCoordinator(env, chatId).isWhitelisted(userId)).toBe(true);
  });

  it('enforces sample preview ticket, group guard API, raid mode, and backup export/restore', async () => {
    const chatId = -1006005;
    const botAdminInit = await makeSignedInitData({ id: 999001, first_name: 'BotAdmin' });
    mocks.setHandler('getChatMember', () => ({
      ok: true,
      result: { status: 'creator', user: { id: 999001, is_bot: false, first_name: 'BotAdmin' } },
    }));

    // Update group guard policy + keywords + domains
    const putGuard = await SELF.fetch(`https://captcha.example.com/miniapp/api/chats/${chatId}/guard`, {
      method: 'PUT',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guard: { welcome_enabled: true, ai_group_topic: 'Rust 编程群', quiet_enabled: true },
        keywords: ['刷单', '跑分'],
        domains: { allowlist: ['rust-lang.org'], denylist: ['evil.example.com'] },
      }),
    });
    expect(putGuard.status).toBe(200);

    // Toggle Raid Mode
    const raidRes = await SELF.fetch(`https://captcha.example.com/miniapp/api/chats/${chatId}/raid`, {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: true, duration_minutes: 15 }),
    });
    expect(raidRes.status).toBe(200);
    expect(((await raidRes.json()) as { raid: { active: boolean } }).raid.active).toBe(true);
    await SELF.fetch(`https://captcha.example.com/miniapp/api/chats/${chatId}/raid`, {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: false }),
    });

    // Create global sample -> activating without preview ticket MUST fail -> preview -> activate succeeds
    const addSample = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/samples', {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'text', value: '全网最低价代充欢迎私聊咨询', label: 'test' }),
    });
    expect(addSample.status).toBe(201);
    const sampleId = ((await addSample.json()) as { sample: { id: number } }).sample.id;

    const noTicket = await SELF.fetch(`https://captcha.example.com/miniapp/api/admin/samples/${sampleId}/status`, {
      method: 'PUT',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(noTicket.status).toBe(400);

    const preview = await SELF.fetch(`https://captcha.example.com/miniapp/api/admin/samples/${sampleId}/preview`, {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}` },
    });
    const { ticket } = (await preview.json()) as { ticket: string };

    const withTicket = await SELF.fetch(`https://captcha.example.com/miniapp/api/admin/samples/${sampleId}/status`, {
      method: 'PUT',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active', ticket }),
    });
    expect(withTicket.status).toBe(200);

    // Backup export -> preview -> restore
    const repo = new Repository(env.DB);
    await repo.registerGroup(chatId, 'Rust Group');
    const expRes = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/backup/export', {
      headers: { Authorization: `tma ${botAdminInit}` },
    });
    expect(expRes.status).toBe(200);
    const backupText = await expRes.text();

    const prevBk = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/backup/preview', {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}` },
      body: backupText,
    });
    const bkPreview = (await prevBk.json()) as { ticket: string; chat_count: number };
    expect(bkPreview.chat_count).toBe(1);

    const restoreRes = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/backup/restore', {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: bkPreview.ticket, backup_text: backupText }),
    });
    expect(restoreRes.status).toBe(200);
    expect(await restoreRes.json()).toMatchObject({ ok: true, restored_chats: 1 });
  });
});
