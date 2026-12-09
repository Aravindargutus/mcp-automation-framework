/**
 * LLM Intent Analyzer — implements the LLMIntentAnalyzer interface from piv-loop.ts.
 *
 * Three capabilities:
 *   1. planArgs()     — PRIMARY: generate full args from tool description + schema + context
 *   2. suggestArgs()  — LEGACY: fill missing required fields only (kept for interface compat)
 *   3. diagnoseError() — analyze a failure and suggest a fix
 */
import { LLMClient } from './client.js';
import type { LLMJudgeConfig } from '../config/schema.js';
import type { LLMIntentAnalyzer } from '../agentic/piv-loop.js';
import type { ChatMessage } from './types.js';
import {
  UNTRUSTED_DATA_RULE,
  buildSafeOutputContext,
  capSchema,
  maskArgsForLLM,
  maskServerData,
  truncateText,
  wrapUntrusted,
} from './untrusted-data.js';

/** Caps for the parts of a prompt that are not the output store (which has its own cap). */
const MAX_ARGS_CHARS = 4000;
const MAX_ERROR_CHARS = 1500;
const MAX_DESCRIPTION_CHARS = 2000;
const MAX_NAME_CHARS = 200;

function capJSON(value: unknown, max: number): string {
  return truncateText(JSON.stringify(value, null, 2) ?? 'null', max);
}

const PLAN_ARGS_SYSTEM_PROMPT = `You are an API testing agent generating the REQUEST BODY for MCP tool calls.
Your goal is to produce a realistic "body" argument object that will make this API call succeed.

CRITICAL RULES:
1. ONLY generate the "body" field. Do NOT generate path_variables, query_params, or headers —
   those are URL routing parameters handled by the workflow engine. Your output will be IGNORED
   for path_variables, query_params, and headers.
2. For body arrays (data, tags, modules, users, territories, fields, layouts, etc.):
   always include at least one item with ALL required fields filled.
3. For body objects with NO "required" array or no "properties": infer the needed structure
   from the tool name and description. E.g., "Create Users" needs body.users[{...}],
   "Create Territories" needs body.territories[{...}].
4. Use "MCPProbeTest" prefix for name/label/title fields to make test data recognizable.
5. For email fields: use "mcpprobe_test@example.com"
6. For enum fields: pick the first valid value.
7. For date-time fields: use "2025-01-15T10:00:00+00:00"
8. For ID fields in body: only "createdRecordId" has a value you may use (it is the record this
   run created). Other ID keys are listed by name only; their values are withheld on purpose and
   are filled in by the workflow engine. If no usable ID is available, use "test-id-placeholder".
9. For COQL/SQL query fields: generate a valid query like "SELECT id, Full_Name FROM {entity} LIMIT 5"
10. For module/entity fields in body: use the provided entity name.
11. NEVER override fields already set in existingArgs — those come from inputMappings and are authoritative.
12. For search word/criteria fields: use "MCPProbeTest" as the search term.
13. Respect maxLength constraints on string fields (e.g., tag names ≤ 25 chars).
14. For phone fields: use "+1-555-0100"
15. SAMPLE DATA REFERENCE: If the workflow context lists "__sampleData__", it is a FORMAT SUMMARY
    of a real record from this API (values are masked). Each field shows its type, length and a
    shape where A = uppercase letter, a = lowercase letter, 9 = digit, punctuation kept
    (e.g. string(7) "Aa Aaaa" or "email-like"). Use it as your reference for field formats:
    - Generate test values that MATCH the shape (casing, separators, length range)
    - For name/label/title fields: follow the shape with "MCPProbeTest"-style content
    - For numeric fields: use a value with a similar number of digits
16. ${UNTRUSTED_DATA_RULE}

Respond ONLY with JSON: { "plannedArgs": { "body": {...} }, "confidence": 0.0-1.0, "reasoning": "brief explanation" }`;

export class LLMIntentAnalyzerImpl implements LLMIntentAnalyzer {
  private client: LLMClient;

  constructor(config: LLMJudgeConfig) {
    this.client = new LLMClient(config);
  }

