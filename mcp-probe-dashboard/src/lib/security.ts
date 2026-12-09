/**
 * Shared security utilities — input validation, SSRF protection,
 * OAuth state signing, rate limiting, header sanitization, and error handling.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { lookup as dnsLookup } from 'dns/promises';

// ─── Custom error class ───────────────────────────────────────────────
/** Thrown for user-fixable validation errors — message is safe to expose to clients. */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

// ─── Input validators ─────────────────────────────────────────────────

const SERVER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/;

export function validateServerName(name: unknown): string {
  if (typeof name !== 'string' || !SERVER_NAME_RE.test(name)) {
    throw new ValidationError(
      'Server name must be 1-63 alphanumeric chars (plus . _ -), starting with a letter or digit',
    );
  }
  return name;
}

const VALID_TRANSPORT_TYPES = new Set(['stdio', 'http', 'sse']);

export function validateTransportType(type: unknown): 'stdio' | 'http' | 'sse' {
  if (typeof type !== 'string' || !VALID_TRANSPORT_TYPES.has(type)) {
    throw new ValidationError(`transport.type must be one of: ${[...VALID_TRANSPORT_TYPES].join(', ')}`);
  }
  return type as 'stdio' | 'http' | 'sse';
}

const VALID_AUTH_TYPES = new Set(['bearer', 'apikey', 'oauth']);

export function validateAuthType(type: unknown): 'bearer' | 'apikey' | 'oauth' {
  if (typeof type !== 'string' || !VALID_AUTH_TYPES.has(type)) {
    throw new ValidationError(`auth.type must be one of: ${[...VALID_AUTH_TYPES].join(', ')}`);
  }
  return type as 'bearer' | 'apikey' | 'oauth';
}

// ─── SSRF-safe URL validation ─────────────────────────────────────────
//
// Policy: URLs the dashboard (or mcp-probe on its behalf) connects to must
// point to public addresses. The one exception is `allowLocalhost`, which
// permits loopback addresses only (127.0.0.0/8, ::1, "localhost") and is used
// for a local Ollama server. Other private ranges stay blocked even then.
//
// Hostnames are checked twice: validateUrl() checks the URL text (IP literals
// and reserved names), and assertResolvesPublic() / safeFetch() check the
// addresses a DNS name resolves to, so names like 127.0.0.1.nip.io are caught.

export type AddressKind = 'public' | 'loopback' | 'private';

function parseIPv4(s: string): number[] | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function classifyIPv4(o: number[]): AddressKind {
  const [a, b, c] = o;
  if (a === 127) return 'loopback';
  if (a === 0) return 'private'; // "this network", incl. 0.0.0.0
  if (a === 10) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private'; // CGNAT 100.64/10
  if (a === 169 && b === 254) return 'private'; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'private'; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return 'private'; // benchmarking
  if (a === 198 && b === 51 && c === 100) return 'private'; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return 'private'; // TEST-NET-3
  if (a >= 224) return 'private'; // multicast, reserved, broadcast
  return 'public';
}

