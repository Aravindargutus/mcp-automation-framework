/**
 * Mutation Guard — keeps workflow steps that change data pointed at records
 * this run created.
 *
 * Workflows run against live servers, and their output store also holds IDs
 * read from pre-existing (real) records: list/read steps record them as
 * `fetched_<family>_id`, and they are shared across entity workflows. Those
 * IDs are fine for reads, and for naming the PARENT/container a step works
 * inside (e.g. `path_variables.portal_id` when creating or updating a task in
 * that portal). They must never become the record a step modifies.
 *
 * Rules for mutating steps (every operation except create/read/list/search):
 *   - An input whose path is a parent reference may resolve from any key.
 *   - Every other ID input (the target) must come from 'createdRecordId',
 *     with no fallback keys.
 *   - The step needs at least one such target, and this run must actually
 *     have created a record. Otherwise it is skipped with a reason.
 */
import type { InputMapping, WorkflowStepDef } from './types.js';
import { extractResourceFamily, singularize } from './crud-patterns.js';
import type { DiscoveredTool } from '../../client/mcp-client.js';
import { classifyToolSafety } from '../schema/tool-safety.js';
import { hasCreatedRecordId, type IdRegistry } from './id-registry.js';

/** Store key holding the ID of the record this run's own create step made. */
export const CREATED_ID_KEY = 'createdRecordId';

const NON_MUTATING_OPERATIONS = new Set(['create', 'read', 'list', 'search']);

/**
 * True for steps that modify or act on an existing record: update, upsert,
 * delete, remove, tag, untag, assign and every non-CRUD ('other') tool.
 * 'create' is excluded: it makes a new record rather than targeting one.
 */
export function isMutatingOperation(operation: string): boolean {
  return !NON_MUTATING_OPERATIONS.has(operation);
}

/** Verbs and nouns that mark a tool as only reading data. */
const READ_ONLY_WORDS = new Set([
  'get', 'list', 'search', 'find', 'fetch', 'read', 'query', 'count', 'describe',
  'show', 'view', 'lookup', 'retrieve', 'info', 'status', 'preview', 'check',
]);

/** Words that mark a tool as changing data or triggering side effects. */
const WRITE_WORDS = new Set([
  'create', 'insert', 'add', 'update', 'upsert', 'modify', 'edit', 'patch', 'put', 'post',
  'set', 'delete', 'remove', 'destroy', 'purge', 'send', 'notify',
  'convert', 'transfer', 'merge', 'move', 'copy', 'clone', 'approve', 'reject',
  'publish', 'submit', 'execute', 'run', 'trigger', 'activate', 'deactivate', 'enable',
  'disable', 'reset', 'cancel', 'archive', 'restore', 'import', 'upload', 'share',
  'invite', 'mute', 'unmute', 'mark', 'close', 'assign', 'unassign', 'tag', 'untag',
  'schedule', 'start', 'stop', 'link', 'unlink', 'delink', 'attach', 'detach', 'sync',
  'mass', 'bulk', 'write', 'save', 'apply', 'revoke', 'grant',
]);

