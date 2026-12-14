import type { AdSampleRecord, SampleKind } from '../types';
import type { ContentLockType } from './guard-policy';
import type { ExtractedMessage } from './message-content';

export const DEFAULT_KEYWORDS: readonly string[] = [
  '日结',
  '急招',
  '兼职',
  '看我简介',
  '看简介',
  '刷单',
  '点赞赚钱',
  '无需经验',
  '无押金',
  '免费领取',
  '招代理',
  '加v',
  '加微信',
  '私聊我',
  '日入',
  '稳赚',
  '博彩',
  '跑分',
  '洗钱',
];

const AD_TRADITIONAL: Record<string, string> = {
  廣: '广', 機: '机', 號: '号', 錢: '钱', 帳: '账', 戶: '户', 純: '纯', 風: '风', 險: '险',
  錄: '录', 應: '应', 貨: '货', 結: '结', 賺: '赚', 萬: '万', 張: '张', 來: '来', 購: '购',
  營: '营', 銷: '销', 聯: '联', 繫: '系', 穩: '稳', 無: '无', 經: '经', 驗: '验', 註: '注',
  冊: '册', 務: '务', 售: '售', 單: '单', 轉: '转', 碼: '码', 領: '领', 幣: '币', 約: '约',
  軌: '轨', 跡: '迹', 請: '请', 帶: '带', 盤: '盘', 損: '损', 進: '进', 倉: '仓', 續: '续',
  槓: '杠', 桿: '杆', 點: '点', 個: '个', 實: '实', 訊: '讯', 招: '招', 聘: '聘', 兼: '兼', 職: '职',
};
const AD_TRADITIONAL_RE = new RegExp(`[${Object.keys(AD_TRADITIONAL).join('')}]`, 'g');

