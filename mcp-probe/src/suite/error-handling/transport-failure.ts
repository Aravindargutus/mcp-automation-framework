/**
 * Shared helpers for telling a server's answer apart from a failed request.
 *
 * MCPProbeClient.callTool never throws: a timeout or a dropped connection comes
 * back as a trace with isError: true AND transportError set. Tests that check
 * "the server handled this gracefully" must look at transportError, because
 * isError alone is also true for a hang or a crash.
 *
 * A call refused by the tool-call safety policy (ToolCallBlockedError) is not a
 * transport failure: the runner marks those tests skipped.
 */
import type { AssertHelper } from '../types.js';
import type { ToolCallTrace } from '../../client/mcp-client.js';
import type { RawResponse } from '../../client/raw-client.js';
import { ToolCallBlockedError } from '../schema/tool-safety.js';

export interface TransportFailure {
  message: string;
  timedOut: boolean;
}

/** Transport failure of a raw request (sendRequest/sendRaw), or undefined if the server answered or the call was blocked. */
export function rawTransportFailure(response: RawResponse): TransportFailure | undefined {
  if (!response.error || response.error instanceof ToolCallBlockedError) return undefined;
  return { message: response.error.message, timedOut: /timed out/i.test(response.error.message) };
}

/** True when the raw request was refused by the tool-call safety policy. */
export function wasBlocked(response: RawResponse): boolean {
  return response.error instanceof ToolCallBlockedError;
}

/** Human-readable explanation of a transport failure. */
export function describeTransportFailure(failure: TransportFailure): string {
  return failure.timedOut
    ? `no response before the request timeout (${failure.message}) — the server hung instead of returning a result or an error`
    : `transport failure (${failure.message}) — the server may have crashed or disconnected`;
}

/**
 * Record a failing (error-severity) assertion when the call never got an
 * answer from the server. Returns true when it did so.
 */
export function failOnTransportError(
  assert: AssertHelper,
  traceOrFailure: ToolCallTrace | TransportFailure | undefined,
  name: string,
  context: string,
): boolean {
  const failure = traceOrFailure && 'toolName' in traceOrFailure
    ? traceOrFailure.transportError
    : traceOrFailure;
  if (!failure) return false;
  assert.ok(false, name, `FAIL: ${context}: ${describeTransportFailure(failure)}`);
  return true;
}
