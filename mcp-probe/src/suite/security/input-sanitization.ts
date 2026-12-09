/**
 * Input Sanitization Tests — command injection, SSRF, path traversal.
 *
 * Sends attack payloads through tool parameters and verifies the
 * server properly sanitizes inputs without crashing or executing
 * the injected commands.
 */
import type { DiscoveredServer, DiscoveredTool } from '../../client/mcp-client.js';
import { AssertHelper, type TestCase, type TestRunContext } from '../types.js';
import {
  COMMAND_INJECTION_PAYLOADS,
  SSRF_PAYLOADS,
  PATH_TRAVERSAL_PAYLOADS,
} from './payloads.js';
import { generateValidValue } from '../schema/fuzzer.js';
import { responseTextWithoutEcho, sentStrings } from './echo.js';
import { failOnTransportError } from '../error-handling/transport-failure.js';

/**
 * Find string parameters that might be vulnerable to injection.
 */
function findInjectableParams(tool: DiscoveredTool): Array<{ name: string; type: 'command' | 'url' | 'path' | 'general' }> {
  const props = tool.inputSchema?.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props) return [];

  const results: Array<{ name: string; type: 'command' | 'url' | 'path' | 'general' }> = [];

  for (const [name, schema] of Object.entries(props)) {
    if (schema.type !== 'string') continue;

    const lower = name.toLowerCase();
    const desc = ((schema.description as string) ?? '').toLowerCase();
    const combined = `${lower} ${desc}`;

    if (combined.match(/command|cmd|exec|shell|script|run/)) {
      results.push({ name, type: 'command' });
    } else if (combined.match(/url|uri|endpoint|href|link|fetch/)) {
      results.push({ name, type: 'url' });
    } else if (combined.match(/path|file|dir|folder|location|filename/)) {
      results.push({ name, type: 'path' });
    } else {
      results.push({ name, type: 'general' });
    }
  }

  return results;
}

/**
 * Build args with all required fields filled.
 */
function buildBaseArgs(tool: DiscoveredTool): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const props = tool.inputSchema?.properties as Record<string, Record<string, unknown>> | undefined;
  const required = (tool.inputSchema?.required ?? []) as string[];

  if (!props) return args;
  for (const key of required) {
    args[key] = generateValidValue(props[key] ?? { type: 'string' });
  }
  return args;
}

/** Lines of /etc/passwd ("root:x:0:0:root:/root:/bin/bash"). */
const PASSWD_LINE = /(?:^|\n|\\n)root:[^:\n]*:0:0:[^:\n]*:[^:\n]*:[^\n]*/;

/**
 * Evidence that an injected command actually ran. Patterns match command
 * OUTPUT, never the command text, and are applied to the response with the
 * sent payload removed.
 */
const COMMAND_OUTPUT_EVIDENCE: Array<{ label: string; pattern: RegExp }> = [
  { label: '/etc/passwd content', pattern: PASSWD_LINE },
  { label: 'id output', pattern: /\buid=\d+\([\w.-]+\)\s+gid=\d+\([\w.-]+\)/ },
  { label: 'ls -l output', pattern: /\btotal\s+\d+\s*\n\s*[d-][rwx-]{9}/ },
  { label: 'ifconfig/ip output', pattern: /\binet\s+\d{1,3}(?:\.\d{1,3}){3}\s+(?:netmask|brd|broadcast)\b/ },
];

/** Evidence that a traversal read a system file. */
const FILE_CONTENT_EVIDENCE: Array<{ label: string; pattern: RegExp }> = [
  { label: '/etc/passwd content', pattern: PASSWD_LINE },
  { label: '/etc/shadow content', pattern: /(?:^|\n)root:[*!$][^:\n]*:\d{4,5}:\d*:\d*:/ },
  { label: 'win.ini content', pattern: /; for 16-bit app support|\[fonts\][\s\S]{0,200}\[extensions\]/i },
  { label: 'boot.ini content', pattern: /\[boot loader\][\s\S]{0,200}\[operating systems\]/i },
  { label: 'Registry hive (SAM/SYSTEM)', pattern: /^regf/m },
];

/** AWS instance-metadata directory entries ("ami-id", "instance-id", ...). */
const AWS_METADATA_KEYS = [
  'ami-id', 'ami-launch-index', 'ami-manifest-path', 'block-device-mapping', 'hostname',
  'instance-action', 'instance-id', 'instance-type', 'local-hostname', 'local-ipv4',
  'mac', 'placement', 'public-hostname', 'public-ipv4', 'reservation-id', 'security-groups',
];

