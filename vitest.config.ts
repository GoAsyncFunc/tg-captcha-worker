import path from 'node:path';
import { defineWorkersConfig, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig(async () => {
  const migrationsPath = path.join(__dirname, 'migrations');
  const migrations = await readD1Migrations(migrationsPath);

  return {
    test: {
      poolOptions: {
        workers: {
          singleWorker: true,
          isolatedStorage: false,
          wrangler: { configPath: './wrangler.jsonc' },
          miniflare: {
            bindings: {
              TEST_MIGRATIONS: migrations,
              BOT_TOKEN: '123456:test-bot-token',
              WEBHOOK_SECRET: 'test-webhook-secret',
              TURNSTILE_SECRET_KEY: 'test-turnstile-secret',
              ADMIN_PATH: 'ops-secret-9x7k2m',
              BOT_USERNAME: 'test_captcha_bot',
              ADMIN_IDS: '999001',
              LOG_CHANNEL_ID: '-100999888777',
              PUBLIC_URL: 'https://captcha.example.com',
              TURNSTILE_SITE_KEY: 'test-site-key',
              TURNSTILE_VERIFY_URL: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
              MINIAPP_INIT_DATA_TTL: '86400',
              ENABLE_DOH_ASN_LOOKUP: 'true',
            },
          },
        },
      },
    },
  };
});
