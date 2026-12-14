import { DurableObject } from 'cloudflare:workers';
import { Repository } from '../db/repository';
import { DEFAULT_KEYWORDS, normalizeDomain, validateKeyword } from '../domain/filters';
import { DEFAULT_GUARD_POLICY, type GuardPolicy } from '../domain/guard-policy';
import { formatTemplate, MESSAGES } from '../domain/messages';
import { beijingHHMM, explainTelegramFailure, isQuietActive } from '../domain/operations';
import { parseRuntimeConfig, type Env } from '../env';
import { sendAuditLog } from '../services/audit';
import { applyFailedAction } from '../services/permissions';
import { RESTRICTED_PERMISSIONS, TelegramApiError, TelegramClient } from '../telegram/client';
import type { TgChatPermissions, TgUser } from '../telegram/types';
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

export interface JobStep {
  method: string;
  params: Record<string, unknown>;
  optional?: boolean;
  done?: boolean;
  skipped?: boolean;
  error?: string;
  federationCaseId?: string;
  federationUndo?: boolean;
}

export interface JobPlan {
  steps: JobStep[];
  log?: {
    userId: number;
    action: string;
    score?: number;
    reasons?: string[];
    summary?: string;
  };
}

export interface JobRecord {
  id: string;
  plan: JobPlan;
  status: 'pending' | 'retrying' | 'done' | 'failed' | 'ignored';
  attempts: number;
  dueAt: number;
  lastError: string | null;
  advice?: { summary: string; advice: string };
  createdAt: number;
}

export interface ModerationLogEntry {
  id: number;
  ts: number;
  userId: number;
  action: string;
  outcome: string;
  score: number;
  reasons: string[];
  summary: string;
}

export interface RuleTrialRecord {
  id: number;
  kind: 'keyword' | 'domain';
  value: string;
  hits: number;
  examples: Array<{ ts: number; userId: number; text: string }>;
  createdAt: number;
}

export interface RaidState {
  active: boolean;
  until: number;
  reason: string;
}

export interface DailyChatSummary {
  intercepted: number;
  banned: number;
  federationBanned: number;
  failedJobs: number;
  pendingJobs: number;
  ocrUsed: number;
  aiUsed: number;
  joins: number;
  leaves: number;
}

