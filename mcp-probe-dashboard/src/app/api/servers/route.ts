import { NextResponse } from 'next/server';
import { listServers, addServer, removeServer, getServer, removeOAuthTokens } from '@/lib/server-store';
import { maskSecret, maskUrlSecrets, isMasked } from '@/lib/mask-utils';
import { validateServerConfigResolved, urlOrigin, mutationLimiter, RateLimitError, ValidationError } from '@/lib/security';
import type { ServerConfig } from '@/lib/probe-client';

/** Mask all secret fields in a server config before sending to the browser. */
function maskServerSecrets(server: ServerConfig): ServerConfig {
  const masked = { ...server, transport: { ...server.transport } };

  // Mask URL query params that contain secrets
  if (masked.transport.url) {
    masked.transport.url = maskUrlSecrets(masked.transport.url);
  }

  // Mask auth credentials
  if (masked.auth) {
    masked.auth = { ...masked.auth };
    if (masked.auth.token) masked.auth.token = maskSecret(masked.auth.token);
    if (masked.auth.key) masked.auth.key = maskSecret(masked.auth.key);
    if (masked.auth.clientSecret) masked.auth.clientSecret = maskSecret(masked.auth.clientSecret);
  }

  return masked;
}

/**
 * Where a server's credentials are sent: the origin of transport.url for
 * http/sse, or null for stdio (a local process, no network destination).
 */
function destinationOrigin(server: Pick<ServerConfig, 'transport'> | undefined): string | null {
  if (!server?.transport || server.transport.type === 'stdio') return null;
  return urlOrigin(server.transport.url);
}

const SECRET_LABELS = { token: 'bearer token', key: 'API key', clientSecret: 'OAuth client secret' } as const;

export async function GET() {
  const servers = listServers().map(maskServerSecrets);
  return NextResponse.json(servers);
}

export async function POST(req: Request) {
  try {
    mutationLimiter.consume('servers:post');
  } catch (err) {
    if (err instanceof RateLimitError) {
      return NextResponse.json({ error: err.message }, { status: 429 });
    }
    throw err;
  }

  const body = await req.json();

  // Validate server config (including a DNS check of transport.url)
  try {
    await validateServerConfigResolved(body);
  } catch (err) {
    if (err instanceof ValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json({ error: 'Invalid server configuration' }, { status: 400 });
  }

  const existing = getServer(body.name);
  const oldOrigin = destinationOrigin(existing);
  const newOrigin = destinationOrigin(body);
  // Credentials stay bound to where they were configured to go. For http/sse
  // the destination is the URL origin (scheme + host + port); stdio servers
  // have no network destination, so a kept secret is fine there.
  const destinationChanged = body.transport.type !== 'stdio' && (!existing || newOrigin !== oldOrigin);
  // The legacy OAuth flow also sends the client secret to auth.tokenUrl.
  const tokenUrlChanged = urlOrigin(body.auth?.tokenUrl) !== urlOrigin(existing?.auth?.tokenUrl);

  // Masked values mean "keep the stored secret" — only allowed when the
  // secret would still go to the same place.
  if (body.auth) {
    for (const field of ['token', 'key', 'clientSecret'] as const) {
      if (!isMasked(body.auth[field])) continue;
      const stored = existing?.auth?.[field];
      if (!stored) {
        body.auth[field] = undefined;
        continue;
      }
      if (destinationChanged || (field === 'clientSecret' && tokenUrlChanged)) {
        const what = field === 'clientSecret' && !destinationChanged ? 'auth.tokenUrl' : 'transport.url';
        return NextResponse.json(
          {
            error:
              `${what} now points to a different address (scheme, host or port) than when the ${SECRET_LABELS[field]} was saved. ` +
              `Re-enter the ${SECRET_LABELS[field]} to use it with the new address.`,
          },
          { status: 400 },
        );
      }
      body.auth[field] = stored;
    }
  }

  // OAuth tokens were issued for the old server; never send them to a new origin.
  if (existing && oldOrigin !== newOrigin) {
    removeOAuthTokens(body.name);
  }

  addServer(body);
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request) {
  try {
    mutationLimiter.consume('servers:delete');
  } catch (err) {
    if (err instanceof RateLimitError) {
      return NextResponse.json({ error: err.message }, { status: 429 });
    }
    throw err;
  }

  const { searchParams } = new URL(req.url);
  const name = searchParams.get('name');
  if (!name) {
    return NextResponse.json({ error: 'name query param required' }, { status: 400 });
  }
  const removed = removeServer(name);
  return NextResponse.json({ ok: removed });
}