  async planArgs(
    toolName: string,
    toolDescription: string,
    schema: Record<string, unknown>,
    operation: string,
    entity: string,
    stepDescription: string,
    availableOutputs: Record<string, unknown>,
    existingArgs: Record<string, unknown>,
  ): Promise<{ plannedArgs: Record<string, unknown>; confidence: number; reasoning: string }> {
    // Only ID names (values just for IDs this run created) and masked record
    // formats leave this process — never real records read from the server.
    const outputContext = Object.keys(availableOutputs).length > 0
      ? `\n\nWorkflow context from previous steps (IDs and field formats):\n${wrapUntrusted('workflow_context', buildSafeOutputContext(availableOutputs))}`
      : '\n\nNo IDs available from previous steps yet.';

    const existingContext = Object.keys(existingArgs).length > 0
      ? `\n\nAlready-resolved args (from inputMappings — DO NOT override these; withheld ID values are set by the workflow engine):\n${wrapUntrusted('resolved_args', capJSON(maskArgsForLLM(existingArgs, availableOutputs), MAX_ARGS_CHARS))}`
      : '';

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: PLAN_ARGS_SYSTEM_PROMPT,
      },
      {
        role: 'user',
        content: `Tool:\n${wrapUntrusted('tool_name', truncateText(toolName, MAX_NAME_CHARS))}\nTool Description:\n${wrapUntrusted('tool_description', truncateText(toolDescription || 'No description provided', MAX_DESCRIPTION_CHARS))}\nOperation: ${operation}\nEntity/Module:\n${wrapUntrusted('entity', truncateText(entity, MAX_NAME_CHARS))}\nStep Context:\n${wrapUntrusted('step_description', truncateText(stepDescription, MAX_DESCRIPTION_CHARS))}\nSchema:\n${wrapUntrusted('tool_schema', capSchema(schema))}${outputContext}${existingContext}`,
      },
    ];

    const result = await this.client.chatJSON<{
      plannedArgs: Record<string, unknown>;
      confidence: number;
      reasoning: string;
    }>(messages, { maxTokens: 2048, temperature: 0.1 });

    const data = result.data;

    // Validate plannedArgs is an object
    if (!data.plannedArgs || typeof data.plannedArgs !== 'object' || Array.isArray(data.plannedArgs)) {
      return { plannedArgs: {}, confidence: 0, reasoning: 'LLM returned invalid plannedArgs' };
    }

    return data;
  }

  async suggestArgs(
    toolName: string,
    description: string,
    schema: Record<string, unknown>,
    operation: string,
    entity: string,
  ): Promise<{ suggestedArgs: Record<string, unknown>; confidence: number; reasoning: string }> {
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: `You are an API testing expert. Given a tool's JSON Schema, suggest argument values for testing.

CRITICAL RULES:
- ONLY fill fields listed in "required" arrays — NEVER fill optional fields
- Use realistic but recognizable test values (prefix with "MCPProbeTest" where appropriate)
- For enum fields, pick the first value
- For module/entity fields, use the provided entity name
- For ID fields that reference other records, use placeholder "test-id-placeholder"
- For date-time fields, use a recent ISO timestamp
- For email fields, use "test@mcpprobe.dev"
- ${UNTRUSTED_DATA_RULE}

Respond ONLY with JSON: { "suggestedArgs": {...}, "confidence": 0.0-1.0, "reasoning": "brief explanation" }`,
      },
      {
        role: 'user',
        content: `Tool:\n${wrapUntrusted('tool_name', truncateText(toolName, MAX_NAME_CHARS))}\nOperation: ${operation}\nEntity:\n${wrapUntrusted('entity', truncateText(entity, MAX_NAME_CHARS))}\nDescription:\n${wrapUntrusted('tool_description', truncateText(description || 'No description', MAX_DESCRIPTION_CHARS))}\nSchema:\n${wrapUntrusted('tool_schema', capSchema(schema))}`,
      },
    ];

    const result = await this.client.chatJSON<{
      suggestedArgs: Record<string, unknown>;
      confidence: number;
      reasoning: string;
    }>(messages, { maxTokens: 1024, temperature: 0.1 });

    return result.data;
  }

  async diagnoseError(
    toolName: string,
    args: Record<string, unknown>,
    errorResponse: unknown,
    schema: Record<string, unknown>,
    availableOutputs?: Record<string, unknown>,
  ): Promise<{ diagnosis: string; suggestedFix?: Record<string, unknown>; shouldRetry: boolean }> {
    // Build output context for the LLM — show available IDs from previous steps
    const outputContext = availableOutputs && Object.keys(availableOutputs).length > 0
      ? `\n\nWorkflow context from previous steps (IDs and field formats):\n${wrapUntrusted('workflow_context', buildSafeOutputContext(availableOutputs))}`
      : '';
    // The server's error text may stay (truncated); record values inside it are masked.
    const errorText = truncateText(
      JSON.stringify(maskServerData(errorResponse, { isError: true, maxErrorChars: 500 })) ?? 'null',
      MAX_ERROR_CHARS,
    );

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: `You are an API debugging expert. Analyze this API call failure and suggest a fix.

Rules:
- If the error is an auth/permission issue, set shouldRetry: false (cannot fix by changing args)
- If the error is a validation issue with fixable args, provide suggestedFix with corrected top-level args
- Only suggest fixing required fields — never add optional fields
- suggestedFix should be a partial object that can be merged into the original args
- Never change ID fields, path_variables, query_params or headers — they are set by the workflow
  engine and any change to them is discarded. Fix other fields only.
- PATTERN_NOT_MATCHED / FIELDS_VALIDATION_ERROR: If the workflow context lists "__sampleData__",
  it is a masked format summary of a real record (A = uppercase, a = lowercase, 9 = digit).
  Generate values matching those shapes.
- ${UNTRUSTED_DATA_RULE}

Respond ONLY with JSON: { "diagnosis": "brief explanation", "suggestedFix": {...} or null, "shouldRetry": true/false }`,
      },
      {
        role: 'user',
        content: `Tool:\n${wrapUntrusted('tool_name', truncateText(toolName, MAX_NAME_CHARS))}\nArgs sent (withheld ID values are set by the workflow engine):\n${wrapUntrusted('args_sent', capJSON(maskArgsForLLM(args, availableOutputs), MAX_ARGS_CHARS))}\nError response:\n${wrapUntrusted('error_text', errorText)}\nTool schema:\n${wrapUntrusted('tool_schema', capSchema(schema))}${outputContext}`,
      },
    ];

    const result = await this.client.chatJSON<{
      diagnosis: string;
      suggestedFix?: Record<string, unknown>;
      shouldRetry: boolean;
    }>(messages, { maxTokens: 512, temperature: 0.1 });

    const data = result.data;

    // Validate suggestedFix is actually an object — LLM might return a string or other type
    if (data.suggestedFix !== undefined && data.suggestedFix !== null) {
      if (typeof data.suggestedFix !== 'object' || Array.isArray(data.suggestedFix)) {
        data.suggestedFix = undefined; // Discard invalid fix
      }
    }

    return data;
  }
}
