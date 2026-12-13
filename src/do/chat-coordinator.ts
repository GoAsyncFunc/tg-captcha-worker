import { DurableObject } from 'cloudflare:workers';
import { Repository } from '../db/repository';
import { formatTemplate, MESSAGES } from '../domain/messages';
import { parseRuntimeConfig, type Env } from '../env';
import { sendAuditLog } from '../services/audit';
import { applyFailedAction } from '../services/permissions';
import { TelegramApiError, TelegramClient } from '../telegram/client';
import type { ChallengeKind, ChallengeSession } from '../types';

interface PendingRow extends Record<string, SqlStorageValue> {
  session_key: string;
  kind: string;
  chat_id: number;
  user_id: number;
  chat_title: string;
  message_id: number | null;
  answer: number | null;
  turnstile_id: string | null;
  join_request: number;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  expires_at: number;
}

interface ScheduledTaskRow extends Record<string, SqlStorageValue> {
  id: string;
  task_type: string;
  payload: string;
  due_at: number;
  attempts: number;
}

const UPDATE_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TASK_ATTEMPTS = 3;

export class ChatCoordinator extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_challenges (
        session_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        chat_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        chat_title TEXT NOT NULL,
        message_id INTEGER,
        answer INTEGER,
        turnstile_id TEXT,
        join_request INTEGER NOT NULL,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        expires_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_pending_user ON pending_challenges (chat_id, user_id);
      CREATE INDEX IF NOT EXISTS ix_pending_turnstile ON pending_challenges (turnstile_id);
      CREATE INDEX IF NOT EXISTS ix_pending_expires ON pending_challenges (expires_at);

      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id TEXT PRIMARY KEY,
        task_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS ix_scheduled_due ON scheduled_tasks (due_at);

      CREATE TABLE IF NOT EXISTS guest_bot_dedup (
        caller_id INTEGER PRIMARY KEY,
        handled_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_updates (
        update_id INTEGER PRIMARY KEY,
        seen_at INTEGER NOT NULL
      );
    `);
  }

  private mapRow(row: PendingRow): ChallengeSession {
    return {
      key: row.session_key,
      kind: row.kind as ChallengeKind,
      chatId: row.chat_id,
      userId: row.user_id,
      chatTitle: row.chat_title,
      messageId: row.message_id,
      answer: row.answer,
      turnstileId: row.turnstile_id,
      joinRequest: row.join_request === 1,
      username: row.username,
      firstName: row.first_name,
      lastName: row.last_name,
      expiresAt: row.expires_at,
    };
  }

  private async syncNextAlarm(): Promise<void> {
    const pRow = this.sql
      .exec<{ next_ts: number | null }>('SELECT MIN(expires_at) AS next_ts FROM pending_challenges')
      .toArray()[0];
    const tRow = this.sql
      .exec<{ next_ts: number | null }>('SELECT MIN(due_at) AS next_ts FROM scheduled_tasks')
      .toArray()[0];

    const candidates = [pRow?.next_ts ?? null, tRow?.next_ts ?? null].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v),
    );
    if (candidates.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const nextTs = Math.min(...candidates);
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, nextTs));
  }

  async markUpdateProcessed(updateId: number): Promise<boolean> {
    const now = Date.now();
    this.sql.exec('DELETE FROM processed_updates WHERE seen_at < ?', now - UPDATE_DEDUP_TTL_MS);
    const existing = this.sql
      .exec<{ update_id: number }>('SELECT update_id FROM processed_updates WHERE update_id = ?', updateId)
      .toArray();
    if (existing.length > 0) {
      return false;
    }
    this.sql.exec('INSERT INTO processed_updates (update_id, seen_at) VALUES (?, ?)', updateId, now);
    return true;
  }

  async registerChallenge(session: ChallengeSession): Promise<boolean> {
    const existing = this.sql
      .exec<{ session_key: string }>(
        'SELECT session_key FROM pending_challenges WHERE session_key = ? OR (chat_id = ? AND user_id = ?)',
        session.key,
        session.chatId,
        session.userId,
      )
      .toArray();
    if (existing.length > 0) {
      return false;
    }

    this.sql.exec(
      `INSERT INTO pending_challenges (
         session_key, kind, chat_id, user_id, chat_title, message_id,
         answer, turnstile_id, join_request, username, first_name, last_name, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      session.key,
      session.kind,
      session.chatId,
      session.userId,
      session.chatTitle,
      session.messageId,
      session.answer,
      session.turnstileId,
      session.joinRequest ? 1 : 0,
      session.username,
      session.firstName,
      session.lastName,
      session.expiresAt,
    );
    await this.syncNextAlarm();
    return true;
  }

  async getChallenge(key: string): Promise<ChallengeSession | null> {
    const row = this.sql
      .exec<PendingRow>('SELECT * FROM pending_challenges WHERE session_key = ?', key)
      .toArray()[0];
    return row ? this.mapRow(row) : null;
  }

  async getChallengeByTurnstileId(turnstileId: string): Promise<ChallengeSession | null> {
    const row = this.sql
      .exec<PendingRow>('SELECT * FROM pending_challenges WHERE turnstile_id = ?', turnstileId)
      .toArray()[0];
    return row ? this.mapRow(row) : null;
  }

  async findChallengeByUser(userId: number): Promise<ChallengeSession | null> {
    const row = this.sql
      .exec<PendingRow>('SELECT * FROM pending_challenges WHERE user_id = ? LIMIT 1', userId)
      .toArray()[0];
    return row ? this.mapRow(row) : null;
  }

  async containsUser(userId: number): Promise<boolean> {
    const rows = this.sql
      .exec<{ user_id: number }>('SELECT user_id FROM pending_challenges WHERE user_id = ? LIMIT 1', userId)
      .toArray();
    return rows.length > 0;
  }

  async claimChallenge(key: string): Promise<ChallengeSession | null> {
    const row = this.sql
      .exec<PendingRow>('SELECT * FROM pending_challenges WHERE session_key = ?', key)
      .toArray()[0];
    if (!row) return null;
    this.sql.exec('DELETE FROM pending_challenges WHERE session_key = ?', key);
    await this.syncNextAlarm();
    return this.mapRow(row);
  }

  async claimChallengeByTurnstileId(turnstileId: string): Promise<ChallengeSession | null> {
    const row = this.sql
      .exec<PendingRow>('SELECT * FROM pending_challenges WHERE turnstile_id = ?', turnstileId)
      .toArray()[0];
    if (!row) return null;
    this.sql.exec('DELETE FROM pending_challenges WHERE session_key = ?', row.session_key);
    await this.syncNextAlarm();
    return this.mapRow(row);
  }

  async scheduleDeleteMessage(
    chatId: number,
    messageId: number,
    delaySeconds: number,
    taskId?: string,
  ): Promise<void> {
    const id = taskId ?? `del:${chatId}:${messageId}:${crypto.randomUUID()}`;
    const dueAt = Date.now() + Math.max(1, delaySeconds) * 1000;
    this.sql.exec(
      `INSERT OR REPLACE INTO scheduled_tasks (id, task_type, payload, due_at, attempts)
       VALUES (?, 'delete_message', ?, ?, 0)`,
      id,
      JSON.stringify({ chatId, messageId }),
      dueAt,
    );
    await this.syncNextAlarm();
  }

  async claimGuestBotCaller(callerId: number, windowSeconds = 300): Promise<boolean> {
    const now = Date.now();
    this.sql.exec('DELETE FROM guest_bot_dedup WHERE handled_at < ?', now - windowSeconds * 1000);
    const existing = this.sql
      .exec<{ caller_id: number }>('SELECT caller_id FROM guest_bot_dedup WHERE caller_id = ?', callerId)
      .toArray();
    if (existing.length > 0) {
      return false;
    }
    this.sql.exec('INSERT INTO guest_bot_dedup (caller_id, handled_at) VALUES (?, ?)', callerId, now);
    return true;
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const cfg = parseRuntimeConfig(this.env);
    const client = new TelegramClient(this.env.BOT_TOKEN, cfg.telegramApiBase);
    const repo = new Repository(this.env.DB);

    // 1. Atomically pop all expired challenges first so concurrent callbacks cannot double-claim
    const expiredRows = this.sql
      .exec<PendingRow>('SELECT * FROM pending_challenges WHERE expires_at <= ?', now)
      .toArray();
    if (expiredRows.length > 0) {
      this.sql.exec('DELETE FROM pending_challenges WHERE expires_at <= ?', now);
    }

    for (const row of expiredRows) {
      const session = this.mapRow(row);
      try {
        await this.handleChallengeTimeout(client, repo, session);
      } catch (err) {
        console.error('handleChallengeTimeout failed', { sessionKey: session.key, error: String(err) });
      }
    }

    // 2. Execute due scheduled tasks (delayed message deletions)
    const dueTasks = this.sql
      .exec<ScheduledTaskRow>('SELECT * FROM scheduled_tasks WHERE due_at <= ? ORDER BY due_at ASC LIMIT 50', now)
      .toArray();

    for (const task of dueTasks) {
      this.sql.exec('DELETE FROM scheduled_tasks WHERE id = ?', task.id);
      if (task.task_type === 'delete_message') {
        await this.runDeleteMessageTask(client, task);
      }
    }

    await this.syncNextAlarm();
  }

  private async handleChallengeTimeout(
    client: TelegramClient,
    repo: Repository,
    session: ChallengeSession,
  ): Promise<void> {
    if (session.turnstileId) {
      await repo.deleteTurnstileIndex(session.turnstileId).catch(() => {});
    }
    if (session.kind === 'auto_kick') {
      return;
    }

    const policy = await repo.getEffectivePolicy(session.chatId);

    if (session.joinRequest) {
      try {
        await client.declineChatJoinRequest(session.chatId, session.userId);
      } catch (err) {
        console.warn('declineChatJoinRequest on timeout failed', {
          chatId: session.chatId,
          userId: session.userId,
          error: String(err),
        });
      }
      if (session.messageId !== null) {
        try {
          await client.editMessageText(session.userId, session.messageId, '验证已超时，请重新加群尝试');
        } catch {
          // User may have deleted chat or blocked bot
        }
      }
    } else {
      if (session.messageId !== null) {
        try {
          await client.editMessageText(session.chatId, session.messageId, MESSAGES.challenge_failed);
        } catch {
          // Ignore if message was already deleted
        }
      }
      await applyFailedAction(client, session.chatId, session.userId, policy.challenge_timeout_action);
      if (policy.delete_failed_challenge && session.messageId !== null) {
        await this.scheduleDeleteMessage(
          session.chatId,
          session.messageId,
          policy.delete_failed_challenge_interval,
          `delete-timeout:${session.key}`,
        );
      }
      if (policy.enable_global_blacklist) {
        await repo.recordBlacklistTimeout(session.userId, Date.now());
      }
    }

    await sendAuditLog(
      this.env,
      client,
      formatTemplate(MESSAGES.failed_timeout, {
        targetuserid: session.userId,
        targetusername: session.username || '未设置',
        targetfirstname: session.firstName || '未知',
        targetlastname: session.lastName || '未设置',
        groupid: session.chatId,
        grouptitle: session.chatTitle,
      }),
    );
  }

  private async runDeleteMessageTask(client: TelegramClient, task: ScheduledTaskRow): Promise<void> {
    let payload: { chatId: number; messageId: number };
    try {
      payload = JSON.parse(task.payload) as { chatId: number; messageId: number };
    } catch {
      return;
    }

    try {
      await client.deleteMessage(payload.chatId, payload.messageId);
    } catch (err) {
      if (err instanceof TelegramApiError) {
        const desc = err.description.toLowerCase();
        // Permanent errors: already deleted, no rights, chat gone
        if (
          err.isPermissionError ||
          err.isChatUnavailable ||
          desc.includes('message to delete not found') ||
          desc.includes('message_id_invalid')
        ) {
          return;
        }
      }
      const nextAttempt = task.attempts + 1;
      if (nextAttempt < MAX_TASK_ATTEMPTS) {
        const backoffMs = nextAttempt * 15_000;
        this.sql.exec(
          `INSERT OR REPLACE INTO scheduled_tasks (id, task_type, payload, due_at, attempts)
           VALUES (?, ?, ?, ?, ?)`,
          task.id,
          task.task_type,
          task.payload,
          Date.now() + backoffMs,
          nextAttempt,
        );
      }
    }
  }
}

export function getChatCoordinator(env: Env, chatId: number): DurableObjectStub<ChatCoordinator> {
  return env.CHAT_COORDINATOR.get(env.CHAT_COORDINATOR.idFromName(`chat:${chatId}`));
}