function nameWords(toolName: string): string[] {
  return toolName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

/**
 * True when a tool only reads data. Uses the same classifier as the test
 * suites' tool-call gate: server hints marking a tool destructive (or not
 * read-only) win, any write verb anywhere in the name means write, and a read
 * verb only counts in verb position ("Change_Lead_Status" is a write).
 */
export function isReadOnlyToolName(toolName: string, tool?: DiscoveredTool): boolean {
  return classifyToolSafety(tool ?? { name: toolName, inputSchema: {} }) === 'read';
}

/** Param families that always mean "the record itself", never a parent. */
const GENERIC_FAMILIES = new Set(['', 'id', 'ids', 'record', 'records', 'module', 'entity', 'object', 'item', 'resource']);

/** "portal_id" → "portal", "projectId" → "project", "id" → null. */
function familyFromParamName(paramName: string): string | null {
  const snake = paramName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const match = snake.match(/^(.+?)_ids?$/);
  if (!match) return null;
  return singularize(match[1]);
}

/** Words dropped when deriving a tool's own resource from its name (verbs, not nouns). */
const VERB_WORDS = new Set([
  ...[...READ_ONLY_WORDS, ...WRITE_WORDS].filter((w) => !['tag', 'status', 'info', 'mass', 'bulk'].includes(w)),
  'for', 'by', 'to', 'of', 'from', 'in', 'on', 'with', 'all', 'new', 'my',
]);

function nameNouns(step: WorkflowStepDef): string[] {
  return nameWords(step.toolName).filter((w) => !VERB_WORDS.has(w)).map(singularize);
}

/**
 * The step's primary resource families (entity hint, last noun, joined nouns):
 * the record type this run's createdRecordId stands for.
 */
function ownFamilies(step: WorkflowStepDef): string[] {
  const families: string[] = [];
  if (step.entityHint) families.push(extractResourceFamily(step.entityHint));
  const nouns = nameNouns(step);
  if (nouns.length > 0) {
    families.push(nouns[nouns.length - 1]);
    families.push(nouns.join('_'));
  }
  return families;
}

function isOwnFamily(family: string, step: WorkflowStepDef): boolean {
  return ownFamilies(step).some((own) => own === family || own.endsWith('_' + family));
}

/**
 * True when the tool name or entity hint mentions `family` anywhere, e.g.
 * 'task' for `Update_Task_Status`. Such an ID may be the record being
 * changed, so it is never treated as a parent reference (fails safe: it must
 * then come from createdRecordId or the step is skipped).
 */
function isNamedFamily(family: string, step: WorkflowStepDef): boolean {
  if (isOwnFamily(family, step)) return true;
  const nouns = nameNouns(step);
  if (nouns.includes(family)) return true;
  // Multi-word families ("sales_order") matched against consecutive nouns.
  return family.includes('_') && ('_' + nouns.join('_') + '_').includes('_' + family + '_');
}

/**
 * True when `paramPath` names the parent/container a step works inside, such
 * as `path_variables.portal_id` for a task tool. IDs of any resource named in
 * the tool name or entity hint (e.g. `task_id` for `Update_Task_Status`),
 * generic `id`/`record_id` params and every body/query path are not parent
 * references.
 */
export function isParentReferencePath(paramPath: string, step: WorkflowStepDef): boolean {
  const match = paramPath.match(/^(?:path_variables|path_params)\.([A-Za-z0-9_]+)$/);
  if (!match) return false;
  const family = familyFromParamName(match[1]);
  if (family === null || GENERIC_FAMILIES.has(family)) return false;
  return !isNamedFamily(family, step);
}

/**
 * True when the step may use `createdRecordId` as the ID for `family`: the
 * family is the generic record or the step's own resource.
 */
export function isCreatedRecordFamily(family: string, step: WorkflowStepDef): boolean {
  return GENERIC_FAMILIES.has(family) || isOwnFamily(family, step);
}

export interface GuardedInputs {
  /** Input mappings to resolve with (target mappings lose their fallbacks). */
  mappings: InputMapping[];
  /** Set when the step must not run. */
  skipReason?: string;
}

/**
 * Check a step's inputs against the rules above and return the mappings it
 * may resolve with. Non-mutating steps are returned unchanged.
 */
export function guardStepInputs(
  step: WorkflowStepDef,
  store: Map<string, unknown> | IdRegistry,
): GuardedInputs {
  if (step.skipReason) return { mappings: step.inputMappings, skipReason: step.skipReason };
  if (!isMutatingOperation(step.operation)) return { mappings: step.inputMappings };

  const mappings: InputMapping[] = [];
  const foreignTargets: string[] = [];
  let ownTargets = 0;

  for (const mapping of step.inputMappings) {
    if (isParentReferencePath(mapping.paramPath, step)) {
      mappings.push(mapping);
    } else if (mapping.fromOutput === CREATED_ID_KEY) {
      // Never fall back to a fetched ID for the record being modified.
      mappings.push({ paramPath: mapping.paramPath, fromOutput: CREATED_ID_KEY });
      ownTargets++;
    } else {
      foreignTargets.push(`${mapping.paramPath} ← ${mapping.fromOutput}`);
    }
  }

  if (foreignTargets.length > 0) {
    return {
      mappings,
      skipReason: `Skipped: ${step.operation} step would act on a record this run did not create `
        + `(${foreignTargets.join(', ')}); mutating steps only target records created by this run`,
    };
  }
  if (ownTargets === 0) {
    return {
      mappings,
      skipReason: `Skipped: ${step.operation} step has no ID input pointing at a record this run created`,
    };
  }
  if (!hasCreatedRecordId(store)) {
    return {
      mappings,
      skipReason: `Skipped: this run did not create a record for this ${step.operation} step to act on`,
    };
  }
  return { mappings };
}
