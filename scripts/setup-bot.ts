/**
 * One-shot setup script: registers Telegram Webhook (with chat_member subscribed!)
 * and syncs Bot command menus for groups, private chats, and Bot admins.
 *
 * Usage:
 *   BOT_TOKEN=... WEBHOOK_SECRET=... PUBLIC_URL=https://captcha.example.com ADMIN_IDS=12345 npm run setup-bot
 */

const BOT_TOKEN = process.env.BOT_TOKEN?.trim();
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET?.trim();
const PUBLIC_URL = process.env.PUBLIC_URL?.trim().replace(/\/+$/, '');
const ADMIN_IDS = (process.env.ADMIN_IDS || '')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isSafeInteger(n) && n > 0);

if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_URL) {
  console.error('Missing required env vars: BOT_TOKEN, WEBHOOK_SECRET, PUBLIC_URL');
  process.exit(1);
}

async function tg(method: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
  if (!data.ok) {
    throw new Error(`Telegram ${method} failed: ${data.description || res.statusText}`);
  }
  return data.result;
}

async function main(): Promise<void> {
  const webhookUrl = `${PUBLIC_URL}/webhook`;
  await tg('setWebhook', {
    url: webhookUrl,
    secret_token: WEBHOOK_SECRET,
    allowed_updates: ['message', 'edited_message', 'callback_query', 'chat_member', 'chat_join_request'],
  });
  console.log(`Webhook set to ${webhookUrl}`);

  await tg('setMyCommands', {
    commands: [
      { command: 'config', description: '群管理员打开群组配置面板' },
      { command: 'status', description: '查看群防策略与机器人权限' },
      { command: 'rules', description: '查看本群群规' },
      { command: 'report', description: '回复可疑消息向管理员举报' },
      { command: 'help', description: '机器人介绍' },
    ],
    scope: { type: 'all_group_chats' },
  });

  await tg('setMyCommands', {
    commands: [
      { command: 'config', description: '选择要配置的群组' },
      { command: 'id', description: '查看我的 Telegram 用户 ID' },
      { command: 'help', description: '机器人介绍' },
    ],
    scope: { type: 'all_private_chats' },
  });

  for (const adminId of ADMIN_IDS) {
    try {
      await tg('setMyCommands', {
        commands: [
          { command: 'config', description: '选择要配置的群组' },
          { command: 'admin', description: '打开 Bot 管理面板 (Mini App)' },
          { command: 'weblogin', description: '生成一次性桌面 Web 后台登录链接' },
          { command: 'id', description: '查看我的 Telegram 用户 ID' },
          { command: 'ping', description: '检查 Bot 是否在线' },
        ],
        scope: { type: 'chat', chat_id: adminId },
      });
      console.log(`Synced admin commands for ${adminId}`);
    } catch (err) {
      console.warn(`Could not set commands for admin ${adminId} (have they started the bot?):`, err);
    }
  }

  console.log('Bot setup complete.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
