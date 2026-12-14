import type { TelegramClient } from '../telegram/client';

export const OCR_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';

export interface OcrCache {
  getKv(key: string): Promise<unknown>;
  setKv(key: string, value: unknown, ttlMs?: number): Promise<void>;
  consumeHourlyQuota(bucket: string, limit: number): Promise<{ allowed: boolean; used: number; remaining: number; resetAt: number }>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export async function extractImageOcrText(params: {
  ai: Ai;
  client: TelegramClient;
  cache: OcrCache;
  fileId: string;
  fileUniqueId: string;
  maxPerHour: number;
}): Promise<{ text: string; skippedQuota: boolean }> {
  const cacheKey = `ocr:img:${params.fileUniqueId}`;
  const cached = (await params.cache.getKv(cacheKey)) as string | null;
  if (cached !== null) {
    return { text: cached, skippedQuota: false };
  }

  const quota = await params.cache.consumeHourlyQuota('ocr', params.maxPerHour);
  if (!quota.allowed) {
    return { text: '', skippedQuota: true };
  }

  try {
    const file = await params.client.getFile(params.fileId);
    if (!file.file_path) return { text: '', skippedQuota: false };
    const bytes = await params.client.downloadFileBytes(file.file_path, 1_500_000);
    if (!bytes) return { text: '', skippedQuota: false };

    const res = (await params.ai.run(OCR_MODEL as keyof AiModels, {
      image: [...bytes],
      prompt: 'Extract all visible text, links, QR hints, usernames, and contact numbers from this image verbatim. Output plain text only.',
      max_tokens: 256,
    } as Record<string, unknown>)) as { response?: unknown; description?: unknown };

    const extracted = String(res?.response ?? res?.description ?? '').trim().slice(0, 1000);
    await params.cache.setKv(cacheKey, extracted, 7 * DAY_MS);
    return { text: extracted, skippedQuota: false };
  } catch (err) {
    console.warn('OCR extraction failed', { fileUniqueId: params.fileUniqueId, error: String(err) });
    return { text: '', skippedQuota: false };
  }
}
