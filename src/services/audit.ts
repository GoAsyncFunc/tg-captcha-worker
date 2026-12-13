import { parseRuntimeConfig, type Env } from '../env';
import type { TelegramClient } from '../telegram/client';
import type { RecaptchaLogRecord } from '../types';

export interface CfGeoMeta {
  asn: number | null;
  asOrg: string | null;
  location: string | null;
}

export function extractCfGeoMeta(cf: IncomingRequestCfProperties | undefined): CfGeoMeta {
  if (!cf) {
    return { asn: null, asOrg: null, location: null };
  }
  const rawAsn = typeof cf.asn === 'number' && Number.isInteger(cf.asn) && cf.asn > 0 ? cf.asn : null;
  const asOrg = typeof cf.asOrganization === 'string' && cf.asOrganization.trim() ? cf.asOrganization.trim() : null;
  const parts = [cf.country, cf.region, cf.city]
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .map((x) => x.trim());
  return {
    asn: rawAsn,
    asOrg,
    location: parts.length > 0 ? parts.join(' - ') : null,
  };
}

export function formatIpMeta(ipAddr: string, meta: { asn?: number | null; asOrg?: string | null; location?: string | null }): string {
  const details: string[] = [];
  if (meta.location) details.push(meta.location);
  if (meta.asn) {
    details.push(meta.asOrg ? `AS${meta.asn} ${meta.asOrg}` : `AS${meta.asn}`);
  }
  if (details.length === 0) return ipAddr;
  return `${ipAddr} (${details.join(', ')})`;
}

export function formatRecaptchaLogLine(record: RecaptchaLogRecord): string {
  const time = new Date(record.createdAt).toISOString().replace('T', ' ').slice(0, 19);
  const ipText = formatIpMeta(record.ipAddr, record);
  return `[${time}] ${record.action} | 群: ${record.groupId} | 用户: ${record.userId} | IP: ${ipText} | 验证ID: ${record.challengeId}`;
}

export async function sendAuditLog(env: Env, client: TelegramClient, text: string): Promise<void> {
  const cfg = parseRuntimeConfig(env);
  if (cfg.logChannelId === null) return;
  try {
    await client.sendMessage(cfg.logChannelId, text, {
      link_preview_options: { is_disabled: true },
    });
  } catch (err) {
    console.error('Failed to send audit log', { error: String(err) });
  }
}
