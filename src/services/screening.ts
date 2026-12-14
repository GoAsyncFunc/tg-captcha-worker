import { classifyMessage, normalizeText } from '../domain/filters';
import type { TelegramClient } from '../telegram/client';
import type { TgUser } from '../telegram/types';

export interface ScreeningCache {
  getKv(key: string): Promise<unknown>;
  setKv(key: string, value: unknown, ttlMs?: number): Promise<void>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Checks public CAS (cas.chat) anti-spam database.
 * Fail-open: any network error or timeout returns false and caches briefly.
 */
export async function checkCasListed(
  userId: number,
  cache: ScreeningCache,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<boolean> {
  const key = `cas:${userId}`;
  const cached = (await cache.getKv(key)) as boolean | null;
  if (cached !== null) return cached;

  try {
    const res = await fetcher(`https://api.cas.chat/check?user_id=${userId}`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { ok?: boolean };
    const listed = data.ok === true;
    await cache.setKv(key, listed, listed ? 30 * DAY_MS : DAY_MS);
    return listed;
  } catch {
    await cache.setKv(key, false, 10 * 60_000);
    return false;
  }
}

export interface ProfileScreeningResult {
  reasons: string[];
  excerpt: string;
}

/**
 * Screens a user's display name + Telegram bio against the group's ad rules.
 * Display name alone rarely triggers; requires permanentBan / blockedDomain / score >= 4.
 */
export async function checkUserProfileAd(params: {
  user: TgUser;
  client: TelegramClient;
  cache: ScreeningCache;
  keywords: string[];
  domainAllowlist: string[];
  domainDenylist: string[];
  enableVpsPreset?: boolean;
}): Promise<ProfileScreeningResult | null> {
  const name = [params.user.first_name, params.user.last_name].filter(Boolean).join(' ').trim();
  const fingerprint = normalizeText(name);
  const key = `profile:${params.user.id}`;
  const cached = (await params.cache.getKv(key)) as {
    fingerprint: string;
    verdict: ProfileScreeningResult | null;
  } | null;
  if (cached && cached.fingerprint === fingerprint) {
    return cached.verdict;
  }

  let bio = '';
  try {
    const chat = await params.client.getChat(params.user.id);
    bio = String(chat.bio || '').slice(0, 300);
  } catch {
    // Bio is optional
  }

  const text = [name, bio].filter(Boolean).join('\n');
  let verdict: ProfileScreeningResult | null = null;
  if (text) {
    const result = classifyMessage(
      { text, links: [], mediaTypes: new Set() },
      {
        keywords: params.keywords,
        domainAllowlist: params.domainAllowlist,
        domainDenylist: params.domainDenylist,
        isNewMember: false,
        enableVpsPreset: params.enableVpsPreset,
      },
    );
    if (result.permanentBan || result.blockedDomains.length > 0 || (result.hits.length > 0 && result.score >= 4)) {
      verdict = {
        reasons: result.reasons.slice(0, 4),
        excerpt: text.slice(0, 300),
      };
    }
  }

  await params.cache.setKv(key, { fingerprint, verdict }, DAY_MS);
  return verdict;
}
