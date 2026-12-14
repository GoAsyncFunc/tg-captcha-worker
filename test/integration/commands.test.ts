import { env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository } from '../../src/db/repository';
import { clearDb, createExternalMocks, postWebhook, type TgMockController } from '../helpers';

describe('commands & config entrypoints integration', () => {
  let mocks: TgMockController;
  let updateSeq = 1200;

  beforeAll(() => {
    mocks = createExternalMocks();
  });

  beforeEach(async () => {
    await clearDb();
    mocks.reset();
  });

  it('handles group /config jump link, private /config chat picker, and chat_shared', async () => {
    const chatId = -1005001;
    const adminId = 80001;
    mocks.setHandler('getChatMember', () => ({
      ok: true,
      result: {
        status: 'creator',
        user: { id: adminId, is_bot: false, first_name: 'Owner' },
      },
    }));

    // Group /config -> sends deep link to private chat
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 10,
        date: 1750000000,
        chat: { id: chatId, type: 'supergroup', title: 'My Group' },
        from: { id: adminId, is_bot: false, first_name: 'Owner' },
        text: '/config',
      },
    });

    const groupReply = mocks.calls.find((c) => c.method === 'sendMessage' && c.params.chat_id === chatId);
    expect(groupReply).toBeDefined();
    expect(JSON.stringify(groupReply?.params.reply_markup)).toContain(`start=config_${chatId}`);

    // Private /config -> native request_chat keyboard
    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 11,
        date: 1750000001,
        chat: { id: adminId, type: 'private' },
        from: { id: adminId, is_bot: false, first_name: 'Owner' },
        text: '/config',
      },
    });
    const picker = mocks.calls.find((c) => c.method === 'sendMessage' && c.params.chat_id === adminId);
    expect(JSON.stringify(picker?.params.reply_markup)).toContain('request_chat');

    // chat_shared -> web_app Mini App entry button
    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 12,
        date: 1750000002,
        chat: { id: adminId, type: 'private' },
        from: { id: adminId, is_bot: false, first_name: 'Owner' },
        chat_shared: { request_id: 1, chat_id: chatId, title: 'My Group' },
      },
    });
    const entry = mocks.calls.find((c) => c.method === 'sendMessage' && c.params.chat_id === adminId);
    expect(JSON.stringify(entry?.params.reply_markup)).toContain(`/miniapp?chat_id=${chatId}`);
  });

  it('handles @admin mention, /ping, and admin forwarded user log lookup', async () => {
    const chatId = -1005002;
    mocks.setHandler('getChatAdministrators', () => ({
      ok: true,
      result: [
        { status: 'creator', user: { id: 81001, is_bot: false, first_name: 'Boss' } },
        { status: 'administrator', user: { id: 81002, is_bot: true, first_name: 'SomeBot' }, can_delete_messages: true, can_restrict_members: true },
      ],
    }));

    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 20,
        date: 1750000000,
        chat: { id: chatId, type: 'supergroup', title: 'Help Group' },
        from: { id: 81999, is_bot: false, first_name: 'User' },
        text: '@admin please help',
      },
    });

    const callReply = mocks.calls.find((c) => c.method === 'sendMessage' && c.params.chat_id === chatId);
    expect(String(callReply?.params.text)).toContain('tg://user?id=81001');
    expect(String(callReply?.params.text)).not.toContain('81002');

    // /ping from Bot admin
    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 21,
        date: 1750000001,
        chat: { id: 999001, type: 'private' },
        from: { id: 999001, is_bot: false, first_name: 'BotAdmin' },
        text: '/ping',
      },
    });
    expect(mocks.calls.find((c) => c.method === 'sendMessage')?.params.text).toBe('poi~');

    // Forwarded message lookup by Bot admin
    const repo = new Repository(env.DB);
    await repo.logRecaptcha({
      challengeId: 'ch-fwd-1',
      userId: 55501,
      groupId: chatId,
      ipAddr: '203.0.113.77',
      asn: 13335,
      asOrg: 'Cloudflare',
      location: 'SG',
      userAgent: 'UA',
      action: 'Passed',
    });

    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 22,
        date: 1750000002,
        chat: { id: 999001, type: 'private' },
        from: { id: 999001, is_bot: false, first_name: 'BotAdmin' },
        text: 'forwarded text',
        forward_origin: {
          type: 'user',
          date: 1750000000,
          sender_user: { id: 55501, is_bot: false, first_name: 'Target' },
        },
      },
    });
    const fwdReply = mocks.calls.find((c) => c.method === 'sendMessage' && c.params.chat_id === 999001);
    expect(String(fwdReply?.params.text)).toContain('203.0.113.77');
    expect(String(fwdReply?.params.text)).toContain('AS13335');

    // /id in private chat
    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 23,
        date: 1750000003,
        chat: { id: 999001, type: 'private' },
        from: { id: 999001, is_bot: false, first_name: 'BotAdmin' },
        text: '/id',
      },
    });
    const idPrivate = mocks.calls.find((c) => c.method === 'sendMessage' && c.params.chat_id === 999001);
    expect(String(idPrivate?.params.text)).toContain('<code>999001</code>');
    expect(String(idPrivate?.params.text)).toContain('Bot 管理员');

    // /id in group chat replying to another user
    mocks.calls.length = 0;
    await postWebhook({
      update_id: ++updateSeq,
      message: {
        message_id: 24,
        date: 1750000004,
        chat: { id: chatId, type: 'supergroup', title: 'Help Group' },
        from: { id: 81999, is_bot: false, first_name: 'User' },
        text: '/id',
        reply_to_message: {
          message_id: 19,
          date: 1750000000,
          chat: { id: chatId, type: 'supergroup' },
          from: { id: 77777, is_bot: false, first_name: 'TargetUser' },
          text: 'hi',
        },
      },
    });
    const idGroup = mocks.calls.find((c) => c.method === 'sendMessage' && c.params.chat_id === chatId);
    expect(String(idGroup?.params.text)).toContain(`<code>${chatId}</code>`);
    expect(String(idGroup?.params.text)).toContain('<code>81999</code>');
    expect(String(idGroup?.params.text)).toContain('<code>77777</code>');
  });
});
