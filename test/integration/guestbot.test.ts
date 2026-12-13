import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearDb, createExternalMocks, postWebhook, type TgMockController } from '../helpers';

describe('Guest Bot interception integration', () => {
  let mocks: TgMockController;
  let updateSeq = 900;

  beforeAll(() => {
    mocks = createExternalMocks();
  });

  beforeEach(async () => {
    await clearDb();
    mocks.reset();
  });

  it('deletes reply + summon, bans caller and bot, and deduplicates second guest bot within 5m', async () => {
    const chatId = -1003001;
    const callerId = 40001;
    const bot1Id = 50001;
    const bot2Id = 50002;

    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 700,
        date: 1750000000,
        chat: { id: chatId, type: 'supergroup', title: 'Clean Group' },
        from: { id: bot1Id, is_bot: true, first_name: 'AdGuestBot', username: 'ad_guest_bot' },
        text: 'Buy cheap spam now!',
        guest_bot_caller_user: { id: callerId, is_bot: false, first_name: 'EvilCaller' },
        reply_to_message: {
          message_id: 699,
          date: 1750000000,
          chat: { id: chatId, type: 'supergroup' },
          from: { id: callerId, is_bot: false, first_name: 'EvilCaller' },
          text: '@ad_guest_bot',
        },
      },
    });

    const delCall = mocks.calls.find((c) => c.method === 'deleteMessages');
    expect(delCall?.params.message_ids).toEqual([700, 699]);
    const bannedIds = mocks.calls.filter((c) => c.method === 'banChatMember').map((c) => c.params.user_id);
    expect(bannedIds).toEqual([callerId, bot1Id]);
    expect(mocks.calls.some((c) => c.method === 'sendMessage' && c.params.chat_id === chatId)).toBe(true);

    // Same caller summons a 2nd guest bot immediately -> only bans bot2, does not re-ban caller or re-post notice
    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 701,
        date: 1750000001,
        chat: { id: chatId, type: 'supergroup', title: 'Clean Group' },
        from: { id: bot2Id, is_bot: true, first_name: 'AdGuestBot2' },
        text: 'Second ad',
        guest_bot_caller_user: { id: callerId, is_bot: false, first_name: 'EvilCaller' },
      },
    });
    const bannedIds2 = mocks.calls.filter((c) => c.method === 'banChatMember').map((c) => c.params.user_id);
    expect(bannedIds2).toEqual([bot2Id]);
    expect(mocks.calls.some((c) => c.method === 'sendMessage' && c.params.chat_id === chatId)).toBe(false);
  });

  it('exempts group administrators summoning a guest bot', async () => {
    const chatId = -1003002;
    const adminId = 40009;
    mocks.setHandler('getChatMember', () => ({
      ok: true,
      result: {
        status: 'administrator',
        user: { id: adminId, is_bot: false, first_name: 'GroupAdmin' },
        can_delete_messages: true,
        can_restrict_members: true,
      },
    }));

    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 800,
        date: 1750000000,
        chat: { id: chatId, type: 'supergroup', title: 'Admin Group' },
        from: { id: 50009, is_bot: true, first_name: 'HelperBot' },
        text: 'Admin called me',
        guest_bot_caller_user: { id: adminId, is_bot: false, first_name: 'GroupAdmin' },
      },
    });

    expect(mocks.calls.some((c) => c.method === 'deleteMessages' || c.method === 'deleteMessage')).toBe(false);
    expect(mocks.calls.some((c) => c.method === 'banChatMember')).toBe(false);
  });
});
