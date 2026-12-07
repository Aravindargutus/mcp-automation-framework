import { NextResponse, type NextRequest } from 'next/server';

/**
 * Request guard for the dashboard API.
 *
 * The API can start MCP servers (which runs local commands) and holds saved
 * credentials, so it must only answer this dashboard running on this machine:
 *
 * 1. Host check — the Host header must be a loopback name. This blocks other
 *    devices on the network and DNS-rebinding attacks. Set
 *    MCP_PROBE_ALLOWED_HOSTS (comma-separated hostnames) to allow others.
 * 2. Origin check — any request that changes something (POST, PUT, PATCH,
 *    DELETE) must come from a page served by this same dashboard. Browsers
 *    always send Origin on these requests, so other websites can't forge them.
 * 3. GETs from other sites, including other localhost ports, are refused
 *    (via Sec-Fetch-Site), except the OAuth callback, which the
 *    authorization server redirects back to.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function allowedHosts(): Set<string> {
  const extra = (process.env.MCP_PROBE_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return new Set([...LOOPBACK_HOSTS, ...extra]);
}

/**
 * Strip the port from a Host header value ("localhost:3000" → "localhost").
 * Returns null unless the value is a well-formed host[:port], so values like
 * "[::1].evil.com" or "localhost:evil" can't pass as a loopback name.
 */
function hostname(hostHeader: string): string | null {
  const h = hostHeader.trim().toLowerCase();
  const m = /^(\[[0-9a-f:.]+\])(?::\d+)?$/.exec(h) ?? /^([^:\s\/@]+)(?::\d+)?$/.exec(h);
  return m ? m[1] : null;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CROSS_SITE_GET_ALLOWED = new Set(['/api/oauth/callback']);

function forbidden(reason: string): NextResponse {
  return NextResponse.json({ error: `Forbidden: ${reason}` }, { status: 403 });
}

export function proxy(req: NextRequest): NextResponse {
  const host = (req.headers.get('host') ?? '').trim().toLowerCase();
  const name = hostname(host);
  if (name === null || !allowedHosts().has(name)) {
    return forbidden('the dashboard API only accepts requests addressed to localhost');
  }

  const method = req.method.toUpperCase();

  if (!SAFE_METHODS.has(method)) {
    const origin = req.headers.get('origin');
    if (!origin) {
      return forbidden('missing Origin header');
    }
    let originUrl: URL;
    let expectedHost: string;
    try {
      originUrl = new URL(origin);
      if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
        return forbidden('invalid Origin header');
      }
      // Normalize the Host header the same way so default ports (:80/:443) match.
      expectedHost = new URL(`${originUrl.protocol}//${host}`).host;
    } catch {
      return forbidden('invalid Origin header');
    }
    if (originUrl.host !== expectedHost) {
      return forbidden('cross-origin requests are not allowed');
    }
  } else if (!CROSS_SITE_GET_ALLOWED.has(req.nextUrl.pathname)) {
    // Only this dashboard's own pages ('same-origin') or direct navigation
    // ('none') may read the API. 'same-site' would include other localhost ports.
    const site = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
    if (site && site !== 'same-origin' && site !== 'none') {
      return forbidden('cross-site requests are not allowed');
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: '/api/:path*',
};
