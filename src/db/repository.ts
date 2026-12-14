import { DEFAULT_POLICY, mergePolicy } from '../domain/policy';
import type {
  AdminAuditRecord,
  AdSampleRecord,
  AppealRecord,
  AppealStatus,
  BlacklistRecord,
  CaseVerdict,
  ChallengeType,
  FailedAction,
  FederationCaseRecord,
  FederationGroupState,
  GroupOverrides,
  GroupPolicy,
  IpBlockRecord,
  IpRuleKind,
  RecaptchaLogAction,
  RecaptchaLogRecord,
  ReviewCaseRecord,
  SampleKind,
  SampleStatus,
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

  // ---- Group Registry ----

  async registerGroup(chatId: number, title: string, now = Date.now()): Promise<void> {
    if (chatId >= 0) return;
    await this.db
      .prepare(
        `INSERT INTO group_registry (chat_id, title, last_seen)
         VALUES (?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           title = CASE WHEN excluded.title != '' THEN excluded.title ELSE group_registry.title END,
           last_seen = excluded.last_seen`,
      )
      .bind(chatId, title, now)
      .run();
  }

  async listRegisteredGroups(): Promise<Array<{ chatId: number; title: string; lastSeen: number }>> {
    const { results } = await this.db
      .prepare('SELECT chat_id, title, last_seen FROM group_registry ORDER BY last_seen DESC LIMIT 200')
      .all<{ chat_id: number; title: string; last_seen: number }>();
    return results.map((r) => ({ chatId: r.chat_id, title: r.title, lastSeen: r.last_seen }));
  }

  // ---- Global Ad Samples ----

  private mapSampleRow(row: {
    id: number;
    kind: SampleKind;
    value: string;
    label: string;
    status: SampleStatus;
    created_by: number | null;
    created_at: number;
    reviewed_at: number | null;
    hits: number;
  }): AdSampleRecord {
    return {
      id: row.id,
      kind: row.kind,
      value: row.value,
      label: row.label,
      status: row.status,
      createdBy: row.created_by,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at,
      hits: row.hits,
    };
  }

  async listAdSamples(status?: SampleStatus): Promise<AdSampleRecord[]> {
    const stmt = status
      ? this.db
          .prepare(
            `SELECT id, kind, value, label, status, created_by, created_at, reviewed_at, hits
             FROM ad_samples WHERE status = ? ORDER BY id DESC LIMIT 1000`,
          )
          .bind(status)
      : this.db.prepare(
          `SELECT id, kind, value, label, status, created_by, created_at, reviewed_at, hits
           FROM ad_samples ORDER BY id DESC LIMIT 1000`,
        );
    const { results } = await stmt.all<{
      id: number;
      kind: SampleKind;
      value: string;
      label: string;
      status: SampleStatus;
      created_by: number | null;
      created_at: number;
      reviewed_at: number | null;
      hits: number;
    }>();
    return results.map((r) => this.mapSampleRow(r));
  }

  async getAdSample(id: number): Promise<AdSampleRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT id, kind, value, label, status, created_by, created_at, reviewed_at, hits
         FROM ad_samples WHERE id = ?`,
      )
      .bind(id)
      .first<{
        id: number;
        kind: SampleKind;
        value: string;
        label: string;
        status: SampleStatus;
        created_by: number | null;
        created_at: number;
        reviewed_at: number | null;
        hits: number;
      }>();
    return row ? this.mapSampleRow(row) : null;
  }

  async addAdSample(
    kind: SampleKind,
    value: string,
    label: string,
    createdBy: number | null,
    status: SampleStatus = 'pending',
    now = Date.now(),
  ): Promise<AdSampleRecord | null> {
    const row = await this.db
      .prepare(
        `INSERT OR IGNORE INTO ad_samples (kind, value, label, status, created_by, created_at, reviewed_at, hits)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)
         RETURNING id, kind, value, label, status, created_by, created_at, reviewed_at, hits`,
      )
      .bind(kind, value, label, status, createdBy, now, status === 'active' ? now : null)
      .first<{
        id: number;
        kind: SampleKind;
        value: string;
        label: string;
        status: SampleStatus;
        created_by: number | null;
        created_at: number;
        reviewed_at: number | null;
        hits: number;
      }>();
    return row ? this.mapSampleRow(row) : null;
  }

  async updateAdSampleStatus(id: number, status: SampleStatus, now = Date.now()): Promise<AdSampleRecord | null> {
    const row = await this.db
      .prepare(
        `UPDATE ad_samples SET status = ?, reviewed_at = ?
         WHERE id = ?
         RETURNING id, kind, value, label, status, created_by, created_at, reviewed_at, hits`,
      )
      .bind(status, now, id)
      .first<{
        id: number;
        kind: SampleKind;
        value: string;
        label: string;
        status: SampleStatus;
        created_by: number | null;
        created_at: number;
        reviewed_at: number | null;
        hits: number;
      }>();
    return row ? this.mapSampleRow(row) : null;
  }

  async deleteAdSample(id: number): Promise<boolean> {
    const res = await this.db.prepare('DELETE FROM ad_samples WHERE id = ?').bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async recordAdSampleHits(ids: number[]): Promise<void> {
    for (const id of ids) {
      await this.db.prepare('UPDATE ad_samples SET hits = hits + 1 WHERE id = ?').bind(id).run();
    }
  }

  // ---- Confirmed Review Cases ----

  async listReviewCases(limit = 500): Promise<ReviewCaseRecord[]> {
    const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    const { results } = await this.db
      .prepare(
        `SELECT id, verdict, text_redacted, compact, source_chat_id, created_by, created_at
         FROM review_cases WHERE created_at >= ? ORDER BY id DESC LIMIT ?`,
      )
      .bind(cutoff, limit)
      .all<{
        id: number;
        verdict: CaseVerdict;
        text_redacted: string;
        compact: string;
        source_chat_id: number | null;
        created_by: number | null;
        created_at: number;
      }>();
    return results.map((r) => ({
      id: r.id,
      verdict: r.verdict,
      textRedacted: r.text_redacted,
      compact: r.compact,
      sourceChatId: r.source_chat_id,
      createdBy: r.created_by,
      createdAt: r.created_at,
    }));
  }

  async addReviewCase(params: {
    verdict: CaseVerdict;
    textRedacted: string;
    compact: string;
    sourceChatId: number | null;
    createdBy: number | null;
    now?: number;
  }): Promise<ReviewCaseRecord> {
    const now = params.now ?? Date.now();
    // Keep within 500-item / 90-day retention budget
    await this.db
      .prepare('DELETE FROM review_cases WHERE created_at < ?')
      .bind(now - 90 * 24 * 60 * 60 * 1000)
      .run();
    const row = await this.db
      .prepare(
        `INSERT INTO review_cases (verdict, text_redacted, compact, source_chat_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING id, verdict, text_redacted, compact, source_chat_id, created_by, created_at`,
      )
      .bind(params.verdict, params.textRedacted, params.compact, params.sourceChatId, params.createdBy, now)
      .first<{
        id: number;
        verdict: CaseVerdict;
        text_redacted: string;
        compact: string;
        source_chat_id: number | null;
        created_by: number | null;
        created_at: number;
      }>();
    // Trim excess beyond 500
    await this.db
      .prepare('DELETE FROM review_cases WHERE id NOT IN (SELECT id FROM review_cases ORDER BY id DESC LIMIT 500)')
      .run();
    return {
      id: row!.id,
      verdict: row!.verdict,
      textRedacted: row!.text_redacted,
      compact: row!.compact,
      sourceChatId: row!.source_chat_id,
      createdBy: row!.created_by,
      createdAt: row!.created_at,
    };
  }

  async deleteReviewCase(id: number): Promise<boolean> {
    const res = await this.db.prepare('DELETE FROM review_cases WHERE id = ?').bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  // ---- Cross-Group Federation ----

  async listFederationGroups(): Promise<number[]> {
    const { results } = await this.db
      .prepare('SELECT chat_id FROM federation_groups WHERE enabled = 1 ORDER BY chat_id ASC')
      .all<{ chat_id: number }>();
    return results.map((r) => r.chat_id);
  }

  async setFederationGroup(chatId: number, enabled: boolean, now = Date.now()): Promise<number[]> {
    if (enabled) {
      await this.db
        .prepare(
          `INSERT INTO federation_groups (chat_id, enabled, updated_at) VALUES (?, 1, ?)
           ON CONFLICT(chat_id) DO UPDATE SET enabled = 1, updated_at = excluded.updated_at`,
        )
        .bind(chatId, now)
        .run();
    } else {
      await this.db.prepare('DELETE FROM federation_groups WHERE chat_id = ?').bind(chatId).run();
    }
    return this.listFederationGroups();
  }

  private mapFedCase(row: {
    id: string;
    user_id: number;
    source_chat_id: number;
    sample_ids_json: string;
    reason: string;
    message_excerpt: string;
    reversed: number;
    groups_json: string;
    created_at: number;
    updated_at: number;
  }): FederationCaseRecord {
    return {
      id: row.id,
      userId: row.user_id,
      sourceChatId: row.source_chat_id,
      sampleIds: JSON.parse(row.sample_ids_json) as number[],
      reason: row.reason,
      messageExcerpt: row.message_excerpt,
      reversed: row.reversed === 1,
      groups: JSON.parse(row.groups_json) as FederationGroupState[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async createFederationCase(params: {
    id: string;
    userId: number;
    sourceChatId: number;
    targetChatIds: number[];
    sampleIds: number[];
    reason: string;
    messageExcerpt: string;
    now?: number;
  }): Promise<FederationCaseRecord> {
    const now = params.now ?? Date.now();
    const allChatIds = [...new Set([params.sourceChatId, ...params.targetChatIds])];
    const groups: FederationGroupState[] = allChatIds.map((chatId) => ({
      chatId,
      status: 'pending',
      owned: false,
    }));
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO federation_cases (
           id, user_id, source_chat_id, sample_ids_json, reason, message_excerpt,
           reversed, groups_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .bind(
        params.id,
        params.userId,
        params.sourceChatId,
        JSON.stringify(params.sampleIds),
        params.reason.slice(0, 300),
        params.messageExcerpt.slice(0, 400),
        JSON.stringify(groups),
        now,
        now,
      )
      .run();
    return {
      id: params.id,
      userId: params.userId,
      sourceChatId: params.sourceChatId,
      sampleIds: params.sampleIds,
      reason: params.reason,
      messageExcerpt: params.messageExcerpt,
      reversed: false,
      groups,
      createdAt: now,
      updatedAt: now,
    };
  }

  async getFederationCase(id: string): Promise<FederationCaseRecord | null> {
    const row = await this.db
      .prepare('SELECT * FROM federation_cases WHERE id = ?')
      .bind(id)
      .first<{
        id: string;
        user_id: number;
        source_chat_id: number;
        sample_ids_json: string;
        reason: string;
        message_excerpt: string;
        reversed: number;
        groups_json: string;
        created_at: number;
        updated_at: number;
      }>();
    return row ? this.mapFedCase(row) : null;
  }

  async listFederationCases(filters: { userId?: number; limit?: number } = {}): Promise<FederationCaseRecord[]> {
    const limit = filters.limit ?? 50;
    const stmt =
      filters.userId !== undefined
        ? this.db
            .prepare('SELECT * FROM federation_cases WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
            .bind(filters.userId, limit)
        : this.db.prepare('SELECT * FROM federation_cases ORDER BY created_at DESC LIMIT ?').bind(limit);
    const { results } = await stmt.all<{
      id: string;
      user_id: number;
      source_chat_id: number;
      sample_ids_json: string;
      reason: string;
      message_excerpt: string;
      reversed: number;
      groups_json: string;
      created_at: number;
      updated_at: number;
    }>();
    return results.map((r) => this.mapFedCase(r));
  }

  async updateFederationCaseGroup(
    caseId: string,
    chatId: number,
    patch: Partial<FederationGroupState>,
    markReversed?: boolean,
  ): Promise<FederationCaseRecord | null> {
    const existing = await this.getFederationCase(caseId);
    if (!existing) return null;
    const now = Date.now();
    const groups = existing.groups.map((g) => (g.chatId === chatId ? { ...g, ...patch } : g));
    const reversed = markReversed !== undefined ? markReversed : existing.reversed;
    await this.db
      .prepare('UPDATE federation_cases SET groups_json = ?, reversed = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(groups), reversed ? 1 : 0, now, caseId)
      .run();
    return { ...existing, groups, reversed, updatedAt: now };
  }

  async markFederationCaseReversed(caseId: string): Promise<FederationCaseRecord | null> {
    const existing = await this.getFederationCase(caseId);
    if (!existing) return null;
    const now = Date.now();
    await this.db
      .prepare('UPDATE federation_cases SET reversed = 1, updated_at = ? WHERE id = ?')
      .bind(now, caseId)
      .run();
    return { ...existing, reversed: true, updatedAt: now };
  }

  // ---- Ban Appeals ----

  async createAppeal(params: {
    id: string;
    userId: number;
    chatId: number;
    banAction: string;
    reasonText: string;
    now?: number;
  }): Promise<AppealRecord> {
    const now = params.now ?? Date.now();
    await this.db
      .prepare(
        `INSERT INTO appeals (id, user_id, chat_id, ban_action, reason_text, status, handled_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      )
      .bind(params.id, params.userId, params.chatId, params.banAction, params.reasonText.slice(0, 500), now, now)
      .run();
    return {
      id: params.id,
      userId: params.userId,
      chatId: params.chatId,
      banAction: params.banAction,
      reasonText: params.reasonText,
      status: 'pending',
      handledBy: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  async countRecentAppeals(sinceMs: number): Promise<number> {
    const row = await this.db
      .prepare('SELECT COUNT(*) AS cnt FROM appeals WHERE created_at >= ?')
      .bind(sinceMs)
      .first<{ cnt: number }>();
    return row?.cnt ?? 0;
  }

  async getAppeal(id: string): Promise<AppealRecord | null> {
    const row = await this.db.prepare('SELECT * FROM appeals WHERE id = ?').bind(id).first<{
      id: string;
      user_id: number;
      chat_id: number;
      ban_action: string;
      reason_text: string;
      status: AppealStatus;
      handled_by: number | null;
      created_at: number;
      updated_at: number;
    }>();
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      chatId: row.chat_id,
      banAction: row.ban_action,
      reasonText: row.reason_text,
      status: row.status,
      handledBy: row.handled_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async listAppeals(status?: AppealStatus, limit = 50): Promise<AppealRecord[]> {
    const stmt = status
      ? this.db
          .prepare('SELECT * FROM appeals WHERE status = ? ORDER BY created_at DESC LIMIT ?')
          .bind(status, limit)
      : this.db.prepare('SELECT * FROM appeals ORDER BY created_at DESC LIMIT ?').bind(limit);
    const { results } = await stmt.all<{
      id: string;
      user_id: number;
      chat_id: number;
      ban_action: string;
      reason_text: string;
      status: AppealStatus;
      handled_by: number | null;
      created_at: number;
      updated_at: number;
    }>();
    return results.map((row) => ({
      id: row.id,
      userId: row.user_id,
      chatId: row.chat_id,
      banAction: row.ban_action,
      reasonText: row.reason_text,
      status: row.status,
      handledBy: row.handled_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async resolveAppeal(id: string, status: 'approved' | 'rejected', handledBy: number, now = Date.now()): Promise<AppealRecord | null> {
    await this.db
      .prepare('UPDATE appeals SET status = ?, handled_by = ?, updated_at = ? WHERE id = ?')
      .bind(status, handledBy, now, id)
      .run();
    return this.getAppeal(id);
  }

  // ---- Admin Audit Log & Preview Tickets & Backups ----

  async recordAdminAudit(params: {
    actorId: number;
    operation: string;
    target: string;
    diff?: Record<string, unknown>;
    status?: string;
    now?: number;
  }): Promise<void> {
    const now = params.now ?? Date.now();
    await this.db
      .prepare('DELETE FROM admin_audit WHERE created_at < ?')
      .bind(now - 90 * 24 * 60 * 60 * 1000)
      .run();
    await this.db
      .prepare(
        `INSERT INTO admin_audit (actor_id, operation, target, diff_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(params.actorId, params.operation, params.target, JSON.stringify(params.diff ?? {}), params.status ?? 'success', now)
      .run();
  }

  async listAdminAudit(limit = 50): Promise<AdminAuditRecord[]> {
    const { results } = await this.db
      .prepare('SELECT * FROM admin_audit ORDER BY id DESC LIMIT ?')
      .bind(limit)
      .all<{
        id: number;
        actor_id: number;
        operation: string;
        target: string;
        diff_json: string;
        status: string;
        created_at: number;
      }>();
    return results.map((r) => ({
      id: r.id,
      actorId: r.actor_id,
      operation: r.operation,
      target: r.target,
      diff: JSON.parse(r.diff_json) as Record<string, unknown>,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  async createPreviewTicket(kind: string, payloadHash: string, ttlMs = 15 * 60_000): Promise<string> {
    const ticket = crypto.randomUUID();
    const now = Date.now();
    await this.db.prepare('DELETE FROM preview_tickets WHERE expires_at < ?').bind(now).run();
    await this.db
      .prepare('INSERT INTO preview_tickets (ticket, kind, payload_hash, expires_at) VALUES (?, ?, ?, ?)')
      .bind(ticket, kind, payloadHash, now + ttlMs)
      .run();
    return ticket;
  }

  async consumePreviewTicket(ticket: string, kind: string, expectedHash: string): Promise<boolean> {
    const now = Date.now();
    const row = await this.db
      .prepare('SELECT payload_hash, expires_at FROM preview_tickets WHERE ticket = ? AND kind = ?')
      .bind(ticket, kind)
      .first<{ payload_hash: string; expires_at: number }>();
    if (!row || row.expires_at < now || row.payload_hash !== expectedHash) {
      return false;
    }
    await this.db.prepare('DELETE FROM preview_tickets WHERE ticket = ?').bind(ticket).run();
    return true;
  }

  async saveBackupSnapshot(createdBy: number | null, payload: unknown, now = Date.now()): Promise<string> {
    const id = `bk_${now}_${crypto.randomUUID().slice(0, 8)}`;
    await this.db
      .prepare('DELETE FROM backup_snapshots WHERE created_at < ?')
      .bind(now - 7 * 24 * 60 * 60 * 1000)
      .run();
    await this.db
      .prepare('INSERT INTO backup_snapshots (id, created_by, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .bind(id, createdBy, JSON.stringify(payload), now)
      .run();
    return id;
  }
}
