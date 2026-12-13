export interface TurnstileResult {
  success: boolean;
  errorCodes: string[];
}

export async function verifyTurnstileToken(params: {
  verifyUrl: string;
  secretKey: string;
  token: string;
  remoteIp: string;
  fetcher?: typeof fetch;
}): Promise<TurnstileResult> {
  if (!params.token.trim()) {
    return { success: false, errorCodes: ['missing-input-response'] };
  }
  const fetcher = params.fetcher ?? ((input, init) => fetch(input, init));
  try {
    const body = new URLSearchParams({
      secret: params.secretKey,
      response: params.token,
      remoteip: params.remoteIp,
    });
    const res = await fetcher(params.verifyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      return { success: false, errorCodes: [`http-${res.status}`] };
    }
    const payload = (await res.json()) as { success?: unknown; 'error-codes'?: unknown };
    const errorCodes = Array.isArray(payload['error-codes'])
      ? payload['error-codes'].map((x) => String(x))
      : [];
    return {
      success: payload.success === true,
      errorCodes,
    };
  } catch {
    return { success: false, errorCodes: ['verification-unavailable'] };
  }
}
