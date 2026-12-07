/**
 * Tool Safety Classifier — 3-layer classification per architect review.
 *
 * Annotations are UNTRUSTED per spec. We use:
 * 1. Config override (authoritative, from user)
 * 2. Name-based heuristics (conservative)
 * 3. Annotation hint (unreliable, from server)
 *
 * Default posture: uncertain → treat as write
 */
import type { DiscoveredTool } from '../../client/mcp-client.js';
import type { ToolSafetyOverride } from '../../config/schema.js';

export type ToolSafetyClass = 'read' | 'write' | 'unknown';

// Name patterns that strongly suggest write operations
const WRITE_NAME_PATTERNS = [
  /^(create|delete|remove|drop|truncate|purge|write|update|insert|modify|set|add|put|post|patch|send|upload|push|move|rename|replace|destroy|kill|terminate|revoke|reset)/i,
  /(create|delete|remove|drop|write|update|insert|send|upload|push|destroy|kill|terminate)$/i,
];

// Verbs that mark a write operation wherever they appear as a whole word in
// the name ("AcmeCRM_Update_Lead_Status", "db_execute_query").
const WRITE_WORDS = new Set([
  'create', 'delete', 'remove', 'drop', 'truncate', 'purge', 'write', 'update', 'insert',
  'modify', 'set', 'add', 'put', 'post', 'patch', 'send', 'upload', 'push', 'move',
  'rename', 'replace', 'destroy', 'kill', 'terminate', 'revoke', 'reset', 'upsert',
  'exec', 'execute', 'run', 'archive', 'cancel', 'approve', 'assign', 'transfer',
  'convert', 'merge', 'import', 'enable', 'disable', 'clear',
  'edit', 'change', 'mark', 'save', 'toggle', 'close', 'reopen', 'publish', 'unpublish',
  'share', 'subscribe', 'unsubscribe', 'sync', 'checkout', 'checkin', 'commit', 'deploy',
  'trigger', 'start', 'stop', 'restart', 'lock', 'unlock', 'grant', 'deny', 'untag', 'tag',
  'deactivate', 'activate', 'wipe', 'flush', 'alter', 'increment', 'decrement', 'schedule',
  'book', 'pay', 'refund', 'invite', 'submit',
]);

// Verbs that mark a read operation — only in the verb position of the name
// (see readVerbPosition), never as a trailing noun like "..._status" or "..._list".
const READ_WORDS = new Set([
  'get', 'list', 'read', 'fetch', 'search', 'find', 'query', 'lookup', 'show', 'describe',
  'inspect', 'count', 'check', 'view', 'retrieve', 'browse', 'export', 'download', 'ping',
  'health', 'status', 'version', 'info', 'echo', 'help', 'validate', 'verify', 'exists',
]);

/** Split a tool name into lowercase words: "AcmeCRM_getUserInfo" → acme, crm, get, user, info. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * The word in verb position: the first word, or — when the first word is not a
 * known verb and so looks like a vendor/product prefix — the word after that
 * prefix ("AcmeCRM_Get_Records" → get, "acmeGetRecords" → get).
 */
function verbWord(name: string): string | undefined {
  const words = nameWords(name);
  const first = words[0];
  if (first === undefined || READ_WORDS.has(first) || WRITE_WORDS.has(first)) return first;
  // With separators, the prefix is the whole first segment ("AcmeCRM_").
  const segments = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (segments.length > 1) return nameWords(segments[1])[0];
  return words[1];
}

export function classifyToolSafety(
  tool: DiscoveredTool,
  overrides?: ToolSafetyOverride,
): ToolSafetyClass {
  // Layer 1: Config override (highest priority)
  if (overrides) {
    if (overrides.readOnly.includes(tool.name)) return 'read';
    if (overrides.write.includes(tool.name)) return 'write';
  }

  // A server that declares a tool destructive (or not read-only) is believed:
  // trusting that hint can only make us more cautious, never less.
  if (tool.annotations?.destructiveHint === true) return 'write';
  if (tool.annotations?.readOnlyHint === false) return 'write';

  // Layer 2: Name-based heuristics. Write verbs are checked first, anywhere in
  // the name, so a trailing read-ish word ("..._Status") can't mask them.
  const words = nameWords(tool.name);
  if (words.some((w) => WRITE_WORDS.has(w))) return 'write';
  for (const pattern of WRITE_NAME_PATTERNS) {
    if (pattern.test(tool.name)) return 'write';
  }
  const verb = verbWord(tool.name);
  if (verb !== undefined && READ_WORDS.has(verb)) return 'read';

  // Layer 3: Annotation hint (untrusted — used only as tiebreaker)
  if (tool.annotations) {
    if (tool.annotations.readOnlyHint === true) return 'read';
  }

  // Default: uncertain → write (conservative)
  return 'write';
}

/**
 * Determine if a tool is safe to call during testing.
 *
 * Only tools classified as 'read' are called unless the user opts in with
 * `defaults.allowWriteFuzzing: true` (or lists the tool in toolSafety.readOnly).
 */
export function isSafeToFuzz(
  tool: DiscoveredTool,
  overrides?: ToolSafetyOverride,
  allowWriteFuzzing = false,
): boolean {
  if (allowWriteFuzzing) return true;
  const safety = classifyToolSafety(tool, overrides);
  return safety === 'read';
}

/**
 * Raised (as a request error, never thrown into the transport) when a test
 * tries to call a tool that the safety policy does not allow.
 */
export class ToolCallBlockedError extends Error {
  constructor(public readonly toolName: string) {
    super(
      `Blocked call to "${toolName}": it may modify data. ` +
        'Set defaults.allowWriteFuzzing: true or list it in toolSafety.readOnly to allow it.',
    );
    this.name = 'ToolCallBlockedError';
  }
}

/**
 * Build a predicate that says whether a tools/call for `name` may be sent.
 * Tools the server did not advertise are allowed: calling them only tests
 * the server's error handling.
 */
export function buildToolCallPolicy(
  tools: DiscoveredTool[],
  overrides?: ToolSafetyOverride,
  allowWriteFuzzing = false,
): (toolName: string) => boolean {
  const allowed = new Map<string, boolean>();
  for (const tool of tools) {
    allowed.set(tool.name, isSafeToFuzz(tool, overrides, allowWriteFuzzing));
  }
  return (toolName: string) => allowed.get(toolName) ?? true;
}
