import type { MiddlewareHandler } from 'hono';

export const securityHeadersMiddleware: MiddlewareHandler = async (c, next) => {
  await next();

  const path = new URL(c.req.url).pathname;
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

  if (path === '/miniapp' || path.startsWith('/miniapp/')) {
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' https://telegram.org; " +
        "style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; " +
        "form-action 'self'; base-uri 'none'; frame-ancestors https://web.telegram.org",
    );
  } else {
    c.header('X-Frame-Options', 'DENY');
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; " +
        "style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; " +
        "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
  }

  c.header('Cache-Control', path === '/' ? 'public, max-age=300' : 'no-store');
};
