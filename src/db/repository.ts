import { DEFAULT_POLICY, mergePolicy } from '../domain/policy';
import type {
  BlacklistRecord,
  ChallengeType,
  FailedAction,
  GroupOverrides,
  GroupPolicy,
  IpBlockRecord,
  IpRuleKind,
  RecaptchaLogAction,
  RecaptchaLogRecord,
} from '../types';

export interface PassedIpGroupRow {
  groupId: number;
  userId: number;
  lastPassedAt: number;
}

export class Repository {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async healthcheck(): Promise<boolean> {
    try {
      const row = await this.db.prepare('SELECT 1 AS ok').first<{ ok: number }>();
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  // ---- Global Defaults ----

  async getGlobalDefaults(): Promise<GroupPolicy> {
    const row = await this.db
      .prepare('SELECT value FROM global_settings WHERE key = ?')
      .bind('defaults')
      .first<{ value: string }>();
    if (!row) return { ...DEFAULT_POLICY };
    try {
      const parsed = JSON.parse(row.value) as Partial<GroupPolicy>;
      return { ...DEFAULT_POLICY, ...parsed };
    } catch {
      return { ...DEFAULT_POLICY };
    }
  }

  async saveGlobalDefaults(policy: GroupPolicy, now = Date.now()): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO global_settings (key, value, updated_at)
         VALUES ('defaults', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(JSON.stringify(policy), now)
      .run();
  }

  // ---- Group Policy Overrides ----

  async getGroupOverrides(chatId: number): Promise<GroupOverrides | null> {
    const row = await this.db
      .prepare(
        `SELECT timeout, challenge_type, failed_action, timeout_action,
                global_blacklist, ip_reputation, guest_bot_block
         FROM group_config WHERE chat_id = ?`,
      )
      .bind(chatId)
      .first<{
        timeout: number;
        challenge_type: ChallengeType;
        failed_action: FailedAction;
        timeout_action: FailedAction;
        global_blacklist: number;
        ip_reputation: number;
        guest_bot_block: number;
      }>();

    if (!row) return null;
    return {
      challenge_timeout: row.timeout,
      challenge_type: row.challenge_type,
      challenge_failed_action: row.failed_action,
      challenge_timeout_action: row.timeout_action,
      enable_global_blacklist: row.global_blacklist === 1,
      enable_ip_reputation: row.ip_reputation === 1,
      block_guest_bots: row.guest_bot_block === 1,
    };
  }

  async saveGroupOverrides(chatId: number, overrides: GroupOverrides, now = Date.now()): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO group_config (
           chat_id, timeout, challenge_type, failed_action, timeout_action,
           global_blacklist, ip_reputation, guest_bot_block, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           timeout = excluded.timeout,
           challenge_type = excluded.challenge_type,
           failed_action = excluded.failed_action,
           timeout_action = excluded.timeout_action,
           global_blacklist = excluded.global_blacklist,
           ip_reputation = excluded.ip_reputation,
           guest_bot_block = excluded.guest_bot_block,
           updated_at = excluded.updated_at`,
      )
      .bind(
        chatId,
        overrides.challenge_timeout,
        overrides.challenge_type,
        overrides.challenge_failed_action,
        overrides.challenge_timeout_action,
        overrides.enable_global_blacklist ? 1 : 0,
        overrides.enable_ip_reputation ? 1 : 0,
        overrides.block_guest_bots ? 1 : 0,
        now,
      )
      .run();
  }

  async getEffectivePolicy(chatId: number): Promise<GroupPolicy> {
    const [defaults, overrides] = await Promise.all([this.getGlobalDefaults(), this.getGroupOverrides(chatId)]);
    return mergePolicy(defaults, overrides);
  }

  // ---- Global Blacklist ----

  async getBlacklistUser(userId: number): Promise<BlacklistRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT user_id, last_attempt, attempt_count, created_at, updated_at
         FROM blacklist_user WHERE user_id = ?`,
      )
      .bind(userId)
      .first<{
        user_id: number;
        last_attempt: number;
        attempt_count: number;
        created_at: number;
        updated_at: number;
      }>();
    if (!row) return null;
    return {
      userId: row.user_id,
      lastAttempt: row.last_attempt,
      attemptCount: row.attempt_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async recordBlacklistTimeout(userId: number, now = Date.now()): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO blacklist_user (user_id, last_attempt, attempt_count, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           last_attempt = excluded.last_attempt,
           attempt_count = blacklist_user.attempt_count + 1,
           updated_at = excluded.updated_at`,
      )
      .bind(userId, now, now, now)
      .run();
  }

  async recordAutoKick(userId: number, now = Date.now()): Promise<number> {
    const row = await this.db
      .prepare(
        `INSERT INTO blacklist_user (user_id, last_attempt, attempt_count, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           last_attempt = excluded.last_attempt,
           attempt_count = blacklist_user.attempt_count + 1,
           updated_at = excluded.updated_at
         RETURNING attempt_count`,
      )
      .bind(userId, now, now, now)
      .first<{ attempt_count: number }>();
    return row?.attempt_count ?? 1;
  }

  async removeBlacklistUser(userId: number): Promise<void> {
    await this.db.prepare('DELETE FROM blacklist_user WHERE user_id = ?').bind(userId).run();
  }

  // ---- Turnstile Index ----

  async putTurnstileIndex(challengeId: string, chatId: number, userId: number, expiresAt: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO turnstile_index (challenge_id, chat_id, user_id, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(challengeId, chatId, userId, expiresAt)
      .run();
  }

  async getTurnstileIndex(challengeId: string): Promise<{ chatId: number; userId: number; expiresAt: number } | null> {
    const row = await this.db
      .prepare('SELECT chat_id, user_id, expires_at FROM turnstile_index WHERE challenge_id = ?')
      .bind(challengeId)
      .first<{ chat_id: number; user_id: number; expires_at: number }>();
    if (!row) return null;
    return { chatId: row.chat_id, userId: row.user_id, expiresAt: row.expires_at };
  }

  async deleteTurnstileIndex(challengeId: string): Promise<void> {
    await this.db.prepare('DELETE FROM turnstile_index WHERE challenge_id = ?').bind(challengeId).run();
  }

  async purgeExpiredTurnstileIndex(now = Date.now()): Promise<number> {
    const result = await this.db.prepare('DELETE FROM turnstile_index WHERE expires_at < ?').bind(now).run();
    return result.meta.changes ?? 0;
  }

  // ---- Recaptcha Logs ----

  /**
   * Inserts a recaptcha log row, deduplicated by (challenge_id, user_id, group_id, ip_addr, action).
   * Returns true if this was the first time this event occurred.
   */
  async logRecaptcha(params: {
    challengeId: string;
    userId: number;
    groupId: number;
    ipAddr: string;
    asn: number | null;
    asOrg: string | null;
    location: string | null;
    userAgent: string;
    action: RecaptchaLogAction;
    now?: number;
  }): Promise<boolean> {
    const now = params.now ?? Date.now();
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO recaptcha_log (
           group_id, user_id, challenge_id, ip_addr, asn, as_org, location,
           user_agent, action, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        params.groupId,
        params.userId,
        params.challengeId,
        params.ipAddr,
        params.asn,
        params.asOrg,
        params.location,
        params.userAgent,
        params.action,
        now,
        now,
      )
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  private mapLogRow(row: {
    id: number;
    group_id: number;
    user_id: number;
    challenge_id: string;
    ip_addr: string;
    asn: number | null;
    as_org: string | null;
    location: string | null;
    user_agent: string;
    action: RecaptchaLogAction;
    created_at: number;
    updated_at: number;
  }): RecaptchaLogRecord {
    return {
      id: row.id,
      groupId: row.group_id,
      userId: row.user_id,
      challengeId: row.challenge_id,
      ipAddr: row.ip_addr,
      asn: row.asn,
      asOrg: row.as_org,
      location: row.location,
      userAgent: row.user_agent,
      action: row.action,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async logsByChallenge(challengeId: string, limit = 50): Promise<RecaptchaLogRecord[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, group_id, user_id, challenge_id, ip_addr, asn, as_org, location,
                user_agent, action, created_at, updated_at
         FROM recaptcha_log WHERE challenge_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(challengeId, limit)
      .all<{
        id: number;
        group_id: number;
        user_id: number;
        challenge_id: string;
        ip_addr: string;
        asn: number | null;
        as_org: string | null;
        location: string | null;
        user_agent: string;
        action: RecaptchaLogAction;
        created_at: number;
        updated_at: number;
      }>();
    return results.map((r) => this.mapLogRow(r));
  }

  async logsByUser(userId: number, limit = 50): Promise<RecaptchaLogRecord[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, group_id, user_id, challenge_id, ip_addr, asn, as_org, location,
                user_agent, action, created_at, updated_at
         FROM recaptcha_log WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(userId, limit)
      .all<{
        id: number;
        group_id: number;
        user_id: number;
        challenge_id: string;
        ip_addr: string;
        asn: number | null;
        as_org: string | null;
        location: string | null;
        user_agent: string;
        action: RecaptchaLogAction;
        created_at: number;
        updated_at: number;
      }>();
    return results.map((r) => this.mapLogRow(r));
  }

  async passedUsersByIp(ipAddr: string): Promise<PassedIpGroupRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT group_id, user_id, MAX(created_at) AS last_passed_at
         FROM recaptcha_log
         WHERE ip_addr = ? AND action = 'Passed'
         GROUP BY group_id, user_id
         ORDER BY last_passed_at DESC`,
      )
      .bind(ipAddr)
      .all<{ group_id: number; user_id: number; last_passed_at: number }>();
    return results.map((r) => ({
      groupId: r.group_id,
      userId: r.user_id,
      lastPassedAt: r.last_passed_at,
    }));
  }

  async passedUserIdsByIpAndGroup(ipAddr: string, groupId: number): Promise<number[]> {
    const { results } = await this.db
      .prepare(
        `SELECT DISTINCT user_id
         FROM recaptcha_log
         WHERE ip_addr = ? AND group_id = ? AND action = 'Passed'
         ORDER BY user_id ASC`,
      )
      .bind(ipAddr, groupId)
      .all<{ user_id: number }>();
    return results.map((r) => r.user_id);
  }

  // ---- IP Block Rules ----

  private mapRuleRow(row: {
    id: number;
    kind: IpRuleKind;
    value: string;
    note: string;
    created_by: number | null;
    created_at: number;
    hits: number;
    last_hit_at: number | null;
  }): IpBlockRecord {
    return {
      id: row.id,
      kind: row.kind,
      value: row.value,
      note: row.note,
      createdBy: row.created_by,
      createdAt: row.created_at,
      hits: row.hits,
      lastHitAt: row.last_hit_at,
    };
  }

  async listAllIpBlockRules(): Promise<IpBlockRecord[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, kind, value, note, created_by, created_at, hits, last_hit_at
         FROM ip_block_rule ORDER BY id DESC`,
      )
      .all<{
        id: number;
        kind: IpRuleKind;
        value: string;
        note: string;
        created_by: number | null;
        created_at: number;
        hits: number;
        last_hit_at: number | null;
      }>();
    return results.map((r) => this.mapRuleRow(r));
  }

  async listIpBlockRulesPage(
    offset: number,
    limit: number,
    search?: string,
  ): Promise<{ rules: IpBlockRecord[]; total: number }> {
    const term = search?.trim();
    if (term) {
      const normalized = term.toLowerCase().startsWith('as') ? term.slice(2) : term;
      const like = `%${term}%`;
      const likeAsn = `%${normalized}%`;
      const [countRow, rows] = await Promise.all([
        this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM ip_block_rule
             WHERE value LIKE ? OR note LIKE ? OR (kind = 'asn' AND value LIKE ?)`,
          )
          .bind(like, like, likeAsn)
          .first<{ cnt: number }>(),
        this.db
          .prepare(
            `SELECT id, kind, value, note, created_by, created_at, hits, last_hit_at
             FROM ip_block_rule
             WHERE value LIKE ? OR note LIKE ? OR (kind = 'asn' AND value LIKE ?)
             ORDER BY id DESC LIMIT ? OFFSET ?`,
          )
          .bind(like, like, likeAsn, limit, offset)
          .all<{
            id: number;
            kind: IpRuleKind;
            value: string;
            note: string;
            created_by: number | null;
            created_at: number;
            hits: number;
            last_hit_at: number | null;
          }>(),
      ]);
      return {
        rules: rows.results.map((r) => this.mapRuleRow(r)),
        total: countRow?.cnt ?? 0,
      };
    }

