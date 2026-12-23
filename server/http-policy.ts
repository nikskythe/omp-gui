import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const AUTH_MAX_BYTES = 4 * 1024;
const SESSION_MS = 8 * 60 * 60 * 1000;
const NO_STORE = { 'Cache-Control': 'no-store' };
const digest = (token: string | Uint8Array) => createHash('sha256').update(token).digest();

export function requestPolicy(port: number, devPort: number, configuredOrigins: string | undefined, token: string | undefined) {
  const loopback = new Set([port, devPort].flatMap(p => [`127.0.0.1:${p}`, `localhost:${p}`]));
  const hosts = new Set(loopback);
  const proxies = new Map<string, string>();
  for (const value of configuredOrigins?.split(',') ?? []) {
    try {
      const url = new URL(value.trim());
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) continue;
      hosts.add(url.host);
      proxies.set(url.origin, (url.protocol === 'https:' ? 'wss://' : 'ws://') + url.host);
    } catch { /* ignore invalid origins */ }
  }
  const proxySources = Array.from(proxies.values(), source => ' ' + source).join('');
  if (token && Buffer.byteLength(token) > AUTH_MAX_BYTES) throw new Error('OMP_GUI_TOKEN превышает 4 КиБ.');
  const key = token ? digest(token) : undefined;
  const cookie = 'omp_relay_session_' + port;
  const cookiePrefix = cookie + '=';
  const signature = (expiry: string) => createHmac('sha256', key!).update('relay.session:' + expiry).digest('base64url');
  // null means authentication is off; undefined means a session is required.
  function sessionExpiry(request: Request): number | null | undefined {
    if (!key) return null;
    const values = request.headers.get('cookie');
    if (!values) return;
    let match: RegExpExecArray | null = null;
    for (const part of values.split(';')) {
      const pair = part.trimStart();
      if (!pair.startsWith(cookiePrefix)) continue;
      match = /^(\d+)\.([A-Za-z0-9_-]{43})$/.exec(pair.slice(cookiePrefix.length));
      break;
    }
    if (!match) return;
    const expiresAt = Number(match[1]);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return;
    if (timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature(match[1])))) return expiresAt;
  }

  function localOrigin(origin: string | null, host: string) {
    return loopback.has(host) && origin === 'http://' + host;
  }

  function permitsOrigin(origin: string | null, host: string) {
    return localOrigin(origin, host) || (origin !== null && proxies.has(origin));
  }

  async function auth(request: Request, host: string) {
    if (request.method === 'GET') {
      const expiresAt = sessionExpiry(request);
      return expiresAt === undefined ? unauthorized() : Response.json({ expiresAt }, { headers: NO_STORE });
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: NO_STORE });
    const origin = request.headers.get('origin');
    const site = request.headers.get('sec-fetch-site');
    // A configured reverse proxy may rewrite Host; require the browser's same-origin signal then.
    const hostMatches = origin === 'http://' + host || origin === 'https://' + host;
    if (!origin || !permitsOrigin(origin, host) || (site && site !== 'same-origin') || (!hostMatches && site !== 'same-origin')) {
      return new Response('Forbidden', { status: 403, headers: NO_STORE });
    }
    if (!key) return Response.json({ expiresAt: null }, { headers: NO_STORE });
    if (!timingSafeEqual(digest(new Uint8Array(await request.arrayBuffer())), key)) return unauthorized();
    const expiresAt = Date.now() + SESSION_MS;
    const value = expiresAt + '.' + signature(String(expiresAt));
    const secure = origin.startsWith('https://') ? '; Secure' : '';
    return Response.json({ expiresAt }, { headers: {
      ...NO_STORE,
      'Set-Cookie': `${cookie}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure}`,
    } });
  }

  function securityHeaders(host: string) {
    const ws = loopback.has(host) ? ' ws://' + host : '';
    return {
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'"
        + ws + proxySources + "; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    };
  }
  return { hosts, localOrigin, permitsOrigin, auth, sessionExpiry, securityHeaders };
}

export function unauthorized() {
  return new Response('Требуется вход в Relay.', { status: 401, headers: NO_STORE });
}
