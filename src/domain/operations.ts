const FAILURE_ADVICE: Array<[RegExp, string, string]> = [
  [
    /not enough rights|need administrator rights|CHAT_ADMIN_REQUIRED|have no rights/i,
    '机器人在这个群缺少管理员权限',
    '到群设置里给机器人打开「删除消息」和「封禁成员」权限后重试',
  ],
  [
    /message to delete not found|message can't be deleted|MESSAGE_ID_INVALID/i,
    '该消息已被删除或超过可删除时限',
    '通常无需处理，可直接忽略',
  ],
  [
    /user is an administrator|can't remove chat owner|USER_ADMIN_INVALID/i,
    '目标用户是群管理员，机器人无法限制',
    '需由群主在群内手动处理',
  ],
  [
    /user not found|PARTICIPANT_ID_INVALID|USER_ID_INVALID/i,
    '找不到该用户（可能已销号）',
    '可直接忽略',
  ],
  [
    /chat not found|bot was kicked|not a member|group chat was deactivated/i,
    '机器人已不在该群组中',
    '如需继续管理请将机器人重新拉入群组',
  ],
];

export function explainTelegramFailure(error: string): { summary: string; advice: string } {
  for (const [pattern, summary, advice] of FAILURE_ADVICE) {
    if (pattern.test(error)) {
      return { summary, advice };
    }
  }
  return {
    summary: error.slice(0, 200) || '未知执行错误',
    advice: '可稍后点击重试，如持续失败请检查 Bot 权限与网络状态',
  };
}

/**
 * Redacts emails, Telegram handles, long numeric IDs/phones, and URL paths/queries
 * before saving text into the confirmed review case library.
 */
export function redactCaseText(text: string): string {
  return String(text || '')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[邮箱]')
    .replace(/https?:\/\/([a-zA-Z0-9.-]+)[^\s]*/gi, 'https://$1/[链接]')
    .replace(/@[a-zA-Z][a-zA-Z0-9_]{3,31}/g, '@user')
    .replace(/\b\d{7,}\b/g, '[号码]')
    .trim()
    .slice(0, 500);
}

export function diffObjects(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, { before: unknown; after: unknown }> {
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    const a = JSON.stringify(before[k]);
    const b = JSON.stringify(after[k]);
    if (a !== b) {
      diff[k] = { before: before[k], after: after[k] };
    }
  }
  return diff;
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function beijingDate(nowMs = Date.now()): string {
  return new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
}

export function beijingHHMM(nowMs = Date.now()): string {
  return new Date(nowMs + 8 * 3600_000).toISOString().slice(11, 16);
}

export function isQuietActive(start: string, end: string, currentHHMM: string): boolean {
  if (!start || !end || start === end) return false;
  return start < end
    ? currentHHMM >= start && currentHHMM < end
    : currentHHMM >= start || currentHHMM < end;
}