    const [countRow, rows] = await Promise.all([
      this.db.prepare('SELECT COUNT(*) AS cnt FROM ip_block_rule').first<{ cnt: number }>(),
      this.db
        .prepare(
          `SELECT id, kind, value, note, created_by, created_at, hits, last_hit_at
           FROM ip_block_rule ORDER BY id DESC LIMIT ? OFFSET ?`,
        )
        .bind(limit, offset)
        .all<{
          id: number;
          kind: IpRuleKind;
          value: string;
          note: string;
          created_by: number | null;
          created_at: number;
          hits: number;
          last_hit_at: number | null;
        }>(),
    ]);
    return {
      rules: rows.results.map((r) => this.mapRuleRow(r)),
      total: countRow?.cnt ?? 0,
    };
  }

  async addIpBlockRule(
    kind: IpRuleKind,
    value: string,
    note: string,
    createdBy: number | null,
    now = Date.now(),
  ): Promise<IpBlockRecord | null> {
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO ip_block_rule (kind, value, note, created_by, created_at, hits, last_hit_at)
         VALUES (?, ?, ?, ?, ?, 0, NULL)
         RETURNING id, kind, value, note, created_by, created_at, hits, last_hit_at`,
      )
      .bind(kind, value, note, createdBy, now)
      .first<{
        id: number;
        kind: IpRuleKind;
        value: string;
        note: string;
        created_by: number | null;
        created_at: number;
        hits: number;
        last_hit_at: number | null;
      }>();
    return res ? this.mapRuleRow(res) : null;
  }

  async deleteIpBlockRule(ruleId: number): Promise<IpBlockRecord | null> {
    const row = await this.db
      .prepare(
        `DELETE FROM ip_block_rule WHERE id = ?
         RETURNING id, kind, value, note, created_by, created_at, hits, last_hit_at`,
      )
      .bind(ruleId)
      .first<{
        id: number;
        kind: IpRuleKind;
        value: string;
        note: string;
        created_by: number | null;
        created_at: number;
        hits: number;
        last_hit_at: number | null;
      }>();
    return row ? this.mapRuleRow(row) : null;
  }

  async recordIpBlockHit(ruleId: number, now = Date.now()): Promise<void> {
    await this.db
      .prepare('UPDATE ip_block_rule SET hits = hits + 1, last_hit_at = ? WHERE id = ?')
      .bind(now, ruleId)
      .run();
  }
}