/** Expand an IPv6 address to 8 16-bit groups. Accepts embedded IPv4 and zone ids. */
function parseIPv6(input: string): number[] | null {
  let s = input.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  // Trailing dotted IPv4 (e.g. ::ffff:127.0.0.1)
  const lastColon = s.lastIndexOf(':');
  if (s.includes('.')) {
    const v4 = parseIPv4(s.slice(lastColon + 1));
    if (!v4) return null;
    s = `${s.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  const head = parseGroups(halves[0]);
  const tail = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array(missing).fill(0), ...tail];
}

function classifyIPv6(h: number[]): AddressKind {
  const zeroUpTo = (n: number) => h.slice(0, n).every((x) => x === 0);
  const embeddedV4 = (hi: number, lo: number) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  // Only ::1 and IPv4-mapped loopback count as 'loopback'. Translated/tunnelled
  // forms (IPv4-compatible, NAT64, 6to4) that embed a non-public IPv4 are
  // 'private', so allowLocalhost never opens them.
  const tunnelled = (kind: AddressKind): AddressKind => (kind === 'public' ? 'public' : 'private');
  if (h.every((x) => x === 0)) return 'private'; // :: (unspecified)
  if (zeroUpTo(7) && h[7] === 1) return 'loopback'; // ::1
  if (zeroUpTo(5) && h[5] === 0xffff) return classifyIPv4(embeddedV4(h[6], h[7])); // ::ffff:a.b.c.d
  if (zeroUpTo(4) && h[4] === 0xffff && h[5] === 0) return tunnelled(classifyIPv4(embeddedV4(h[6], h[7]))); // ::ffff:0:a.b.c.d (SIIT)
  if (zeroUpTo(6)) return tunnelled(classifyIPv4(embeddedV4(h[6], h[7]))); // ::a.b.c.d (IPv4-compatible)
  if (h[0] === 0x64 && h[1] === 0xff9b) {
    // NAT64: 64:ff9b::/96 embeds an IPv4 address; 64:ff9b:1::/48 is local-use
    if (h.slice(2, 6).every((x) => x === 0)) return tunnelled(classifyIPv4(embeddedV4(h[6], h[7])));
    return 'private';
  }
  if (h[0] === 0x2002) return tunnelled(classifyIPv4(embeddedV4(h[1], h[2]))); // 6to4
  if (h[0] === 0x2001 && h[1] === 0) return 'private'; // Teredo tunnelling
  if (h[0] === 0x2001 && h[1] === 0xdb8) return 'private'; // documentation
  if (h[0] === 0x100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return 'private'; // discard-only 100::/64
  if ((h[0] & 0xfe00) === 0xfc00) return 'private'; // ULA fc00::/7
  if ((h[0] & 0xffc0) === 0xfe80) return 'private'; // link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfec0) return 'private'; // site-local fec0::/10
  if ((h[0] & 0xff00) === 0xff00) return 'private'; // multicast
  return 'public';
}

/**
 * Classify an IP address string (IPv4, IPv6, bracketed IPv6).
 * Returns null when the string is not an IP literal.
 */
export function classifyAddress(address: string): AddressKind | null {
  const s = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  const v4 = parseIPv4(s);
  if (v4) return classifyIPv4(v4);
  if (s.includes(':')) {
    const v6 = parseIPv6(s);
    return v6 ? classifyIPv6(v6) : 'private'; // unparseable IPv6-looking text: refuse
  }
  return null;
}

/** Whether an address of this kind may be contacted under the given policy. */
export function isAddressAllowed(kind: AddressKind, allowLocalhost = false): boolean {
  return kind === 'public' || (kind === 'loopback' && allowLocalhost);
}

/** Lower-case the URL hostname, strip IPv6 brackets and trailing dots ("localhost." → "localhost"). */
export function normalizeHostname(hostname: string): string {
  let h = hostname.toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

const LOOPBACK_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

const BLOCKED_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.internal',
  'instance-data',
]);

/** Name suffixes reserved for local/private networks. */
const PRIVATE_NAME_SUFFIXES = ['.localhost', '.internal', '.local', '.home.arpa', '.lan', '.intranet', '.corp'];

/** Classify a URL hostname by its text alone (IP literal or reserved name). Null = needs DNS. */
function classifyHostnameText(host: string): AddressKind | null {
  const ipKind = classifyAddress(host);
  if (ipKind) return ipKind;
  if (LOOPBACK_NAMES.has(host) || host.endsWith('.localhost')) return 'loopback';
  if (BLOCKED_HOSTNAMES.has(host)) return 'private';
  if (!host.includes('.')) return 'private'; // single-label names resolve via local search domains
  if (PRIVATE_NAME_SUFFIXES.some((sfx) => host.endsWith(sfx))) return 'private';
  return null;
}

export interface UrlPolicy {
  /** Permit loopback (127.0.0.0/8, ::1, localhost) — e.g. a local Ollama server. Other private ranges stay blocked. */
  allowLocalhost?: boolean;
}

export function validateUrl(urlStr: unknown, fieldName = 'url', options?: UrlPolicy): string {
  if (typeof urlStr !== 'string' || urlStr.length === 0) {
    throw new ValidationError(`${fieldName} must be a non-empty string`);
  }
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new ValidationError(`${fieldName} is not a valid URL`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError(`${fieldName} must use http or https scheme`);
  }

  // The WHATWG URL parser already turns "0x7f.1", "2130706433" etc. into
  // dotted IPv4 and compresses IPv6, so we classify the normalized hostname.
  const host = normalizeHostname(parsed.hostname);
  if (!host) throw new ValidationError(`${fieldName} has an empty host`);
  const kind = classifyHostnameText(host);
  if (kind && !isAddressAllowed(kind, options?.allowLocalhost)) {
    throw new ValidationError(`${fieldName} must not point to a private/internal address`);
  }

  return urlStr;
}

/**
 * validateUrl() plus a DNS check: every address the hostname resolves to must
 * be allowed. Used before handing a URL to mcp-probe (which makes the actual
 * connection). For requests the dashboard makes itself, use safeFetch(), which
 * also checks the address at connect time.
 *
 * Fails closed: if the name cannot be resolved, the URL is refused.
 */
export async function assertResolvesPublic(urlStr: unknown, fieldName = 'url', options?: UrlPolicy): Promise<void> {
  validateUrl(urlStr, fieldName, options);
  const host = normalizeHostname(new URL(urlStr as string).hostname);
  if (classifyHostnameText(host)) return; // IP literal or reserved name — already decided
  let addresses: { address: string }[];
  try {
    addresses = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    throw new ValidationError(`${fieldName} host could not be resolved`);
  }
  if (addresses.length === 0) throw new ValidationError(`${fieldName} host could not be resolved`);
  for (const { address } of addresses) {
    const kind = classifyAddress(address) ?? 'private';
    if (!isAddressAllowed(kind, options?.allowLocalhost)) {
      throw new ValidationError(`${fieldName} resolves to a private/internal address`);
    }
  }
}

/**
 * Whether a URL is a local Ollama server: http(s) on localhost / 127.0.0.1 / [::1], port 11434.
 * Parses the URL so query strings or paths containing "localhost:11434" don't count.
 */
const OLLAMA_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

export function isLocalOllamaUrl(urlStr: unknown): boolean {
  if (typeof urlStr !== 'string') return false;
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const host = normalizeHostname(u.hostname);
    return OLLAMA_HOSTS.has(host) && u.port === '11434';
  } catch {
    return false;
  }
}

/** Origin (scheme://host:port) of an http(s) URL, or null when absent/invalid. */
export function urlOrigin(urlStr: unknown): string | null {
  if (typeof urlStr !== 'string' || !urlStr) return null;
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${normalizeHostname(u.hostname)}${u.port ? `:${u.port}` : ''}`;
  } catch {
    return null;
  }
}