const UPDATE_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TASK_ATTEMPTS = 3;
const MAX_JOB_ATTEMPTS = 6;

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

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS group_keywords (
        word TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_domains (
        domain TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('allow', 'deny')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (domain, kind)
      );

      CREATE TABLE IF NOT EXISTS member_warnings (
        user_id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        last_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS member_whitelist (
        user_id INTEGER PRIMARY KEY,
        added_by INTEGER,
        added_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS member_profiles (
        user_id INTEGER PRIMARY KEY,
        username TEXT NOT NULL DEFAULT '',
        display_name TEXT NOT NULL DEFAULT '',
        joined_at INTEGER,
        verified_at INTEGER,
        last_seen INTEGER NOT NULL,
        ban_action TEXT,
        ban_case_id TEXT
      );
      CREATE INDEX IF NOT EXISTS ix_member_username ON member_profiles (username);

      CREATE TABLE IF NOT EXISTS recent_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        text_norm TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_recent_user_time ON recent_messages (user_id, created_at);
      CREATE INDEX IF NOT EXISTS ix_recent_fp_time ON recent_messages (fingerprint, created_at);

      CREATE TABLE IF NOT EXISTS moderation_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        action TEXT NOT NULL,
        outcome TEXT NOT NULL,
        score INTEGER NOT NULL DEFAULT 0,
        reasons_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS ix_mod_logs_ts ON moderation_logs (ts DESC);

      CREATE TABLE IF NOT EXISTS rule_trials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK (kind IN ('keyword', 'domain')),
        value TEXT NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0,
        examples_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        UNIQUE (kind, value)
      );

      CREATE TABLE IF NOT EXISTS invite_stats (
        link_hash TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        joins INTEGER NOT NULL DEFAULT 0,
        fails INTEGER NOT NULL DEFAULT 0,
        last_used INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        plan_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        due_at INTEGER NOT NULL,
        last_error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_jobs_status_due ON jobs (status, due_at);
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
    const jRow = this.sql
      .exec<{ next_ts: number | null }>(
        "SELECT MIN(due_at) AS next_ts FROM jobs WHERE status IN ('pending', 'retrying')",
      )
      .toArray()[0];

    const raid = this.readKvSync<RaidState>('raid:state');
    const raidUntil = raid?.active && raid.until > Date.now() ? raid.until : null;

    const candidates = [pRow?.next_ts ?? null, tRow?.next_ts ?? null, jRow?.next_ts ?? null, raidUntil].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v),
    );
    if (candidates.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const nextTs = Math.min(...candidates);
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, nextTs));
  }

  // ---- Generic KV & Quotas ----

  private readKvSync<T>(key: string): T | null {
    const row = this.sql
      .exec<{ value: string; expires_at: number | null }>('SELECT value, expires_at FROM kv_state WHERE key = ?', key)
      .toArray()[0];
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at <= Date.now()) {
      this.sql.exec('DELETE FROM kv_state WHERE key = ?', key);
      return null;
    }
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  async getKv(key: string): Promise<unknown> {
    return this.readKvSync<unknown>(key);
  }

  async setKv(key: string, value: unknown, ttlMs?: number): Promise<void> {
    const expiresAt = ttlMs && ttlMs > 0 ? Date.now() + ttlMs : null;
    this.sql.exec(
      `INSERT INTO kv_state (key, value, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      key,
      JSON.stringify(value),
      expiresAt,
    );
  }

  async deleteKv(key: string): Promise<void> {
    this.sql.exec('DELETE FROM kv_state WHERE key = ?', key);
  }

  async consumeHourlyQuota(
    bucket: string,
    limit: number,
  ): Promise<{ allowed: boolean; used: number; remaining: number; resetAt: number }> {
    const now = Date.now();
    const key = `quota:${bucket}`;
    let state = this.readKvSync<{ used: number; resetAt: number }>(key);
    if (!state || state.resetAt <= now) {
      state = { used: 0, resetAt: now + 3600_000 };
    }
    if (state.used >= limit) {
      return { allowed: false, used: state.used, remaining: 0, resetAt: state.resetAt };
    }
    state.used += 1;
    await this.setKv(key, state, state.resetAt - now);
    return {
      allowed: true,
      used: state.used,
      remaining: Math.max(0, limit - state.used),
      resetAt: state.resetAt,
    };
  }

  // ---- Guard Policy ----

  async getGuardPolicy(): Promise<GuardPolicy> {
    const saved = this.readKvSync<Partial<GuardPolicy>>('guard:policy');
    if (!saved) return { ...DEFAULT_GUARD_POLICY };
    return {
      ...DEFAULT_GUARD_POLICY,
      ...saved,
      content_locks: { ...DEFAULT_GUARD_POLICY.content_locks, ...(saved.content_locks ?? {}) },
      welcome_buttons: saved.welcome_buttons ?? [],
      announcements: saved.announcements ?? [],
    };
  }

  async saveGuardPolicy(policy: GuardPolicy): Promise<void> {
    await this.setKv('guard:policy', policy);
  }

  // ---- Keywords & Domains ----

  private ensureKeywordsInitialized(): void {
    const initialized = this.readKvSync<boolean>('keywords:initialized');
    if (initialized) return;
    const now = Date.now();
    for (const w of DEFAULT_KEYWORDS) {
      this.sql.exec('INSERT OR IGNORE INTO group_keywords (word, created_at) VALUES (?, ?)', w, now);
    }
    this.sql.exec(
      `INSERT INTO kv_state (key, value, expires_at) VALUES ('keywords:initialized', 'true', NULL)
       ON CONFLICT(key) DO UPDATE SET value = 'true'`,
    );
  }

  async listKeywords(): Promise<string[]> {
    this.ensureKeywordsInitialized();
    return this.sql
      .exec<{ word: string }>('SELECT word FROM group_keywords ORDER BY word ASC')
      .toArray()
      .map((r) => r.word);
  }

  async addKeyword(raw: string): Promise<{ added: boolean; word: string }> {
    this.ensureKeywordsInitialized();
    const word = validateKeyword(raw);
    const existing = this.sql
      .exec<{ word: string }>('SELECT word FROM group_keywords WHERE word = ?', word)
      .toArray();
    if (existing.length > 0) return { added: false, word };
    this.sql.exec('INSERT INTO group_keywords (word, created_at) VALUES (?, ?)', word, Date.now());
    return { added: true, word };
  }

  async removeKeyword(raw: string): Promise<boolean> {
    this.ensureKeywordsInitialized();
    const word = validateKeyword(raw);
    const before = this.sql
      .exec<{ word: string }>('SELECT word FROM group_keywords WHERE word = ?', word)
      .toArray();
    if (before.length === 0) return false;
    this.sql.exec('DELETE FROM group_keywords WHERE word = ?', word);
    return true;
  }

  async setKeywords(words: string[]): Promise<string[]> {
    this.sql.exec('DELETE FROM group_keywords');
    const now = Date.now();
    const normalized: string[] = [];
    for (const raw of words.slice(0, 500)) {
      try {
        const w = validateKeyword(raw);
        this.sql.exec('INSERT OR IGNORE INTO group_keywords (word, created_at) VALUES (?, ?)', w, now);
        normalized.push(w);
      } catch {
        // skip invalid entries
      }
    }
    await this.setKv('keywords:initialized', true);
    return this.listKeywords();
  }

  async listDomains(): Promise<{ allowlist: string[]; denylist: string[] }> {
    const rows = this.sql
      .exec<{ domain: string; kind: 'allow' | 'deny' }>('SELECT domain, kind FROM group_domains ORDER BY domain ASC')
      .toArray();
    return {
      allowlist: rows.filter((r) => r.kind === 'allow').map((r) => r.domain),
      denylist: rows.filter((r) => r.kind === 'deny').map((r) => r.domain),
    };
  }

  async setDomains(allowlist: string[], denylist: string[]): Promise<{ allowlist: string[]; denylist: string[] }> {
    this.sql.exec('DELETE FROM group_domains');
    const now = Date.now();
    for (const d of allowlist.slice(0, 200)) {
      try {
        this.sql.exec(
          "INSERT OR IGNORE INTO group_domains (domain, kind, created_at) VALUES (?, 'allow', ?)",
          normalizeDomain(d),
          now,
        );
      } catch {
        // skip
      }
    }
    for (const d of denylist.slice(0, 200)) {
      try {
        this.sql.exec(
          "INSERT OR IGNORE INTO group_domains (domain, kind, created_at) VALUES (?, 'deny', ?)",
          normalizeDomain(d),
          now,
        );
      } catch {
        // skip
      }
    }
    return this.listDomains();
  }

  // ---- Warnings, Whitelist & Member Profiles ----

  async getWarnings(userId: number): Promise<number> {
    const row = this.sql
      .exec<{ count: number; last_at: number }>('SELECT count, last_at FROM member_warnings WHERE user_id = ?', userId)
      .toArray()[0];
    if (!row) return 0;
    if (Date.now() - row.last_at > DAY_MS) {
      this.sql.exec('DELETE FROM member_warnings WHERE user_id = ?', userId);
      return 0;
    }
    return row.count;
  }

  async incrementWarning(userId: number): Promise<number> {
    const cur = await this.getWarnings(userId);
    const next = cur + 1;
    this.sql.exec(
      `INSERT INTO member_warnings (user_id, count, last_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET count = excluded.count, last_at = excluded.last_at`,
      userId,
      next,
      Date.now(),
    );
    return next;
  }

  async clearWarnings(userId: number): Promise<void> {
    this.sql.exec('DELETE FROM member_warnings WHERE user_id = ?', userId);
    this.sql.exec('DELETE FROM recent_messages WHERE user_id = ?', userId);
  }

  async isWhitelisted(userId: number): Promise<boolean> {
    const rows = this.sql
      .exec<{ user_id: number }>('SELECT user_id FROM member_whitelist WHERE user_id = ?', userId)
      .toArray();
    return rows.length > 0;
  }

  async setWhitelist(userId: number, allowed: boolean, actorId: number | null = null): Promise<void> {
    if (allowed) {
      this.sql.exec(
        `INSERT INTO member_whitelist (user_id, added_by, added_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET added_by = excluded.added_by, added_at = excluded.added_at`,
        userId,
        actorId,
        Date.now(),
      );
    } else {
      this.sql.exec('DELETE FROM member_whitelist WHERE user_id = ?', userId);
    }
  }

  async listWhitelist(): Promise<number[]> {
    return this.sql
      .exec<{ user_id: number }>('SELECT user_id FROM member_whitelist ORDER BY added_at DESC LIMIT 500')
      .toArray()
      .map((r) => r.user_id);
  }

  async rememberMember(user: Pick<TgUser, 'id' | 'username' | 'first_name' | 'last_name'>): Promise<void> {
    if (!Number.isSafeInteger(user.id) || user.id <= 0) return;
    const uname = (user.username ?? '').toLowerCase();
    const dname = [user.first_name, user.last_name].filter(Boolean).join(' ').slice(0, 120);
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO member_profiles (user_id, username, display_name, joined_at, verified_at, last_seen)
       VALUES (?, ?, ?, NULL, NULL, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         username = CASE WHEN excluded.username != '' THEN excluded.username ELSE member_profiles.username END,
         display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE member_profiles.display_name END,
         last_seen = excluded.last_seen`,
      user.id,
      uname,
      dname,
      now,
    );
  }

  async markMemberVerified(userId: number): Promise<void> {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO member_profiles (user_id, username, display_name, joined_at, verified_at, last_seen)
       VALUES (?, '', '', ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET verified_at = excluded.verified_at, last_seen = excluded.last_seen`,
      userId,
      now,
      now,
      now,
    );
  }

  async getMemberVerifiedAt(userId: number): Promise<number | null> {
    const row = this.sql
      .exec<{ verified_at: number | null; joined_at: number | null }>(
        'SELECT verified_at, joined_at FROM member_profiles WHERE user_id = ?',
        userId,
      )
      .toArray()[0];
    return row?.verified_at ?? row?.joined_at ?? null;
  }

  async recordMemberBan(userId: number, action: string, caseId: string | null = null): Promise<void> {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO member_profiles (user_id, username, display_name, last_seen, ban_action, ban_case_id)
       VALUES (?, '', '', ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET ban_action = excluded.ban_action, ban_case_id = excluded.ban_case_id, last_seen = excluded.last_seen`,
      userId,
      now,
      action,
      caseId,
    );
  }

  async clearMemberBan(userId: number): Promise<void> {
    this.sql.exec('UPDATE member_profiles SET ban_action = NULL, ban_case_id = NULL WHERE user_id = ?', userId);
  }

  async getMemberBan(userId: number): Promise<{ action: string; caseId: string | null } | null> {
    const row = this.sql
      .exec<{ ban_action: string | null; ban_case_id: string | null }>(
        'SELECT ban_action, ban_case_id FROM member_profiles WHERE user_id = ?',
        userId,
      )
      .toArray()[0];
    if (!row?.ban_action) return null;
    return { action: row.ban_action, caseId: row.ban_case_id };
  }

  async findMemberByUsername(username: string): Promise<{ userId: number; username: string; displayName: string } | null> {
    const clean = username.trim().replace(/^@/, '').toLowerCase();
    if (!clean) return null;
    const row = this.sql
      .exec<{ user_id: number; username: string; display_name: string }>(
        'SELECT user_id, username, display_name FROM member_profiles WHERE username = ? LIMIT 1',
        clean,
      )
      .toArray()[0];
    return row ? { userId: row.user_id, username: row.username, displayName: row.display_name } : null;
  }

  // ---- Flood, Segmented Ads & Cross-Account Fingerprints ----

  async recordAndInspectMessage(
    userId: number,
    textNorm: string,
    fingerprint: string,
  ): Promise<{
    recentCount60s: number;
    repeatCount60s: number;
    segmentedText: string;
    crossAccountRepeat: boolean;
  }> {
    const now = Date.now();
    // Retain 5 minutes of rolling message history
    this.sql.exec('DELETE FROM recent_messages WHERE created_at < ?', now - 5 * 60_000);
    this.sql.exec(
      'INSERT INTO recent_messages (user_id, text_norm, fingerprint, created_at) VALUES (?, ?, ?, ?)',
      userId,
      textNorm.slice(0, 400),
      fingerprint.slice(0, 400),
      now,
    );

    const last60s = this.sql
      .exec<{ text_norm: string }>(
        'SELECT text_norm FROM recent_messages WHERE user_id = ? AND created_at >= ?',
        userId,
        now - 60_000,
      )
      .toArray();
    const recentCount60s = last60s.length;
    const repeatCount60s = textNorm
      ? last60s.filter((r) => r.text_norm === textNorm.slice(0, 400)).length
      : 0;

    // Last 5 messages by same user within 3 minutes for segmented ad detection
    const last3m = this.sql
      .exec<{ text_norm: string }>(
        'SELECT text_norm FROM recent_messages WHERE user_id = ? AND created_at >= ? ORDER BY id DESC LIMIT 5',
        userId,
        now - 3 * 60_000,
      )
      .toArray()
      .reverse();
    const segmentedText = last3m
      .map((r) => r.text_norm)
      .filter(Boolean)
      .join(' ');

    // Cross-account same fingerprint in last 5 minutes (requires >= 12 chars)
    let crossAccountRepeat = false;
    if ([...fingerprint].length >= 12) {
      const others = this.sql
        .exec<{ user_id: number }>(
          'SELECT DISTINCT user_id FROM recent_messages WHERE fingerprint = ? AND user_id != ? AND created_at >= ? LIMIT 1',
          fingerprint.slice(0, 400),
          userId,
          now - 5 * 60_000,
        )
        .toArray();
      crossAccountRepeat = others.length > 0;
    }

    return { recentCount60s, repeatCount60s, segmentedText, crossAccountRepeat };
  }

  // ---- Moderation Logs & Counters ----

  async addModerationLog(entry: {
    userId: number;
    action: string;
    outcome: string;
    score?: number;
    reasons?: string[];
    summary?: string;
    ts?: number;
  }): Promise<void> {
    const now = entry.ts ?? Date.now();
    this.sql.exec('DELETE FROM moderation_logs WHERE ts < ?', now - 30 * DAY_MS);
    this.sql.exec(
      `INSERT INTO moderation_logs (ts, user_id, action, outcome, score, reasons_json, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      now,
      entry.userId,
      entry.action,
      entry.outcome,
      entry.score ?? 0,
      JSON.stringify(entry.reasons ?? []),
      (entry.summary ?? '').slice(0, 300),
    );
  }

  async listModerationLogs(limit = 50, beforeId?: number): Promise<ModerationLogEntry[]> {
    const rows =
      beforeId && beforeId > 0
        ? this.sql
            .exec<{
              id: number;
              ts: number;
              user_id: number;
              action: string;
              outcome: string;
              score: number;
              reasons_json: string;
              summary: string;
            }>('SELECT * FROM moderation_logs WHERE id < ? ORDER BY id DESC LIMIT ?', beforeId, limit)
            .toArray()
        : this.sql
            .exec<{
              id: number;
              ts: number;
              user_id: number;
              action: string;
              outcome: string;
              score: number;
              reasons_json: string;
              summary: string;
            }>('SELECT * FROM moderation_logs ORDER BY id DESC LIMIT ?', limit)
            .toArray();
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      userId: r.user_id,
      action: r.action,
      outcome: r.outcome,
      score: r.score,
      reasons: JSON.parse(r.reasons_json) as string[],
      summary: r.summary,
    }));
  }

  async incrementCounter(name: string, delta = 1): Promise<void> {
    const key = `counter:${name}`;
    const cur = this.readKvSync<number>(key) ?? 0;
    await this.setKv(key, cur + delta, 35 * DAY_MS);
  }

  async getDailySummary(fromMs: number, toMs: number): Promise<DailyChatSummary> {
    const logs = this.sql
      .exec<{ action: string; outcome: string }>(
        'SELECT action, outcome FROM moderation_logs WHERE ts >= ? AND ts < ?',
        fromMs,
        toMs,
      )
      .toArray();

    let intercepted = 0;
    let banned = 0;
    let federationBanned = 0;
    for (const l of logs) {
      if (l.outcome === 'success') {
        if (l.action.includes('ad') || l.action.includes('spam') || l.action.includes('cas') || l.action.includes('profile')) {
          intercepted++;
        }
        if (l.action.includes('ban')) banned++;
        if (l.action === 'federation-ban') federationBanned++;
      }
    }

    const failedJobs =
      this.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM jobs WHERE status = 'failed'").toArray()[0]?.cnt ?? 0;
    const pendingJobs =
      this.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('pending', 'retrying')")
        .toArray()[0]?.cnt ?? 0;

    return {
      intercepted,
      banned,
      federationBanned,
      failedJobs,
      pendingJobs,
      ocrUsed: this.readKvSync<{ used: number }>('quota:ocr')?.used ?? 0,
      aiUsed: this.readKvSync<{ used: number }>('quota:ai')?.used ?? 0,
      joins: this.readKvSync<number>('counter:joins') ?? 0,
      leaves: this.readKvSync<number>('counter:leaves') ?? 0,
    };
  }

  // ---- Rule Dry-Run Trials ----

  async listRuleTrials(): Promise<RuleTrialRecord[]> {
    return this.sql
      .exec<{
        id: number;
        kind: 'keyword' | 'domain';
        value: string;
        hits: number;
        examples_json: string;
        created_at: number;
      }>('SELECT * FROM rule_trials ORDER BY id DESC LIMIT 100')
      .toArray()
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        value: r.value,
        hits: r.hits,
        examples: JSON.parse(r.examples_json) as Array<{ ts: number; userId: number; text: string }>,
        createdAt: r.created_at,
      }));
  }

  async addRuleTrial(kind: 'keyword' | 'domain', raw: string): Promise<RuleTrialRecord | null> {
    const value = kind === 'domain' ? normalizeDomain(raw) : validateKeyword(raw);
    const existing = this.sql
      .exec<{ id: number }>('SELECT id FROM rule_trials WHERE kind = ? AND value = ?', kind, value)
      .toArray();
    if (existing.length > 0) return null;
    this.sql.exec(
      "INSERT INTO rule_trials (kind, value, hits, examples_json, created_at) VALUES (?, ?, 0, '[]', ?)",
      kind,
      value,
      Date.now(),
    );
    const list = await this.listRuleTrials();
    return list.find((t) => t.kind === kind && t.value === value) ?? null;
  }

  async deleteRuleTrial(id: number): Promise<boolean> {
    const exists = this.sql.exec<{ id: number }>('SELECT id FROM rule_trials WHERE id = ?', id).toArray();
    if (exists.length === 0) return false;
    this.sql.exec('DELETE FROM rule_trials WHERE id = ?', id);
    return true;
  }

  async recordTrialHits(trialIds: number[], userId: number, text: string): Promise<void> {
    const now = Date.now();
    const sample = { ts: now, userId, text: text.slice(0, 160) };
    for (const id of trialIds) {
      const row = this.sql
        .exec<{ hits: number; examples_json: string }>('SELECT hits, examples_json FROM rule_trials WHERE id = ?', id)
        .toArray()[0];
      if (!row) continue;
      const examples = (JSON.parse(row.examples_json) as Array<{ ts: number; userId: number; text: string }>).slice(-19);
      examples.push(sample);
      this.sql.exec(
        'UPDATE rule_trials SET hits = ?, examples_json = ? WHERE id = ?',
        row.hits + 1,
        JSON.stringify(examples),
        id,
      );
    }
  }

  // ---- Invite Link Statistics ----

  async recordInviteJoin(linkHash: string, name: string): Promise<void> {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO invite_stats (link_hash, name, joins, fails, last_used) VALUES (?, ?, 1, 0, ?)
       ON CONFLICT(link_hash) DO UPDATE SET
         name = CASE WHEN excluded.name != '' THEN excluded.name ELSE invite_stats.name END,
         joins = invite_stats.joins + 1,
         last_used = excluded.last_used`,
      linkHash,
      name.slice(0, 100),
      now,
    );
  }

  async listInviteStats(): Promise<Array<{ linkHash: string; name: string; joins: number; fails: number; lastUsed: number }>> {
    return this.sql
      .exec<{ link_hash: string; name: string; joins: number; fails: number; last_used: number }>(
        'SELECT * FROM invite_stats ORDER BY joins DESC LIMIT 100',
      )
      .toArray()
      .map((r) => ({
        linkHash: r.link_hash,
        name: r.name,
        joins: r.joins,
        fails: r.fails,
        lastUsed: r.last_used,
      }));
  }

  // ---- Raid Emergency Mode ----

  async getRaidState(): Promise<RaidState> {
    const state = this.readKvSync<RaidState>('raid:state');
    if (!state || !state.active || state.until <= Date.now()) {
      return { active: false, until: 0, reason: '' };
    }
    return state;
  }

  async setRaidMode(active: boolean, durationMinutes = 30, reason = '管理员手动开启'): Promise<RaidState> {
    if (!active) {
      await this.deleteKv('raid:state');
      await this.syncNextAlarm();
      return { active: false, until: 0, reason: '' };
    }
    const mins = Math.max(5, Math.min(120, Math.floor(durationMinutes)));
    const state: RaidState = { active: true, until: Date.now() + mins * 60_000, reason };
    await this.setKv('raid:state', state, mins * 60_000 + 60_000);
    await this.syncNextAlarm();
    return state;
  }

  async recordRaidJoin(limit: number, durationMinutes: number): Promise<boolean> {
    const now = Date.now();
    const recent = (this.readKvSync<number[]>('raid:joins') ?? []).filter((ts) => now - ts < 60_000);
    recent.push(now);
    await this.setKv('raid:joins', recent, 120_000);
    const current = await this.getRaidState();
    if (!current.active && recent.length >= limit) {
      await this.setRaidMode(true, durationMinutes, `60 秒内入群达 ${recent.length} 人，自动启动应急防轰炸`);
      return true;
    }
    return false;
  }

  // ---- Quiet Hours ----

  async syncQuietHours(chatId: number): Promise<{ changed: boolean; active: boolean }> {
    const policy = await this.getGuardPolicy();
    const currentlyQuiet = this.readKvSync<boolean>('quiet:active') === true;
    const shouldBeQuiet =
      policy.quiet_enabled && isQuietActive(policy.quiet_start, policy.quiet_end, beijingHHMM(Date.now()));

    if (shouldBeQuiet === currentlyQuiet) {
      return { changed: false, active: currentlyQuiet };
    }

    const cfg = parseRuntimeConfig(this.env);
    const client = new TelegramClient(this.env.BOT_TOKEN, cfg.telegramApiBase);

    if (shouldBeQuiet) {
      try {
        const chat = await client.getChat(chatId);
        if (chat.permissions) {
          await this.setKv('quiet:orig_perms', chat.permissions);
        }
        await client.setChatPermissions(chatId, RESTRICTED_PERMISSIONS);
        await this.setKv('quiet:active', true);
        if (policy.quiet_notify) {
          await client
            .sendMessage(
              chatId,
              `🌙 夜间静默已开启（北京时间 ${policy.quiet_start} - ${policy.quiet_end}），普通成员暂停发言，到点自动恢复。`,
            )
            .catch(() => {});
        }
        return { changed: true, active: true };
      } catch {
        return { changed: false, active: currentlyQuiet };
      }
    } else {
      const orig = this.readKvSync<TgChatPermissions>('quiet:orig_perms') ?? {
        can_send_messages: true,
        can_send_audios: true,
        can_send_documents: true,
        can_send_photos: true,
        can_send_videos: true,
        can_send_video_notes: true,
        can_send_voice_notes: true,
        can_send_polls: true,
        can_send_other_messages: true,
        can_add_web_page_previews: true,
      };
      try {
        await client.setChatPermissions(chatId, orig);
        await this.setKv('quiet:active', false);
        await this.deleteKv('quiet:orig_perms');
        if (policy.quiet_notify) {
          const msg = await client
            .sendMessage(chatId, `☀️ 夜间静默已结束（${policy.quiet_end}），群聊已恢复正常发言。`)
            .catch(() => null);
          if (msg) {
            await this.scheduleDeleteMessage(chatId, msg.message_id, 1800, `quiet-end-notice:${msg.message_id}`);
          }
        }
        return { changed: true, active: false };
      } catch {
        return { changed: false, active: currentlyQuiet };
      }
    }
  }

  // ---- Durable Multi-Step Jobs Engine ----

  async enqueueJob(id: string, plan: JobPlan, delayMs = 200): Promise<void> {
    const now = Date.now();
    this.sql.exec(
      `INSERT OR REPLACE INTO jobs (id, plan_json, status, attempts, due_at, last_error, created_at)
       VALUES (?, ?, 'pending', 0, ?, NULL, ?)`,
      id,
      JSON.stringify(plan),
      now + Math.max(0, delayMs),
      now,
    );
    await this.syncNextAlarm();
  }

  async listJobs(limit = 50): Promise<JobRecord[]> {
    const rows = this.sql
      .exec<{
        id: string;
        plan_json: string;
        status: JobRecord['status'];
        attempts: number;
        due_at: number;
        last_error: string | null;
        created_at: number;
      }>('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?', limit)
      .toArray();
    return rows.map((r) => ({
      id: r.id,
      plan: JSON.parse(r.plan_json) as JobPlan,
      status: r.status,
      attempts: r.attempts,
      dueAt: r.due_at,
      lastError: r.last_error,
      advice: r.last_error ? explainTelegramFailure(r.last_error) : undefined,
      createdAt: r.created_at,
    }));
  }

  async retryJob(id: string): Promise<boolean> {
    const row = this.sql.exec<{ id: string }>('SELECT id FROM jobs WHERE id = ?', id).toArray()[0];
    if (!row) return false;
    this.sql.exec("UPDATE jobs SET status = 'pending', attempts = 0, due_at = ?, last_error = NULL WHERE id = ?", Date.now(), id);
    await this.syncNextAlarm();
    return true;
  }

  async ignoreJob(id: string): Promise<boolean> {
    const row = this.sql.exec<{ id: string }>('SELECT id FROM jobs WHERE id = ?', id).toArray()[0];
    if (!row) return false;
    this.sql.exec("UPDATE jobs SET status = 'ignored' WHERE id = ?", id);
    await this.syncNextAlarm();
    return true;
  }

  async queueDiagnostics(): Promise<{ pending: number; retrying: number; failed: number; overdue: number }> {
    const now = Date.now();
    const pending =
      this.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM jobs WHERE status = 'pending'").toArray()[0]?.cnt ?? 0;
    const retrying =
      this.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM jobs WHERE status = 'retrying'").toArray()[0]?.cnt ?? 0;
    const failed =
      this.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM jobs WHERE status = 'failed'").toArray()[0]?.cnt ?? 0;
    const overdue =
      this.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('pending', 'retrying') AND due_at < ?", now - 60_000)
        .toArray()[0]?.cnt ?? 0;
    return { pending, retrying, failed, overdue };
  }

  // ---- Existing CAPTCHA & Dedup RPCs (100% Backwards-Compatible) ----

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

  async claimChallengeByUser(userId: number): Promise<ChallengeSession | null> {
    const row = this.sql
      .exec<PendingRow>('SELECT * FROM pending_challenges WHERE user_id = ? LIMIT 1', userId)
      .toArray()[0];
    if (!row) return null;
    this.sql.exec('DELETE FROM pending_challenges WHERE session_key = ?', row.session_key);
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

  // ---- Alarm Execution Loop ----

  async alarm(): Promise<void> {
    const now = Date.now();
    const cfg = parseRuntimeConfig(this.env);
    const client = new TelegramClient(this.env.BOT_TOKEN, cfg.telegramApiBase);
    const repo = new Repository(this.env.DB);

    // 1. Expired raid mode cleanup
    const raid = this.readKvSync<RaidState>('raid:state');
    if (raid?.active && raid.until <= now) {
      await this.deleteKv('raid:state');
    }

    // 2. Atomically claim and process expired verification challenges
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

    // 3. Execute due scheduled_tasks (message deletions)
    const dueTasks = this.sql
      .exec<ScheduledTaskRow>('SELECT * FROM scheduled_tasks WHERE due_at <= ? ORDER BY due_at ASC LIMIT 50', now)
      .toArray();
    for (const task of dueTasks) {
      this.sql.exec('DELETE FROM scheduled_tasks WHERE id = ?', task.id);
      if (task.task_type === 'delete_message') {
        await this.runDeleteMessageTask(client, task);
      }
    }

    // 4. Execute due multi-step durable jobs
    const dueJobs = this.sql
      .exec<{
        id: string;
        plan_json: string;
        status: string;
        attempts: number;
        due_at: number;
      }>(
        "SELECT id, plan_json, status, attempts, due_at FROM jobs WHERE status IN ('pending', 'retrying') AND due_at <= ? ORDER BY due_at ASC LIMIT 25",
        now,
      )
      .toArray();
    for (const row of dueJobs) {
      await this.executeDurableJob(client, repo, row);
    }

    // Prune completed/ignored jobs older than 7 days
    this.sql.exec("DELETE FROM jobs WHERE status IN ('done', 'ignored') AND created_at < ?", now - 7 * DAY_MS);

    await this.syncNextAlarm();
  }

  private async executeDurableJob(
    client: TelegramClient,
    repo: Repository,
    row: { id: string; plan_json: string; attempts: number },
  ): Promise<void> {
    let plan: JobPlan;
    try {
      plan = JSON.parse(row.plan_json) as JobPlan;
    } catch {
      this.sql.exec("UPDATE jobs SET status = 'failed', last_error = 'Invalid plan JSON' WHERE id = ?", row.id);
      return;
    }

    let retryableError: { message: string; delayMs: number } | null = null;
    let fatalError: string | null = null;

    for (const step of plan.steps) {
      if (step.done || step.skipped) continue;

      // Cancel pending federation ban if the case was already reversed
      if (step.federationCaseId && !step.federationUndo) {
        const fedCase = await repo.getFederationCase(step.federationCaseId);
        if (fedCase?.reversed) {
          step.skipped = true;
          const chatId = Number(step.params.chat_id);
          if (Number.isSafeInteger(chatId)) {
            await repo.updateFederationCaseGroup(step.federationCaseId, chatId, { status: 'cancelled' });
          }
          continue;
        }
      }

      try {
        await client.call(step.method, step.params);
        step.done = true;
        step.error = undefined;

        const chatId = Number(step.params.chat_id);
        const userId = Number(step.params.user_id);
        if (step.method === 'banChatMember' && Number.isSafeInteger(userId)) {
          await this.recordMemberBan(userId, plan.log?.action || 'ad-ban', step.federationCaseId ?? null);
          if (step.federationCaseId && Number.isSafeInteger(chatId)) {
            await repo.updateFederationCaseGroup(step.federationCaseId, chatId, { status: 'success', owned: true });
          }
        } else if (step.method === 'unbanChatMember' && Number.isSafeInteger(userId)) {
          await this.clearMemberBan(userId);
          if (step.federationCaseId && step.federationUndo && Number.isSafeInteger(chatId)) {
            await repo.updateFederationCaseGroup(step.federationCaseId, chatId, { undoStatus: 'success' });
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        step.error = errMsg;

        if (err instanceof TelegramApiError && err.statusCode === 429) {
          retryableError = { message: errMsg, delayMs: ((err.retryAfter ?? 5) + 1) * 1000 };
          break;
        }
        if (err instanceof TelegramApiError && (err.statusCode >= 500 || err.statusCode === 408)) {
          retryableError = { message: errMsg, delayMs: Math.min(60_000, (row.attempts + 1) * 10_000) };
          break;
        }
        if (step.optional) {
          step.skipped = true;
          continue;
        }
        fatalError = errMsg;
        const chatId = Number(step.params.chat_id);
        if (step.federationCaseId && Number.isSafeInteger(chatId)) {
          if (step.federationUndo) {
            await repo.updateFederationCaseGroup(step.federationCaseId, chatId, {
              undoStatus: 'failed',
              undoError: errMsg.slice(0, 160),
            });
          } else {
            await repo.updateFederationCaseGroup(step.federationCaseId, chatId, {
              status: 'failed',
              error: errMsg.slice(0, 160),
            });
          }
        }
        break;
      }
    }

    if (retryableError && row.attempts + 1 < MAX_JOB_ATTEMPTS) {
      this.sql.exec(
        "UPDATE jobs SET plan_json = ?, status = 'retrying', attempts = ?, due_at = ?, last_error = ? WHERE id = ?",
        JSON.stringify(plan),
        row.attempts + 1,
        Date.now() + retryableError.delayMs,
        retryableError.message.slice(0, 300),
        row.id,
      );
      return;
    }

    const finalError = fatalError ?? retryableError?.message ?? null;
    const finalStatus = finalError ? 'failed' : 'done';
    this.sql.exec(
      'UPDATE jobs SET plan_json = ?, status = ?, attempts = ?, last_error = ? WHERE id = ?',
      JSON.stringify(plan),
      finalStatus,
      row.attempts + 1,
      finalError ? finalError.slice(0, 300) : null,
      row.id,
    );

    if (plan.log) {
      await this.addModerationLog({
        userId: plan.log.userId,
        action: plan.log.action,
        outcome: finalStatus === 'done' ? 'success' : 'failed',
        score: plan.log.score ?? 0,
        reasons: finalError ? [...(plan.log.reasons ?? []), finalError] : plan.log.reasons ?? [],
        summary: plan.log.summary ?? '',
      });
    }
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
      if (policy.challenge_timeout_action === 'ban') {
        await this.recordMemberBan(session.userId, 'verification-timeout-ban');
      }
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
