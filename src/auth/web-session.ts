import { sha256Hex } from '../domain/operations';
import { isBotAdmin, type Env } from '../env';
import type { WebAppUser } from './miniapp';

export const WEB_SESSION_COOKIE = '__Host-admin_session';
export const LOGIN_TOKEN_TTL_MS = 5 * 60_000; // 5 minutes
export const WEB_SESSION_TTL_MS = 12 * 60 * 60_000; // 12 hours

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9_-]{6,64}$/;

/**
 * Normalizes custom ADMIN_PATH secret to "/<segment>".
 * Returns null if unset or unsafe (disabling the Web Admin completely -> 404).
 */
export function normalizeAdminPath(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!SAFE_SEGMENT_RE.test(cleaned)) return null;
  // Disallow predictable paths even if accidentally configured
  if (['admin', 'login', 'dashboard', 'console', 'panel', 'miniapp', 'webhook', 'recaptcha'].includes(cleaned.toLowerCase())) {
    return null;
  }
  return `/${cleaned}`;
}

function randomHex(bytesLen = 32): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function issueWebLoginToken(
  db: D1Database,
  userId: number,
  now = Date.now(),
): Promise<{ token: string; sessionId: string; expiresAt: number }> {
  const token = randomHex(24);
  const tokenHash = await sha256Hex(token);
  const sessionId = `ws_${now}_${randomHex(6)}`;
  const expiresAt = now + LOGIN_TOKEN_TTL_MS;

  // Opportunistic cleanup of old tokens/sessions
  await db.prepare('DELETE FROM web_login_tokens WHERE expires_at < ?').bind(now - 3600_000).run();
  await db.prepare('DELETE FROM web_sessions WHERE expires_at < ?').bind(now - 3600_000).run();

  await db
    .prepare(
      `INSERT INTO web_login_tokens (token_hash, session_id, user_id, expires_at, used_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
    )
    .bind(tokenHash, sessionId, userId, expiresAt, now)
    .run();

  return { token, sessionId, expiresAt };
}

export async function redeemWebLoginToken(
  db: D1Database,
  rawToken: string,
  now = Date.now(),
): Promise<{ sessionId: string; cookieValue: string; userId: number; maxAgeSeconds: number } | null> {
  const trimmed = rawToken.trim();
  if (!/^[0-9a-f]{48}$/.test(trimmed)) return null;
  const tokenHash = await sha256Hex(trimmed);

  // Atomically mark unused, unrevoked, unexpired token as used
  const claimed = await db
    .prepare(
      `UPDATE web_login_tokens
       SET used_at = ?
       WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
       RETURNING session_id, user_id`,
    )
    .bind(now, tokenHash, now)
    .first<{ session_id: string; user_id: number }>();

  if (!claimed) return null;

  const cookieSecret = randomHex(32);
  const sessionHash = await sha256Hex(cookieSecret);
  const expiresAt = now + WEB_SESSION_TTL_MS;

  await db
    .prepare(
      `INSERT INTO web_sessions (session_id, session_hash, user_id, expires_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, NULL, ?)`,
    )
    .bind(claimed.session_id, sessionHash, claimed.user_id, expiresAt, now)
    .run();

  return {
    sessionId: claimed.session_id,
    cookieValue: cookieSecret,
    userId: claimed.user_id,
    maxAgeSeconds: Math.floor(WEB_SESSION_TTL_MS / 1000),
  };
}

export async function revokeWebSessionById(db: D1Database, sessionId: string, now = Date.now()): Promise<boolean> {
  const [tRes, sRes] = await db.batch([
    db.prepare('UPDATE web_login_tokens SET revoked_at = ? WHERE session_id = ?').bind(now, sessionId),
    db.prepare('UPDATE web_sessions SET revoked_at = ? WHERE session_id = ?').bind(now, sessionId),
  ]);
  return ((tRes?.meta.changes ?? 0) + (sRes?.meta.changes ?? 0)) > 0;
}

export async function revokeWebSessionByCookie(
  db: D1Database,
  cookieHeader: string | undefined,
  now = Date.now(),
): Promise<void> {
  const secret = extractSessionCookie(cookieHeader);
  if (!secret) return;
  const hash = await sha256Hex(secret);
  await db.prepare('UPDATE web_sessions SET revoked_at = ? WHERE session_hash = ?').bind(now, hash).run();
}

export function extractSessionCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [rawKey, ...rest] = part.trim().split('=');
    if (rawKey === WEB_SESSION_COOKIE) {
      const val = rest.join('=').trim();
      return /^[0-9a-f]{64}$/.test(val) ? val : null;
    }
  }
  return null;
}

export async function verifyWebAdminCookie(
  env: Env,
  cookieHeader: string | undefined,
  now = Date.now(),
): Promise<WebAppUser | null> {
  const secret = extractSessionCookie(cookieHeader);
  if (!secret) return null;
  const hash = await sha256Hex(secret);
  const row = await env.DB.prepare(
    `SELECT user_id FROM web_sessions
     WHERE session_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
  )
    .bind(hash, now)
    .first<{ user_id: number }>();
  if (!row) return null;
  if (!isBotAdmin(env, row.user_id)) return null;
  return { id: row.user_id, first_name: 'Owner', username: null };
}

export function buildSetCookieHeader(cookieValue: string, maxAgeSeconds: number): string {
  return `${WEB_SESSION_COOKIE}=${cookieValue}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

export function buildClearCookieHeader(): string {
  return `${WEB_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}