export function normalizeText(text: string): string {
  return String(text || '')
    .normalize('NFKC')
    .replace(AD_TRADITIONAL_RE, (c) => AD_TRADITIONAL[c] ?? c)
    .replace(/[​-‏⁠﻿­·•・∙‧]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function campaignFingerprint(text: string): string {
  return normalizeText(text)
    .replace(/https?:\/\/\S+|@[a-z0-9_]{5,}/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .slice(0, 400);
}

export function normalizeDomain(value: string): string {
  const candidate = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split(/[/?#]/)[0]!
    .split(':')[0]!
    .replace(/\.+$/, '');
  if (
    !candidate ||
    candidate.length > 253 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(candidate)
  ) {
    throw new Error('请输入有效域名，例如 example.com');
  }
  return candidate;
}

export function extractDomains(text: string, links: string[] = []): string[] {
  const values = [String(text || ''), ...links.map(String)];
  const found = new Set<string>();
  const re = /(?:https?:\/\/|www\.)[^\s<>()]+|\b[a-z0-9-]+(?:\.[a-z0-9-]+){1,}\b/gi;
  for (const val of values) {
    const matches = val.match(re) || [];
    for (const m of matches) {
      try {
        found.add(normalizeDomain(m));
      } catch {
        // ignore non-domain matches
      }
    }
  }
  return [...found];
}

export function matchesDomain(domain: string, list: string[]): boolean {
  return list.some((item) => domain === item || domain.endsWith(`.${item}`));
}

export function validateKeyword(raw: string): string {
  const word = normalizeText(raw);
  if (!word || [...word].length < 2 || word.length > 64) {
    throw new Error('关键词长度需在 2 到 64 个字符之间');
  }
  return word;
}

export function validateSampleInput(
  kind: SampleKind,
  value: string,
  label = '',
  allowShort = false,
): { kind: SampleKind; value: string; label: string } {
  if (!['text', 'domain', 'photo'].includes(kind)) {
    throw new Error('无效样本类型');
  }
  if (typeof value !== 'string' || !value.trim() || value.length > 500) {
    throw new Error('样本内容须为 1–500 个字符');
  }
  const normalized =
    kind === 'domain'
      ? normalizeDomain(value)
      : kind === 'text'
        ? normalizeText(value).replace(/[^\p{L}\p{N}@]+/gu, '')
        : value.trim();
  if (kind === 'text' && [...normalized].length < 6 && !allowShort) {
    throw new Error('文字样本归一化后至少需要 6 个字或字符');
  }
  if (!normalized) throw new Error('样本内容无效');
  if (label.length > 120) throw new Error('备注不能超过 120 个字符');
  return { kind, value: normalized, label: label.trim() };
}

function keywordIn(text: string, word: string): boolean {
  if (!word) return false;
  if (!/^[a-z0-9]+$/.test(word)) return text.includes(word);
  return new RegExp(`(?<![a-z])${word}(?![a-z])`).test(text);
}

export function matchGlobalSamples(
  extracted: Pick<ExtractedMessage, 'text' | 'links' | 'photoUniqueIds'>,
  samples: AdSampleRecord[],
): AdSampleRecord[] {
  const active = samples.filter((s) => s.status === 'active');
  if (active.length === 0) return [];
  const norm = normalizeText(extracted.text);
  const compact = norm.replace(/[^\p{L}\p{N}@]+/gu, '');
  const domains = extractDomains(extracted.text, extracted.links);
  const photos = new Set(extracted.photoUniqueIds);

  const matched: AdSampleRecord[] = [];
  for (const s of active) {
    if (s.kind === 'photo' && photos.has(s.value)) {
      matched.push(s);
    } else if (s.kind === 'domain' && domains.some((d) => matchesDomain(d, [s.value]))) {
      matched.push(s);
    } else if (s.kind === 'text' && [...s.value].length >= 6 && compact.includes(s.value)) {
      matched.push(s);
    }
  }
  return matched;
}

const ANTI_SCAM_RE = /(?:防骗|警惕|谨防|别信|骗子|曝光|避坑|不要相信|谨防上当)/;
const CONTACT_RE = /(?:加[微vV]|微信|wx[:：\s]?[a-z0-9_-]{4,}|qq[:：\s]?\d{6,}|私聊|私信|联系我|电报[:：\s]?@|@[a-z0-9_]{5,}|t\.me\/[a-z0-9_+]{4,})/i;
const MONEY_LURE_RE = /(?:日结|日入|月入|高薪|稳赚|返佣|零撸|无押金|轻松赚|带单|跟单|刷单|跑分|代收代付|兼职)/;
const VPS_SUPPLY_PRODUCT_RE = /(?:gv|google\s*voice|nextdoor|chatsms|万能\s*visa|虚拟卡|u卡)/i;
const VPS_SUPPLY_PITCH_RE = /(?:长期供应|现货|大量出|批量出|一手号|纯手工|登录包保|售后包保|质保|支持测试)/;

export interface ClassifyOptions {
  keywords: string[];
  domainAllowlist: string[];
  domainDenylist: string[];
  isNewMember: boolean;
  enableVpsPreset?: boolean;
  crossAccountRepeat?: boolean;
}

export interface ClassificationVerdict {
  score: number;
  permanentBan: boolean;
  deleteOnKeyword: boolean;
  keywordOnly: boolean;
  hits: string[];
  blockedDomains: string[];
  reasons: string[];
}

export function classifyMessage(
  extracted: Pick<ExtractedMessage, 'text' | 'links' | 'mediaTypes'>,
  options: ClassifyOptions,
): ClassificationVerdict {
  const norm = normalizeText(extracted.text);
  const compact = norm.replace(/[^\p{L}\p{N}@]+/gu, '');
  const hits: string[] = [];
  const reasons: string[] = [];
  let score = 0;
  let permanentBan = false;

  const isAntiScamWarning = ANTI_SCAM_RE.test(norm);

  // 1. Domains check
  const domains = extractDomains(extracted.text, extracted.links);
  const blockedDomains = domains.filter((d) => matchesDomain(d, options.domainDenylist));
  const allAllowed = domains.length > 0 && domains.every((d) => matchesDomain(d, options.domainAllowlist));

  if (blockedDomains.length > 0) {
    score += 5;
    permanentBan = true;
    reasons.push(`命中黑名单域名: ${blockedDomains.slice(0, 3).join(', ')}`);
  } else if (extracted.mediaTypes.has('invite')) {
    score += 3;
    reasons.push('包含 Telegram 群组/频道邀请链接');
  } else if (extracted.mediaTypes.has('link') && !allAllowed) {
    score += 1;
    reasons.push('包含外部链接');
  }

  // 2. Group keywords blacklist
  for (const kw of options.keywords) {
    const w = normalizeText(kw);
    if (!w) continue;
    const compactW = w.replace(/[^\p{L}\p{N}@]+/gu, '');
    if (keywordIn(norm, w) || (compactW.length >= 2 && !/^[a-z0-9]+$/.test(compactW) && compact.includes(compactW))) {
      hits.push(w);
    }
  }
  if (hits.length > 0) {
    score += Math.min(4, hits.length * 2);
    reasons.push(`命中关键词: ${hits.slice(0, 4).join('、')}`);
  }

  // 3. Generic ad signals (contact + money lure)
  const hasContact = CONTACT_RE.test(norm);
  const hasMoneyLure = MONEY_LURE_RE.test(norm);
  if (hasContact) {
    score += 1;
    reasons.push('含引流联系方式');
  }
  if (hasMoneyLure && hasContact && !isAntiScamWarning) {
    score += 3;
    permanentBan = true;
    reasons.push('命中兼职/暴利引流组合特征');
  }

  // 4. Optional specialized VPS/account-supply preset (off by default to prevent false positives)
  if (
    options.enableVpsPreset &&
    !isAntiScamWarning &&
    VPS_SUPPLY_PRODUCT_RE.test(norm) &&
    VPS_SUPPLY_PITCH_RE.test(norm)
  ) {
    score += 5;
    permanentBan = true;
    reasons.push('命中账号/卡段供应广告模板');
  }

  // 5. New member & cross-account campaign corroboration
  if (options.isNewMember && score > 0) {
    score += 1;
    reasons.push('新成员观察期加权');
  }
  if (options.crossAccountRepeat && score >= 2) {
    score += 2;
    permanentBan = true;
    reasons.push('多账号重复发送同模板广告');
  }

  const deleteOnKeyword = hits.length > 0 && !isAntiScamWarning;
  const keywordOnly =
    hits.length === 1 &&
    !permanentBan &&
    blockedDomains.length === 0 &&
    !hasContact &&
    !extracted.mediaTypes.has('invite') &&
    !extracted.mediaTypes.has('link');

  return {
    score,
    permanentBan,
    deleteOnKeyword,
    keywordOnly,
    hits,
    blockedDomains,
    reasons,
  };
}

export function checkContentLocks(
  mediaTypes: ExtractedMessage['mediaTypes'],
  locks: Partial<Record<ContentLockType, boolean>>,
): ContentLockType | null {
  for (const [key, enabled] of Object.entries(locks)) {
    if (enabled && mediaTypes.has(key as ContentLockType)) {
      return key as ContentLockType;
    }
  }
  return null;
}