// ─── Command & args validation (stdio) ────────────────────────────────

const SAFE_COMMAND_RE = /^[a-zA-Z0-9._\/-]+$/;

export function validateCommand(cmd: unknown): string {
  if (typeof cmd !== 'string' || cmd.length === 0) {
    throw new ValidationError('transport.command must be a non-empty string');
  }
  if (!SAFE_COMMAND_RE.test(cmd)) {
    throw new ValidationError('transport.command contains disallowed characters');
  }
  return cmd;
}

const DANGEROUS_ARG_CHARS = /[;|&`$(){}<>!]/;

export function validateArgs(args: unknown): string[] {
  if (!Array.isArray(args)) {
    throw new ValidationError('transport.args must be an array');
  }
  for (const arg of args) {
    if (typeof arg !== 'string') {
      throw new ValidationError('Each transport.args entry must be a string');
    }
    if (DANGEROUS_ARG_CHARS.test(arg)) {
      throw new ValidationError('transport.args contains disallowed shell metacharacters');
    }
  }
  return args as string[];
}

// ─── Composite server config validator ────────────────────────────────

export function validateServerConfig(body: Record<string, any>): void {
  validateServerName(body.name);

  if (!body.transport || typeof body.transport !== 'object') {
    throw new ValidationError('transport is required and must be an object');
  }

  const ttype = validateTransportType(body.transport.type);

  if (ttype === 'stdio') {
    validateCommand(body.transport.command);
    if (body.transport.args !== undefined) {
      validateArgs(body.transport.args);
    }
  } else {
    // http or sse — require a valid URL
    if (!body.transport.url) {
      throw new ValidationError('transport.url is required for http/sse transports');
    }
    validateUrl(body.transport.url, 'transport.url');
  }

  if (body.transport.env !== undefined) {
    validateEnv(body.transport.env);
  }
  if (body.transport.cwd !== undefined && typeof body.transport.cwd !== 'string') {
    throw new ValidationError('transport.cwd must be a string');
  }

  if (body.auth && typeof body.auth === 'object') {
    validateAuthType(body.auth.type);
    // Secrets must be literal strings. mcp-probe also accepts {"env": "NAME"}
    // references, which would let a request send this machine's environment
    // variables (API keys) to the server URL as credentials.
    for (const field of ['token', 'key', 'clientId', 'clientSecret'] as const) {
      if (body.auth[field] !== undefined && typeof body.auth[field] !== 'string') {
        throw new ValidationError(`auth.${field} must be a string`);
      }
    }
  }
}

/**
 * validateServerConfig() plus a DNS check of transport.url, so hostnames that
 * resolve to private addresses (e.g. 127.0.0.1.nip.io) are refused. mcp-probe
 * makes the actual connection, so this runs on save, inspect and before each run.
 */
export async function validateServerConfigResolved(body: Record<string, any>): Promise<void> {
  validateServerConfig(body);
  if (body.transport.type !== 'stdio') {
    await assertResolvesPublic(body.transport.url, 'transport.url');
  }
}

// Environment variables that change how a program loads code. Allowing them
// would turn any permitted command into arbitrary code execution.
const BLOCKED_ENV_KEYS = new Set([
  'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT',
  'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PERL5OPT', 'PERL5LIB',
  'RUBYOPT', 'RUBYLIB', 'BASH_ENV', 'ENV', 'PROMPT_COMMAND', 'SHELLOPTS',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'GIT_SSH_COMMAND',
  'PATH', 'IFS', 'ZDOTDIR', 'PYTHONUSERBASE', 'ELECTRON_RUN_AS_NODE',
  'NODE_EXTRA_CA_CERTS', 'NPM_CONFIG_SCRIPT_SHELL',
]);

export function validateEnv(env: unknown): void {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new ValidationError('transport.env must be an object of strings');
  }
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      throw new ValidationError(`transport.env.${key} must be a string`);
    }
    const upper = key.toUpperCase();
    if (BLOCKED_ENV_KEYS.has(upper) || upper.startsWith('DYLD_') || upper.startsWith('LD_')) {
      throw new ValidationError(`transport.env.${key} is not allowed`);
    }
  }
}

// ─── OAuth state HMAC signing ─────────────────────────────────────────

/**
 * Lazy-initialised secret for HMAC signing.
 * Persists for the lifetime of the server process.
 */
let _hmacSecret: string | null = null;
function getHmacSecret(): string {
  if (!_hmacSecret) {
    _hmacSecret = process.env.OAUTH_STATE_SECRET || randomBytes(32).toString('hex');
  }
  return _hmacSecret;
}

/** HMAC-SHA256 sign a state payload → `base64url_data.base64url_sig` */
export function signState(payload: Record<string, unknown>): string {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', getHmacSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

/** Verify HMAC signature and return decoded payload. Throws on tamper. */
export function verifyState(state: string): Record<string, unknown> {
  const dotIndex = state.lastIndexOf('.');
  if (dotIndex === -1) {
    throw new ValidationError('State signature verification failed');
  }
  const data = state.slice(0, dotIndex);
  const sig = state.slice(dotIndex + 1);
  const expected = createHmac('sha256', getHmacSecret()).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expected);
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    throw new ValidationError('State signature verification failed');
  }
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString());
  } catch {
    throw new ValidationError('State payload is corrupted');
  }
}

// ─── Rate limiting (token bucket) ─────────────────────────────────────

export class RateLimiter {
  private buckets = new Map<string, { tokens: number; lastRefill: number }>();
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor(
    private maxTokens: number,
    private refillRate: number, // tokens per second
  ) {
    // Auto-cleanup stale buckets every 60s
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, bucket] of this.buckets) {
        if (now - bucket.lastRefill > 120_000) this.buckets.delete(key);
      }
    }, 60_000);
    // Don't block process exit
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  /** Consume one token. Throws 429-friendly error if bucket is empty. */
  consume(key: string): void {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.maxTokens, lastRefill: now };
      this.buckets.set(key, bucket);
    }

    // Refill based on elapsed time
    const elapsed = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(this.maxTokens, bucket.tokens + elapsed * this.refillRate);
    bucket.lastRefill = now;

    if (bucket.tokens < 1) {
      throw new RateLimitError();
    }
    bucket.tokens -= 1;
  }
}

export class RateLimitError extends Error {
  constructor() {
    super('Too many requests — please slow down');
    this.name = 'RateLimitError';
  }
}

/** Shared rate limiters */
export const mutationLimiter = new RateLimiter(20, 2);
export const oauthLimiter = new RateLimiter(10, 1);

// ─── Header sanitization ──────────────────────────────────────────────

const BLOCKED_HEADERS = new Set([
  'host',
  'transfer-encoding',
  'content-length',
  'connection',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'keep-alive',
  'cookie',
  'set-cookie',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
]);

/** Strip dangerous/hop-by-hop headers before forwarding. */
export function sanitizeHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  if (!headers) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!BLOCKED_HEADERS.has(key.toLowerCase())) {
      result[key] = value;
    }
  }
  return result;
}

// ─── Error sanitization ───────────────────────────────────────────────

/** Return a safe error message: only expose ValidationError messages; generic for others. */
export function sanitizeErrorMessage(err: unknown): string {
  if (err instanceof ValidationError) return err.message;
  if (err instanceof RateLimitError) return err.message;
  return 'An internal error occurred';
}

/** Remove .stack from error objects to prevent information leakage. */
export function stripStackTrace(obj: unknown): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    return obj.map(stripStackTrace);
  }

  const record = obj as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'stack' && typeof value === 'string') continue;
    result[key] = typeof value === 'object' ? stripStackTrace(value) : value;
  }
  return result;
}
