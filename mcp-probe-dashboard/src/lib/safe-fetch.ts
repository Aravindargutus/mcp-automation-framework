/**
 * safeFetch — fetch() for user-supplied URLs that the dashboard requests itself
 * (OAuth discovery / token endpoints, LLM test and model listing).
 *
 * Differences from global fetch:
 * - The URL is checked with validateUrl() before every request (including each
 *   redirect hop).
 * - DNS is resolved by us and every resolved address is checked at connect
 *   time (the socket connects to the checked address), so a hostname that
 *   resolves to a private address — or re-resolves to one (DNS rebinding) — is
 *   refused.
 * - Redirects are never followed automatically. GET/HEAD redirects are followed
 *   up to `maxRedirects` hops, re-validating each Location; credentials
 *   headers are dropped when a redirect changes origin. Redirects of other
 *   methods (e.g. a token POST) are refused.
 * - The response body is capped at `maxBytes`.
 *
 * Signature matches the MCP SDK's FetchLike, so it can be passed as `fetchFn`.
 */
import http from 'http';
import https from 'https';
import { lookup as dnsLookupCb, type LookupAddress } from 'dns';
import type { LookupFunction } from 'net';
import {
  ValidationError,
  validateUrl,
  classifyAddress,
  isAddressAllowed,
  type UrlPolicy,
} from './security';

export interface SafeFetchOptions extends UrlPolicy {
  /** Max redirect hops for GET/HEAD (default 3). */
  maxRedirects?: number;
  /** Max response body size in bytes (default 1 MiB). */
  maxBytes?: number;
  /** Request timeout in ms when no AbortSignal is given (default 15s). */
  timeoutMs?: number;
  /** Field name used in validation error messages. */
  fieldName?: string;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CREDENTIAL_HEADERS = ['authorization', 'x-api-key', 'cookie', 'proxy-authorization'];

/** DNS lookup that refuses private addresses (runs at connect time). */
function guardedLookup(allowLocalhost: boolean): LookupFunction {
  return ((hostname: string, options: any, callback: any) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    dnsLookupCb(hostname, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
      if (err) return callback(err);
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) return callback(new ValidationError('Host did not resolve'));
      for (const { address } of list) {
        const kind = classifyAddress(address) ?? 'private';
        if (!isAddressAllowed(kind, allowLocalhost)) {
          return callback(new ValidationError('URL resolves to a private/internal address'));
        }
      }
      if (options?.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  }) as LookupFunction;
}

function toBuffer(body: unknown, headers: Headers): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof URLSearchParams) {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    return Buffer.from(body.toString());
  }
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError('safeFetch: unsupported request body type');
}

function requestOnce(
  url: URL,
  method: string,
  headers: Headers,
  body: Buffer | undefined,
  signal: AbortSignal,
  opts: Required<Pick<SafeFetchOptions, 'maxBytes'>> & UrlPolicy,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const outHeaders: Record<string, string> = {};
    headers.forEach((v, k) => {
      outHeaders[k] = v;
    });
    if (body) outHeaders['content-length'] = String(body.length);

    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers: outHeaders,
        lookup: guardedLookup(!!opts.allowLocalhost),
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > opts.maxBytes) {
            res.destroy();
            reject(new Error('Response body too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined || k === 'set-cookie') continue;
            respHeaders.set(k, Array.isArray(v) ? v.join(', ') : v);
          }
          const status = res.statusCode ?? 502;
          const nullBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
          try {
            resolve(
              new Response(nullBody ? null : Buffer.concat(chunks), {
                status: status >= 200 && status <= 599 ? status : 502,
                statusText: res.statusMessage ?? '',
                headers: respHeaders,
              }),
            );
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

export async function safeFetch(
  input: string | URL,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  if (typeof input !== 'string' && !(input instanceof URL)) {
    throw new TypeError('safeFetch: input must be a string or URL');
  }
  const fieldName = options.fieldName ?? 'url';
  const maxRedirects = options.maxRedirects ?? 3;
  const maxBytes = options.maxBytes ?? 1_048_576;
  const signal = init.signal ?? AbortSignal.timeout(options.timeoutMs ?? 15_000);
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  const body = toBuffer(init.body, headers);

  let url = new URL(String(input));
  for (let hop = 0; ; hop++) {
    validateUrl(url.toString(), fieldName, { allowLocalhost: options.allowLocalhost });
    const res = await requestOnce(url, method, headers, body, signal, {
      maxBytes,
      allowLocalhost: options.allowLocalhost,
    });

    const location = res.headers.get('location');
    if (!REDIRECT_STATUSES.has(res.status) || !location) return res;

    if (method !== 'GET' && method !== 'HEAD') {
      throw new ValidationError(`${fieldName} responded with a redirect; redirects are not followed for ${method} requests`);
    }
    if (hop >= maxRedirects) {
      throw new ValidationError(`${fieldName} redirected too many times`);
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw new ValidationError(`${fieldName} redirected to an invalid URL`);
    }
    if (next.origin !== url.origin) {
      for (const h of CREDENTIAL_HEADERS) headers.delete(h);
    }
    url = next;
  }
}

/** A FetchLike for the MCP SDK (`fetchFn`) bound to a URL policy. */
export function safeFetchFn(options: SafeFetchOptions = {}) {
  return (url: string | URL, init?: RequestInit) => safeFetch(url, init, options);
}
