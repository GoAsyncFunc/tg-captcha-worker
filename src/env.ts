import type { ChatCoordinator } from './do/chat-coordinator';

export interface Env {
  DB: D1Database;
  CHAT_COORDINATOR: DurableObjectNamespace<ChatCoordinator>;
  ASSETS?: Fetcher;
  AI?: Ai;

  // Secrets (injected via `wrangler secret put` or `.dev.vars`)
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  TURNSTILE_SECRET_KEY: string;
  ADMIN_PATH?: string;

  // Public vars
  BOT_USERNAME: string;
  ADMIN_IDS: string;
  LOG_CHANNEL_ID?: string;
  PUBLIC_URL: string;
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_VERIFY_URL?: string;
  MINIAPP_INIT_DATA_TTL?: string;
  ENABLE_DOH_ASN_LOOKUP?: string;

  // Optional test override for Telegram Bot API base URL
  TELEGRAM_API_BASE?: string;
}

export interface RuntimeConfig {
  botUsername: string;
  adminIds: Set<number>;
  logChannelId: number | null;
  publicUrl: string;
  miniappUrl: string;
  turnstileSiteKey: string;
  turnstileVerifyUrl: string;
  miniappInitDataTtl: number;
  enableDohAsnLookup: boolean;
  telegramApiBase: string;
}

export function parseAdminIds(raw: string | undefined): Set<number> {
  const result = new Set<number>();
  if (!raw) return result;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const id = Number(trimmed);
    if (Number.isSafeInteger(id) && id > 0) {
      result.add(id);
    }
  }
  return result;
}

export function parseRuntimeConfig(env: Env): RuntimeConfig {
  const publicUrl = (env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const rawLogChannel = (env.LOG_CHANNEL_ID || '').trim();
  const parsedLogId = rawLogChannel ? Number(rawLogChannel) : NaN;
  const logChannelId = Number.isSafeInteger(parsedLogId) && parsedLogId !== 0 ? parsedLogId : null;

  const rawTtl = Number(env.MINIAPP_INIT_DATA_TTL ?? '86400');
  const miniappInitDataTtl = Number.isFinite(rawTtl) && rawTtl > 0 ? Math.floor(rawTtl) : 86400;

  return {
    botUsername: (env.BOT_USERNAME || '').trim().replace(/^@/, ''),
    adminIds: parseAdminIds(env.ADMIN_IDS),
    logChannelId,
    publicUrl,
    miniappUrl: `${publicUrl}/miniapp`,
    turnstileSiteKey: (env.TURNSTILE_SITE_KEY || '').trim(),
    turnstileVerifyUrl:
      (env.TURNSTILE_VERIFY_URL || '').trim() || 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    miniappInitDataTtl,
    enableDohAsnLookup: (env.ENABLE_DOH_ASN_LOOKUP ?? 'true').toLowerCase() !== 'false',
    telegramApiBase: (env.TELEGRAM_API_BASE || '').trim().replace(/\/+$/, '') || 'https://api.telegram.org',
  };
}

export function isBotAdmin(env: Env, userId: number): boolean {
  return parseAdminIds(env.ADMIN_IDS).has(userId);
}
