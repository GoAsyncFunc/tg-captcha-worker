import type { IpBlockRecord, IpRuleKind } from '../types';

export const MIN_PREFIX = { 4: 16, 6: 32 } as const;
export const MAX_NOTE_LENGTH = 200;
export const RULE_PAGE_SIZE = 20;

export class IpRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IpRuleError';
  }
}

export interface ParsedIp {
  version: 4 | 6;
  value: bigint;
  canonical: string;
}

export interface ParsedCidr {
  version: 4 | 6;
  network: bigint;
  prefix: number;
  canonical: string;
}

export interface ParsedRule {
  kind: IpRuleKind;
  value: string;
}

export interface AsnInfo {
  number: number;
  organization: string | null;
}

export function parseIpv4(raw: string): bigint | null {
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    value = (value << 8n) | BigInt(num);
  }
  return value;
}

export function formatIpv4(value: bigint): string {
  const a = Number((value >> 24n) & 0xffn);
  const b = Number((value >> 16n) & 0xffn);
  const c = Number((value >> 8n) & 0xffn);
  const d = Number(value & 0xffn);
  return `${a}.${b}.${c}.${d}`;
}

export function parseIpv6(raw: string): bigint | null {
  let input = raw.toLowerCase();
  if (!input || input.includes(':::')) return null;

  // Handle IPv4-mapped suffix like ::ffff:192.0.2.1
  const lastColon = input.lastIndexOf(':');
  if (lastColon !== -1 && input.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(input.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >> 16n) & 0xffffn).toString(16);
    const lo = (v4 & 0xffffn).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = input.split('::');
  if (halves.length > 2) return null;

  const leftGroups = halves[0] ? halves[0].split(':') : [];
  const rightGroups = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  if (halves.length === 1 && leftGroups.length !== 8) return null;
  if (halves.length === 2 && leftGroups.length + rightGroups.length >= 8) return null;

  const missing = 8 - (leftGroups.length + rightGroups.length);
  const groups = [...leftGroups, ...Array<string>(missing).fill('0'), ...rightGroups];
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

export function formatIpv6(value: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) {
    groups.push(Number((value >> BigInt(i * 16)) & 0xffffn));
  }

  // RFC 5952 canonical zero compression (longest run of >= 2 zeros)
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  const hex = groups.map((g) => g.toString(16));
  if (bestLen < 2) {
    return hex.join(':');
  }
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLen).join(':');
  return `${left}::${right}`;
}

export function parseIp(raw: string): ParsedIp | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes(':')) {
    const val = parseIpv6(trimmed);
    if (val === null) return null;
    return { version: 6, value: val, canonical: formatIpv6(val) };
  }
  const val = parseIpv4(trimmed);
  if (val === null) return null;
  return { version: 4, value: val, canonical: formatIpv4(val) };
}

function bitMask(version: 4 | 6, prefix: number): bigint {
  const bits = version === 4 ? 32n : 128n;
  const p = BigInt(prefix);
  if (p === 0n) return 0n;
  return ((1n << p) - 1n) << (bits - p);
}

export function parseCidr(raw: string): ParsedCidr | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf('/');
  const ipPart = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
  const parsed = parseIp(ipPart);
  if (!parsed) return null;

  const maxPrefix = parsed.version === 4 ? 32 : 128;
  let prefix = maxPrefix;
  if (slashIdx !== -1) {
    const prefixStr = trimmed.slice(slashIdx + 1);
    if (!/^\d{1,3}$/.test(prefixStr)) return null;
    prefix = Number(prefixStr);
    if (prefix < 0 || prefix > maxPrefix) return null;
  }

  const mask = bitMask(parsed.version, prefix);
  const network = parsed.value & mask;
  const netStr = parsed.version === 4 ? formatIpv4(network) : formatIpv6(network);
  return {
    version: parsed.version,
    network,
    prefix,
    canonical: `${netStr}/${prefix}`,
  };
}

export function ipInCidr(ip: ParsedIp, cidr: ParsedCidr): boolean {
  if (ip.version !== cidr.version) return false;
  const mask = bitMask(cidr.version, cidr.prefix);
  return (ip.value & mask) === cidr.network;
}

const ASN_PATTERN = /^(?:as)?(\d{1,10})$/i;

