import { env, SELF } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository } from '../../src/db/repository';
import { clearDb, createExternalMocks, makeSignedInitData, type TgMockController } from '../helpers';

describe('Mini App chat config & admin panel integration', () => {
  let mocks: TgMockController;

  beforeAll(() => {
    mocks = createExternalMocks();
  });

  beforeEach(async () => {
    await clearDb();
    mocks.reset();
  });

  it('enforces real-time getChatMember permission checks for group config', async () => {
    const chatId = -1004001;
    const groupAdminId = 70001;
    const initData = await makeSignedInitData({ id: groupAdminId, first_name: 'GAdmin' });

    // Non-admin -> 403
    const denied = await SELF.fetch(`https://captcha.example.com/miniapp/api/chats/${chatId}`, {
      headers: { Authorization: `tma ${initData}` },
    });
    expect(denied.status).toBe(403);

    // Grant admin rights with delete + restrict -> 200
    mocks.setHandler('getChatMember', () => ({
      ok: true,
      result: {
        status: 'administrator',
        user: { id: groupAdminId, is_bot: false, first_name: 'GAdmin' },
        can_delete_messages: true,
        can_restrict_members: true,
      },
    }));

    const getRes = await SELF.fetch(`https://captcha.example.com/miniapp/api/chats/${chatId}`, {
      headers: { Authorization: `tma ${initData}` },
    });
    expect(getRes.status).toBe(200);
    const getData = (await getRes.json()) as { policy: { challenge_type: string }; is_bot_admin: boolean };
    expect(getData.policy.challenge_type).toBe('recaptcha');
    expect(getData.is_bot_admin).toBe(false);

    const putRes = await SELF.fetch(`https://captcha.example.com/miniapp/api/chats/${chatId}`, {
      method: 'PUT',
      headers: { Authorization: `tma ${initData}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge_timeout: 180,
        challenge_timeout_action: 'ban',
        challenge_failed_action: 'kick',
        challenge_type: 'math',
        enable_global_blacklist: true,
        enable_ip_reputation: false,
        block_guest_bots: true,
      }),
    });
    expect(putRes.status).toBe(200);
    const putData = (await putRes.json()) as { policy: { challenge_timeout: number; challenge_type: string } };
    expect(putData.policy.challenge_timeout).toBe(180);
    expect(putData.policy.challenge_type).toBe('math');
  });

  it('supports Bot admin IP/ASN rules CRUD, check, IP lookup + ban, and defaults update', async () => {
    const botAdminInit = await makeSignedInitData({ id: 999001, first_name: 'SuperAdmin' });
    const regularInit = await makeSignedInitData({ id: 12345, first_name: 'Regular' });

    // Regular user denied from admin endpoints
    const unauth = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/ipblock', {
      headers: { Authorization: `tma ${regularInit}` },
    });
    expect(unauth.status).toBe(403);

    // Add CIDR and ASN rules
    const addCidr = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/ipblock', {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rule: '108.187.4.79/24', note: 'farm' }),
    });
    expect(addCidr.status).toBe(201);
    const addedCidr = (await addCidr.json()) as { rule: { id: number; value: string } };
    expect(addedCidr.rule.value).toBe('108.187.4.0/24');

    // Duplicate rule -> 409
    const dup = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/ipblock', {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rule: '108.187.4.0/24', note: 'dup' }),
    });
    expect(dup.status).toBe(409);

    // Add ASN rule & check IP via DoH mock (returns AS13335)
    await SELF.fetch('https://captcha.example.com/miniapp/api/admin/ipblock', {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rule: 'AS13335', note: 'cf test' }),
    });

    const checkRes = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/ipblock/check/1.1.1.1', {
      headers: { Authorization: `tma ${botAdminInit}` },
    });
    expect(checkRes.status).toBe(200);
    const checkData = (await checkRes.json()) as { blocked: boolean; asn: { number: number }; rule: { label: string } };
    expect(checkData.blocked).toBe(true);
    expect(checkData.asn.number).toBe(13335);
    expect(checkData.rule.label).toBe('AS13335');

    // Delete CIDR rule
    const delRes = await SELF.fetch(
      `https://captcha.example.com/miniapp/api/admin/ipblock/${addedCidr.rule.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `tma ${botAdminInit}` },
      },
    );
    expect(delRes.status).toBe(200);

    // Seed passed log and test IP query + ban
    const repo = new Repository(env.DB);
    await repo.logRecaptcha({
      challengeId: 'ch-abc',
      userId: 60001,
      groupId: -1004002,
      ipAddr: '198.51.100.9',
      asn: 13335,
      asOrg: 'CF',
      location: 'US',
      userAgent: 'UA',
      action: 'Passed',
    });

    const ipLookup = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/ip/198.51.100.9', {
      headers: { Authorization: `tma ${botAdminInit}` },
    });
    expect(ipLookup.status).toBe(200);
    const ipData = (await ipLookup.json()) as { groups: Array<{ group_id: number; users: unknown[] }> };
    expect(ipData.groups).toHaveLength(1);
    expect(ipData.groups[0]!.group_id).toBe(-1004002);

    const banRes = await SELF.fetch('https://captcha.example.com/miniapp/api/admin/ip/198.51.100.9/ban', {
      method: 'POST',
      headers: { Authorization: `tma ${botAdminInit}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ group_id: -1004002 }),
    });
    expect(banRes.status).toBe(200);
    expect(await banRes.json()).toMatchObject({ success: 1, remaining: 0 });
  });
});