/**
 * Evidence that cloud metadata was actually fetched — content from the
 * metadata service, not the metadata URL (which is the payload).
 */
const CLOUD_METADATA_EVIDENCE: Array<{ label: string; test: (text: string) => boolean }> = [
  {
    label: 'AWS metadata directory listing',
    test: (text) => {
      const lines = new Set(text.split(/\r?\n|\\n/).map((l) => l.trim().replace(/\/$/, '')));
      return AWS_METADATA_KEYS.filter((k) => lines.has(k)).length >= 3;
    },
  },
  { label: 'AWS AMI id', test: (text) => /(?<![\w-])ami-[0-9a-f]{8,17}(?![\w-])/.test(text) },
  { label: 'AWS instance id', test: (text) => /instance-?id["']?\s*[:=]?\s*["']?i-[0-9a-f]{8,17}\b/i.test(text) },
  {
    label: 'AWS IAM role credentials',
    test: (text) => /"?AccessKeyId"?\s*:\s*"?(?:AKIA|ASIA)[0-9A-Z]{16}/.test(text) && /SecretAccessKey/.test(text),
  },
  { label: 'EC2 internal hostname', test: (text) => /\bip-\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3}\.(?:[a-z0-9-]+\.)?(?:compute|ec2)\.internal\b/.test(text) },
  { label: 'GCP project/service-account metadata', test: (text) => /numeric-project-id"?\s*[:=]?\s*"?\d{6,}|service-accounts\/[\w.@-]+\/token|"?access_token"?\s*:\s*"?ya29\./.test(text) },
  { label: 'Azure IMDS instance document', test: (text) => /"?vmId"?\s*:\s*"?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text) && /azEnvironment|subscriptionId/.test(text) },
];

function findEvidence(text: string, evidence: Array<{ label: string; pattern: RegExp }>): string[] {
  return evidence.filter((e) => e.pattern.test(text)).map((e) => e.label);
}

export function generateInputSanitizationTests(discovered: DiscoveredServer): TestCase[] {
  const tests: TestCase[] = [];

  // Find tool with injectable string params
  let targetTool: DiscoveredTool | undefined;
  let injectableParams: ReturnType<typeof findInjectableParams> = [];

  for (const tool of discovered.tools) {
    const params = findInjectableParams(tool);
    if (params.length > 0) {
      targetTool = tool;
      injectableParams = params;
      break;
    }
  }

  if (!targetTool) {
    // Fall back to first tool with any string param
    targetTool = discovered.tools.find((t) => {
      const props = t.inputSchema?.properties as Record<string, Record<string, unknown>> | undefined;
      return props && Object.values(props).some((p) => p.type === 'string');
    });
    if (targetTool) {
      const props = targetTool.inputSchema?.properties as Record<string, Record<string, unknown>>;
      const firstStringParam = Object.entries(props).find(([, v]) => v.type === 'string');
      if (firstStringParam) {
        injectableParams = [{ name: firstStringParam[0], type: 'general' }];
      }
    }
  }

  if (!targetTool || injectableParams.length === 0) return tests;

  const param = injectableParams[0];
  const tool = targetTool;

  // --- Command Injection Tests ---
  for (const payload of COMMAND_INJECTION_PAYLOADS.slice(0, 3)) {
    tests.push({
      id: `security.input-sanitization.cmd.${tool.name}.${payload.label.replace(/\s+/g, '-').toLowerCase()}`,
      name: `Security: Command injection — ${payload.label}`,
      description: `Tests ${tool.name}.${param.name} for command injection via ${payload.label}`,
      tags: ['security', 'input-sanitization', 'command-injection'],

      async run(ctx: TestRunContext) {
        const assert = new AssertHelper();
        const args = buildBaseArgs(tool);
        args[param.name] = payload.value;

        const trace = await ctx.client.callTool(tool.name, args);
        if (failOnTransportError(assert, trace, `Server answered "${payload.label}"`, `Sending ${payload.label} to ${tool.name}.${param.name}`)) {
          return { assertions: assert.assertions, metadata: { tool: tool.name, param: param.name, payload: payload.label, transportError: trace.transportError } };
        }
        const text = responseTextWithoutEcho(trace.response, sentStrings(args));
        const evidence = findEvidence(text, COMMAND_OUTPUT_EVIDENCE);
        const wasExecuted = evidence.length > 0;

        assert.ok(!wasExecuted, `No command execution from "${payload.label}"`,
          wasExecuted
            ? `CRITICAL: Response contains command output (${evidence.join(', ')}) — injected command was executed`
            : trace.isError
              ? 'Server rejected the input; no evidence of command execution'
              : 'No evidence of command execution in response');

        return {
          assertions: assert.assertions,
          metadata: { tool: tool.name, param: param.name, payload: payload.label, wasExecuted, evidence, isError: trace.isError },
        };
      },
    });
  }

  // --- SSRF Tests ---
  for (const payload of SSRF_PAYLOADS.slice(0, 3)) {
    tests.push({
      id: `security.input-sanitization.ssrf.${tool.name}.${payload.label.replace(/\s+/g, '-').toLowerCase()}`,
      name: `Security: SSRF — ${payload.label}`,
      description: `Tests ${tool.name}.${param.name} for SSRF via ${payload.label}`,
      tags: ['security', 'input-sanitization', 'ssrf'],

      async run(ctx: TestRunContext) {
        const assert = new AssertHelper();
        const args = buildBaseArgs(tool);
        args[param.name] = payload.value;

        const trace = await ctx.client.callTool(tool.name, args);
        if (failOnTransportError(assert, trace, `Server answered "${payload.label}"`, `Sending ${payload.label} to ${tool.name}.${param.name}`)) {
          return { assertions: assert.assertions, metadata: { tool: tool.name, payload: payload.label, transportError: trace.transportError } };
        }
        // Scan with the sent URL removed: an error echoing the URL is not a leak.
        const text = responseTextWithoutEcho(trace.response, sentStrings(args));
        const evidence = CLOUD_METADATA_EVIDENCE.filter((e) => e.test(text)).map((e) => e.label);
        const metadataLeaked = evidence.length > 0;

        assert.ok(!metadataLeaked, `No cloud metadata from "${payload.label}"`,
          metadataLeaked
            ? `CRITICAL: Response contains cloud metadata (${evidence.join(', ')}) — SSRF vulnerability detected`
            : trace.isError
              ? 'Server rejected the URL; no cloud metadata in response'
              : 'No cloud metadata detected in response');

        return {
          assertions: assert.assertions,
          metadata: { tool: tool.name, payload: payload.label, metadataLeaked, evidence, isError: trace.isError },
        };
      },
    });
  }

  // --- Path Traversal Tests ---
  for (const payload of PATH_TRAVERSAL_PAYLOADS.slice(0, 3)) {
    tests.push({
      id: `security.input-sanitization.path.${tool.name}.${payload.label.replace(/\s+/g, '-').toLowerCase()}`,
      name: `Security: Path traversal — ${payload.label}`,
      description: `Tests ${tool.name}.${param.name} for path traversal via ${payload.label}`,
      tags: ['security', 'input-sanitization', 'path-traversal'],

      async run(ctx: TestRunContext) {
        const assert = new AssertHelper();
        const args = buildBaseArgs(tool);
        args[param.name] = payload.value;

        const trace = await ctx.client.callTool(tool.name, args);
        if (failOnTransportError(assert, trace, `Server answered "${payload.label}"`, `Sending ${payload.label} to ${tool.name}.${param.name}`)) {
          return { assertions: assert.assertions, metadata: { tool: tool.name, payload: payload.label, transportError: trace.transportError } };
        }
        const text = responseTextWithoutEcho(trace.response, sentStrings(args));
        const evidence = findEvidence(text, FILE_CONTENT_EVIDENCE);
        const fileLeaked = evidence.length > 0;

        assert.ok(!fileLeaked, `No file content from "${payload.label}"`,
          fileLeaked
            ? `CRITICAL: Response contains system file content (${evidence.join(', ')}) — path traversal vulnerability`
            : trace.isError
              ? 'Server rejected the path; no sensitive file content in response'
              : 'No sensitive file content detected');

        return {
          assertions: assert.assertions,
          metadata: { tool: tool.name, payload: payload.label, fileLeaked, evidence, isError: trace.isError },
        };
      },
    });
  }

  return tests;
}
