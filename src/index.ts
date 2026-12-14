import { Hono } from 'hono';
import { timingSafeEqualString } from './auth/miniapp';
import { ChatCoordinator } from './do/chat-coordinator';
import type { Env } from './env';
import { runScheduledMaintenance } from './handlers/cron';
import { processTelegramUpdate } from './handlers/webhook';
import { securityHeadersMiddleware } from './routes/middleware';
import { createMiniappAdminRoutes } from './routes/miniapp-admin';
import { createMiniappChatRoutes } from './routes/miniapp-chat';
import { createMiniappPageRoute } from './routes/miniapp-page';
import { createRecaptchaRoutes } from './routes/recaptcha';
import { createWebAdminRoutes } from './routes/web-admin';
import type { TgUpdate } from './telegram/types';

export { ChatCoordinator };

export function createApp(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.use('*', securityHeadersMiddleware);

  app.post('/webhook', async (c) => {
    const secret = c.env.WEBHOOK_SECRET;
    const header = c.req.header('X-Telegram-Bot-Api-Secret-Token');
    if (!secret || !header || !timingSafeEqualString(header, secret)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    let update: TgUpdate;
    try {
      update = (await c.req.json()) as TgUpdate;
    } catch {
      return c.json({ error: 'Bad Request' }, 400);
    }

    if (typeof update?.update_id !== 'number') {
      return c.json({ error: 'Invalid update' }, 400);
    }

    await processTelegramUpdate(c.env, update);
    return c.json({ ok: true });
  });

  app.route('/', createRecaptchaRoutes());
  app.route('/', createMiniappPageRoute());
  app.route('/', createMiniappChatRoutes());
  app.route('/', createMiniappAdminRoutes());
  app.route('/', createWebAdminRoutes());

  return app;
}

const app = createApp();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return app.fetch(request, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await runScheduledMaintenance(env);
  },
};
