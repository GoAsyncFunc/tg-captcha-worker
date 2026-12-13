export const CLOCK_SKEW_SECONDS = 60;

export class InitDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InitDataError';
  }
}

export interface WebAppUser {
  id: number;
  first_name: string;
  username: string | null;
}

export interface ValidatedInitData {
  user: WebAppUser;
  authDate: number;
  startParam: string | null;
}

const encoder = new TextEncoder();

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  return timingSafeEqualBytes(bytesA, bytesB);
}

async function hmacSha256(keyData: BufferSource, message: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey('raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, encoder.encode(message));
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function validateInitData(
  initData: string,
  botToken: string,
  options: { maxAgeSeconds: number; nowSeconds?: number },
): Promise<ValidatedInitData> {
  if (!initData || !initData.trim()) {
    throw new InitDataError('缺少 initData');
  }

  const params = new URLSearchParams(initData);
  const fields = new Map<string, string>();
  let pairCount = 0;
  for (const [key, value] of params.entries()) {
    pairCount++;
    if (fields.has(key)) {
      throw new InitDataError('initData 含有重复字段');
    }
    fields.set(key, value);
  }
  if (pairCount === 0) {
    throw new InitDataError('initData 格式错误');
  }

  const receivedHash = fields.get('hash');
  if (!receivedHash || !/^[0-9a-f]{64}$/i.test(receivedHash)) {
    throw new InitDataError('initData 缺少或无效的签名');
  }
  fields.delete('hash');

  const dataCheckString = [...fields.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = await hmacSha256(encoder.encode('WebAppData'), botToken);
  const expectedHash = toHex(await hmacSha256(secretKey, dataCheckString));
  if (!timingSafeEqualString(expectedHash, receivedHash.toLowerCase())) {
    throw new InitDataError('initData 签名无效');
  }

  const authDateRaw = fields.get('auth_date');
  const userRaw = fields.get('user');
  if (!authDateRaw || !userRaw) {
    throw new InitDataError('initData 缺少用户信息');
  }

  const authDate = Number(authDateRaw);
  if (!Number.isInteger(authDate) || authDate <= 0) {
    throw new InitDataError('initData 时间戳无效');
  }

  let parsedUser: unknown;
  try {
    parsedUser = JSON.parse(userRaw);
  } catch {
    throw new InitDataError('initData 用户信息格式错误');
  }

  if (!parsedUser || typeof parsedUser !== 'object' || Array.isArray(parsedUser)) {
    throw new InitDataError('initData 缺少用户信息');
  }

  const u = parsedUser as Record<string, unknown>;
  const userId = Number(u.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new InitDataError('initData 用户 ID 无效');
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (authDate > now + CLOCK_SKEW_SECONDS || now - authDate > options.maxAgeSeconds) {
    throw new InitDataError('initData 已过期，请重新打开 Mini App');
  }

  return {
    user: {
      id: userId,
      first_name: typeof u.first_name === 'string' ? u.first_name : '',
      username: typeof u.username === 'string' && u.username ? u.username : null,
    },
    authDate,
    startParam: fields.get('start_param') || null,
  };
}

export function extractTmaInitData(authorizationHeader: string | undefined): string {
  if (!authorizationHeader) {
    throw new InitDataError('缺少认证信息');
  }
  const match = /^tma\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match || !match[1]) {
    throw new InitDataError('认证格式必须为 Authorization: tma <initData>');
  }
  return match[1].trim();
}
