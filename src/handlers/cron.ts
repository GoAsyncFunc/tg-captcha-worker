import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { beijingDate, beijingHHMM } from '../domain/operations';
import { parseRuntimeConfig, type Env } from '../env';
import { TelegramClient } from '../telegram/client';

/**
 * Scheduled maintenance running every 5 minutes:
 * 1. Sync quiet hours & due scheduled announcements per registered group
 * 2. Health monitor (webhook status + overdue/failed jobs) with incident/recovery notifications
 * 3. Daily report at Beijing 09:00 (01:00 UTC) + purge expired turnstile_index
 */
export async function runScheduledMaintenance(env: Env, nowMs = Date.now()): Promise<void> {
  const cfg = parseRuntimeConfig(env);
  const client = new TelegramClient(env.BOT_TOKEN, cfg.telegramApiBase);
  const repo = new Repository(env.DB);
  const groups = await repo.listRegisteredGroups();

  const currentHHMM = beijingHHMM(nowMs);
  const today = beijingDate(nowMs);

  let totalFailed = 0;
  let totalOverdue = 0;
  const incidentNotes: string[] = [];

  // 1. Per-group quiet hours, announcements, and queue health
  for (const g of groups) {
    const coordinator = getChatCoordinator(env, g.chatId);
    try {
      await coordinator.syncQuietHours(g.chatId);

      const policy = await coordinator.getGuardPolicy();
      for (const ann of policy.announcements) {
        if (!ann.enabled) continue;
        // Fire if within the current 5-minute window and not yet sent today
        if (ann.time <= currentHHMM && diffMinutes(ann.time, currentHHMM) < 5) {
          const sentKey = `ann:sent:${ann.id}:${today}`;
          const already = (await coordinator.getKv(sentKey)) as boolean | null;
          if (!already) {
            await client.sendMessage(g.chatId, ann.text, { link_preview_options: { is_disabled: true } }).catch(() => {});
            await coordinator.setKv(sentKey, true, 36 * 3600_000);
          }
        }
      }

      const diag = await coordinator.queueDiagnostics();
      totalFailed += diag.failed;
      totalOverdue += diag.overdue;
      if (diag.failed > 0 || diag.overdue > 0) {
        incidentNotes.push(`${g.title || g.chatId}: 失败 ${diag.failed}, 逾期 ${diag.overdue}`);
      }
    } catch (err) {
      console.warn('Cron group maintenance failed', { chatId: g.chatId, error: String(err) });
    }
  }

  // 2. Webhook health check
  try {
    const info = await client.getWebhookInfo();
    if (!info.url) {
      incidentNotes.push('Webhook URL 未配置');
    } else if (info.last_error_date && nowMs / 1000 - info.last_error_date < 600 && info.last_error_message) {
      incidentNotes.push(`Webhook 近期投递报错: ${info.last_error_message.slice(0, 120)}`);
    }
  } catch (err) {
    incidentNotes.push(`Telegram API 连通异常: ${String(err).slice(0, 120)}`);
  }

  // Incident / recovery alert transition (stored in global_settings)
  const prevRow = await env.DB.prepare("SELECT value FROM global_settings WHERE key = 'health:alert'")
    .first<{ value: string }>()
    .catch(() => null);
  const wasUnhealthy = prevRow?.value === 'unhealthy';
  const isUnhealthy = incidentNotes.length > 0;

  if (isUnhealthy && !wasUnhealthy) {
    await env.DB.prepare(
      `INSERT INTO global_settings (key, value, updated_at) VALUES ('health:alert', 'unhealthy', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'unhealthy', updated_at = excluded.updated_at`,
    )
      .bind(nowMs)
      .run();
    const alertText = `⚠️ Bot 健康自检异常：\n${incidentNotes.map((x) => `• ${x}`).join('\n')}`;
    for (const adminId of cfg.adminIds) {
      await client.sendMessage(adminId, alertText).catch(() => {});
    }
  } else if (!isUnhealthy && wasUnhealthy) {
    await env.DB.prepare(
      `INSERT INTO global_settings (key, value, updated_at) VALUES ('health:alert', 'healthy', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'healthy', updated_at = excluded.updated_at`,
    )
      .bind(nowMs)
      .run();
    for (const adminId of cfg.adminIds) {
      await client.sendMessage(adminId, '✅ Bot 健康自检已恢复正常。').catch(() => {});
    }
  }

  // 3. Daily report at Beijing 09:00+ (once per Beijing day) + turnstile_index cleanup
  if (currentHHMM >= '09:00') {
    const reportRow = await env.DB.prepare("SELECT value FROM global_settings WHERE key = 'daily_report:last_day'")
      .first<{ value: string }>()
      .catch(() => null);
    if (reportRow?.value !== today) {
      await repo.purgeExpiredTurnstileIndex(nowMs);
      await env.DB.prepare(
        `INSERT INTO global_settings (key, value, updated_at) VALUES ('daily_report:last_day', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
        .bind(today, nowMs)
        .run();

      const fromMs = nowMs - 24 * 3600_000;
      const lines: string[] = [`📊 群防日报 (${today} 过去 24 小时)`];
      let sumIntercepted = 0;
      let sumBanned = 0;
      let sumFed = 0;

      for (const g of groups.slice(0, 30)) {
        const coordinator = getChatCoordinator(env, g.chatId);
        const s = await coordinator.getDailySummary(fromMs, nowMs);
        sumIntercepted += s.intercepted;
        sumBanned += s.banned;
        sumFed += s.federationBanned;
        if (s.intercepted > 0 || s.banned > 0 || s.failedJobs > 0) {
          lines.push(
            `• ${g.title || g.chatId}: 拦截 ${s.intercepted} / 封禁 ${s.banned} / 联防 ${s.federationBanned} / 失败任务 ${s.failedJobs}`,
          );
        }
      }
      lines.splice(
        1,
        0,
        `总计：管理群 ${groups.length} 个｜拦截 ${sumIntercepted}｜封禁 ${sumBanned}｜联防 ${sumFed}｜失败任务 ${totalFailed}｜逾期 ${totalOverdue}`,
      );

      if (groups.length > 0) {
        const reportText = lines.join('\n').slice(0, 3900);
        for (const adminId of cfg.adminIds) {
          await client.sendMessage(adminId, reportText).catch(() => {});
        }
      }
    }
  }
}

function diffMinutes(earlierHHMM: string, laterHHMM: string): number {
  const [eh, em] = earlierHHMM.split(':').map(Number);
  const [lh, lm] = laterHHMM.split(':').map(Number);
  return (lh! * 60 + lm!) - (eh! * 60 + em!);
}
