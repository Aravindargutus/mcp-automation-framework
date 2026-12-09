/**
 * Raw MCP Client — bypasses SDK validation for protocol conformance testing.
 *
 * The official SDK Client enforces protocol rules on the client side and won't
 * let you send malformed requests. This raw client writes directly to the
 * transport for testing server rejection behavior:
 *   - Null/missing IDs
 *   - Pre-initialization requests
 *   - Unknown methods
 *   - Malformed params
 */
import type { MCPTransport } from '../transport/types.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { ToolCallBlockedError } from '../suite/schema/tool-safety.js';

export interface RawResponse {
  message: JSONRPCMessage | null;
  error?: Error;
  durationMs: number;
}

export class RawMCPClient {
  private requestId = 0;
  private pendingRequests = new Map<
    string | number,
    { resolve: (msg: JSONRPCMessage) => void; reject: (err: Error) => void }
  >();
  private messageHandler: ((msg: JSONRPCMessage) => void) | null = null;
  private closeHandler: ((code?: number, signal?: string) => void) | null = null;

  /** Optional policy: returns false for tools/call targets that must not be sent. */
  private toolCallPolicy: ((toolName: string) => boolean) | undefined;
  /** Every tools/call the policy refused, in order. */
  readonly blockedToolCalls: string[] = [];

  constructor(private transport: MCPTransport) {}

  /** Install (or clear, with undefined) the tools/call safety policy. */
  setToolCallPolicy(policy: ((toolName: string) => boolean) | undefined): void {
    this.toolCallPolicy = policy;
  }

  /**
   * Attach event handlers to the transport.
   * Must be called after transport.connect().
   */
  attach(): void {
    this.messageHandler = (msg: JSONRPCMessage) => {
      // Try to match to a pending request by ID
      const msgAny = msg as Record<string, unknown>;
      const id = msgAny.id;
      if (id !== undefined && id !== null) {
        const pending = this.pendingRequests.get(id as string | number);
        if (pending) {
          this.pendingRequests.delete(id as string | number);
          pending.resolve(msg);
        }
      }
    };

    this.closeHandler = (_code?: number, signal?: string) => {
      // Reject all pending requests on transport close
      for (const [id, pending] of this.pendingRequests) {
        pending.reject(new Error(`Transport closed (signal: ${signal ?? 'none'})`));
        this.pendingRequests.delete(id);
      }
    };

    this.transport.on('message', this.messageHandler);
    this.transport.on('close', this.closeHandler);
  }

  /**
   * Detach event handlers from the transport.
   */
  detach(): void {
    if (this.messageHandler) {
      this.transport.off('message', this.messageHandler);
      this.messageHandler = null;
    }
    if (this.closeHandler) {
      this.transport.off('close', this.closeHandler);
      this.closeHandler = null;
    }

    // Reject remaining pending requests
    for (const [id, pending] of this.pendingRequests) {
      pending.reject(new Error('Client detached'));
      this.pendingRequests.delete(id);
    }
  }

  /**
   * Send a raw JSON-RPC message and wait for a response.
   * The message is sent exactly as-is — no validation.
   */
  async sendRaw(message: unknown, timeoutMs = 120_000): Promise<RawResponse> {
    const startTime = Date.now();

    // Safety gate: every tools/call passes through here, whichever helper sent it.
    const blocked = this.findBlockedToolCall(message);
    if (blocked !== null) {
      return { message: null, error: new ToolCallBlockedError(blocked), durationMs: 0 };
    }

    const id = message !== null && typeof message === 'object'
      ? (message as Record<string, unknown>).id
      : undefined;

    // If it's a notification (no id), just send without waiting
    if (id === undefined || id === null) {
      try {
        await this.transport.send(message as JSONRPCMessage);
      } catch (err) {
        return { message: null, error: err as Error, durationMs: Date.now() - startTime };
      }
      return { message: null, durationMs: Date.now() - startTime };
    }

    // Register pending request BEFORE sending so HTTP synchronous responses
    // aren't lost (HTTP transport emits 'message' inside send())
    const responsePromise = this.waitForResponse(id as string | number, timeoutMs);
    // Mark the rejection handled now: a transport 'close' or timeout may reject
    // it while send() is still in flight, or after a send failure when nobody
    // awaits it. The real outcome is still read by awaiting it below.
    responsePromise.catch(() => {});

    try {
      await this.transport.send(message as JSONRPCMessage);
    } catch (err) {
      // Settle the pending request now so its timer does not fire later.
      this.pendingRequests.get(id as string | number)?.reject(err as Error);
      this.pendingRequests.delete(id as string | number);
      return { message: null, error: err as Error, durationMs: Date.now() - startTime };
    }

    try {
      const response = await responsePromise;
      return { message: response, durationMs: Date.now() - startTime };
    } catch (err) {
      return { message: null, error: err as Error, durationMs: Date.now() - startTime };
    }
  }

  /**
   * Send a well-formed JSON-RPC request with auto-incrementing ID.
   */
  async sendRequest(method: string, params?: unknown, timeoutMs = 120_000): Promise<RawResponse> {
    const id = ++this.requestId;
    return this.sendRaw(
      {
        jsonrpc: '2.0',
        id,
        method,
        params: params ?? {},
      },
      timeoutMs,
    );
  }

  /**
   * Send a JSON-RPC notification (no id, no response expected).
   */
  async sendNotification(method: string, params?: unknown): Promise<void> {
    const message = { jsonrpc: '2.0', method, params: params ?? {} };
    // A blocked notification is simply not sent (it's recorded in blockedToolCalls).
    if (this.findBlockedToolCall(message) !== null) return;
    await this.transport.send(message as JSONRPCMessage);
  }

  /**
   * Check a message (or every element of a JSON-RPC batch) against the
   * tools/call policy. Records and returns the first refused tool name, or null.
   */
  private findBlockedToolCall(message: unknown): string | null {
    if (!this.toolCallPolicy) return null;
    const messages = Array.isArray(message) ? message : [message];
    for (const m of messages) {
      if (m === null || typeof m !== 'object') continue;
      const msg = m as Record<string, unknown>;
      if (msg.method !== 'tools/call') continue;
      const params = msg.params as Record<string, unknown> | null | undefined;
      const toolName = params && typeof params === 'object' ? params.name : undefined;
      if (typeof toolName === 'string' && !this.toolCallPolicy(toolName)) {
        this.blockedToolCalls.push(toolName);
        return toolName;
      }
    }
    return null;
  }

  /**
   * Generate the next request ID (useful for tests that need to predict IDs).
   */
  nextId(): number {
    return this.requestId + 1;
  }

  private waitForResponse(id: string | number, timeoutMs: number): Promise<JSONRPCMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request ${id} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRequests.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }
}