export function parseIpBlockRule(text: string): ParsedRule {
  const raw = text.trim();
  if (!raw) {
    throw new IpRuleError('请提供 CIDR 或 ASN，例如 108.187.4.0/24 或 AS138995');
  }
  const asnMatch = ASN_PATTERN.exec(raw);
  if (asnMatch && (raw.toLowerCase().startsWith('as') || (!raw.includes('.') && !raw.includes(':')))) {
    const num = Number(asnMatch[1]);
    if (!Number.isInteger(num) || num <= 0 || num >= 2 ** 32) {
      throw new IpRuleError('ASN 超出范围');
    }
    return { kind: 'asn', value: String(num) };
  }

  const cidr = parseCidr(raw);
  if (!cidr) {
    throw new IpRuleError(`无法识别 \`${raw}\`：需要 CIDR(如 108.187.4.0/24)、IP 或 ASN(如 AS138995)`);
  }
  const minimum = MIN_PREFIX[cidr.version];
  if (cidr.prefix < minimum) {
    throw new IpRuleError(`范围过大：IPv${cidr.version} 前缀不能短于 /${minimum}，更大的范围请用 ASN 规则`);
  }
  return { kind: 'cidr', value: cidr.canonical };
}

export function describeRule(rule: Pick<IpBlockRecord, 'kind' | 'value'>): string {
  return rule.kind === 'asn' ? `AS${rule.value}` : rule.value;
}

export function matchIpBlockRules(
  ipStr: string,
  asnNumber: number | null,
  rules: IpBlockRecord[],
): IpBlockRecord | null {
  const parsedIp = parseIp(ipStr);
  if (!parsedIp) return null;

  // Check CIDR rules first (more specific), then ASN rules
  let asnMatch: IpBlockRecord | null = null;
  for (const rule of rules) {
    if (rule.kind === 'cidr') {
      const cidr = parseCidr(rule.value);
      if (cidr && ipInCidr(parsedIp, cidr)) {
        return rule;
      }
    } else if (rule.kind === 'asn' && asnNumber !== null && Number(rule.value) === asnNumber) {
      asnMatch ??= rule;
    }
  }
  return asnMatch;
}

function buildCymruQueryName(ip: ParsedIp): string {
  if (ip.version === 4) {
    const rev = ip.canonical.split('.').reverse().join('.');
    return `${rev}.origin.asn.cymru.com`;
  }
  const fullHex = ip.value.toString(16).padStart(32, '0');
  const revNibbles = fullHex.split('').reverse().join('.');
  return `${revNibbles}.origin6.asn.cymru.com`;
}

/**
 * Lookup ASN for an arbitrary IP via Cloudflare DoH + Team Cymru TXT records.
 * Used only in the admin panel IP check endpoint; real-time Turnstile verification uses request.cf.asn directly.
 */
export async function lookupAsnViaDoh(
  ipStr: string,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<AsnInfo | null> {
  const parsed = parseIp(ipStr);
  if (!parsed) return null;
  const qname = buildCymruQueryName(parsed);
  try {
    const res = await fetcher(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(qname)}&type=TXT`, {
      headers: { Accept: 'application/dns-json' },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { Answer?: Array<{ data?: string }> };
    const txt = data.Answer?.[0]?.data?.replace(/^"|"$/g, '');
    if (!txt) return null;
    // Format: "13335 | 1.1.1.0/24 | AU | apnic | 2011-08-11"
    const firstField = txt.split('|')[0]?.trim() ?? '';
    const asnNum = Number(firstField.split(/\s+/)[0]);
    if (!Number.isInteger(asnNum) || asnNum <= 0) return null;

    // Optional org name query: AS<num>.asn.cymru.com
    let org: string | null = null;
    try {
      const orgRes = await fetcher(
        `https://cloudflare-dns.com/dns-query?name=AS${asnNum}.asn.cymru.com&type=TXT`,
        { headers: { Accept: 'application/dns-json' } },
      );
      if (orgRes.ok) {
        const orgData = (await orgRes.json()) as { Answer?: Array<{ data?: string }> };
        const orgTxt = orgData.Answer?.[0]?.data?.replace(/^"|"$/g, '');
        if (orgTxt) {
          const parts = orgTxt.split('|');
          org = parts[4]?.trim() || null;
        }
      }
    } catch {
      // Org name is nice-to-have
    }
    return { number: asnNum, organization: org };
  } catch {
    return null;
  }
}
