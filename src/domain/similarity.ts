import { campaignFingerprint } from './filters';
import type { ReviewCaseRecord } from '../types';

export function similarityText(text: string): string {
  return campaignFingerprint(
    String(text || '')
      .replace(/\[(?:号码|链接|邮箱)\]/g, '')
      .replace(/@user\b/g, '')
      .replace(/\d{7,}/g, ''),
  );
}

function bigrams(text: string): Set<string> {
  const chars = [...text];
  const set = new Set<string>();
  for (let i = 0; i < chars.length - 1; i++) {
    set.add(chars[i]! + chars[i + 1]!);
  }
  return set;
}

/**
 * Character bigram Jaccard similarity in [0, 1].
 */
export function bigramSimilarity(a: string, b: string): number {
  const x = bigrams(a);
  const y = bigrams(b);
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const pair of x) {
    if (y.has(pair)) shared++;
  }
  return shared / (x.size + y.size - shared);
}

/**
 * Finds the closest confirmed advertisement case, only if it is strictly closer
 * than every confirmed normal message case.
 */
export function closestAdCase(
  text: string,
  cases: Pick<ReviewCaseRecord, 'verdict' | 'textRedacted' | 'compact'>[],
  minLength = 10,
): { score: number; text: string } | null {
  const target = similarityText(text);
  if ([...target].length < minLength) return null;

  let bestAd: { score: number; text: string } | null = null;
  let bestNormal = 0;

  for (const item of cases) {
    const candidate = item.compact || similarityText(item.textRedacted);
    if ([...candidate].length < minLength) continue;
    const score = bigramSimilarity(target, candidate);
    if (item.verdict === 'advertisement' && score > (bestAd?.score ?? 0)) {
      bestAd = { score, text: item.textRedacted };
    } else if (item.verdict === 'normal' && score > bestNormal) {
      bestNormal = score;
    }
  }

  return bestAd && bestAd.score > bestNormal ? bestAd : null;
}
