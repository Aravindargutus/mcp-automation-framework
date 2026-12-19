/**
 * Stdio transport — manages a child process running an MCP server.
 *
 * Key design decisions (from architect review):
 * - Crash detection via child.on('exit') — aborts pending requests immediately
 * - Stderr capture (last 10KB) for diagnostics on crash
 * - Subprocess registry for cleanup on process.exit
 * - Proper shutdown: close stdin → SIGTERM → wait → SIGKILL
 * - On POSIX the server is spawned in its own process group (detached) and
 *   signals go to the whole group, so launcher wrappers (npx, uvx, shell
 *   scripts) cannot leave the real server orphaned.
 * - stdio pipe errors (EPIPE when the server dies) are handled, never thrown.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { MCPTransport, StdioTransportOptions, TransportEvents, TransportMetrics } from './types.js';

const DEFAULT_STDERR_LIMIT = 10 * 1024; // 10KB
const SIGTERM_GRACE_MS = 5_000;
const IS_WINDOWS = process.platform === 'win32';

function hasExited(child: ChildProcess): boolean {
  // No pid means spawn failed (ENOENT etc.): there is no process to wait for.
  return child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
}

/**
 * Signal the child and, on POSIX, its whole process group. Falls back to
 * child.kill() when the group signal fails (e.g. group already gone) or on
 * Windows, where negative pids are not supported.
 */
function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!IS_WINDOWS && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Group already gone or not a group leader — fall through
    }
  }
  if (hasExited(child)) return;
  try {
    child.kill(signal);
  } catch {
    // Already dead
  }
}

// Global subprocess registry — cleanup on unexpected exit
const activeProcesses = new Set<ChildProcess>();
function cleanupAllProcesses() {
  for (const proc of activeProcesses) {
    signalTree(proc, 'SIGKILL');
  }
  activeProcesses.clear();
}
process.on('exit', cleanupAllProcesses);
process.on('SIGINT', () => { cleanupAllProcesses(); process.exit(130); });
process.on('SIGTERM', () => { cleanupAllProcesses(); process.exit(143); });

export class StdioTransport implements MCPTransport {
  readonly type = 'stdio' as const;
  private child: ChildProcess | null = null;
  private buffer = '';
  private stderrBuffer = '';
  private handlers: Map<keyof TransportEvents, Set<(...args: unknown[]) => void>> = new Map();
  private _isConnected = false;
  private _metrics: TransportMetrics = {
    messagesSent: 0,
    messagesReceived: 0,
    bytesOut: 0,
    bytesIn: 0,
  };

  constructor(private options: StdioTransportOptions) {}

  get isConnected(): boolean {
    return this._isConnected;
  }

  get metrics(): TransportMetrics {
    return { ...this._metrics };
  }

  get stderr(): string {
    return this.stderrBuffer;
  }

  async connect(): Promise<void> {
    if (this.child) throw new Error('Already connected');

    const startTime = Date.now();

    const child = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own process group on POSIX so close() can signal the whole tree.
      detached: !IS_WINDOWS,
    });
    this.child = child;

    activeProcesses.add(child);

    // Pipe errors (EPIPE / ECONNRESET when the server dies) must never become
    // unhandled 'error' events — that would crash the whole probe. The 'exit'
    // handler below reports the server's death; send() rejects on its own.
    const onPipeError = (stream: string) => (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' || err.code === 'ECONNRESET' || err.code === 'ERR_STREAM_DESTROYED') return;
      this.emit('error', new Error(`Server ${stream} error: ${err.message}`));
    };
    child.stdin!.on('error', onPipeError('stdin'));
    child.stdout!.on('error', onPipeError('stdout'));
    child.stderr!.on('error', onPipeError('stderr'));

    // Stdout → parse JSON-RPC messages (newline-delimited JSON).
    // setEncoding uses a StringDecoder, so multi-byte UTF-8 characters split
    // across chunks are reassembled instead of corrupted.
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (text: string) => {
      this._metrics.bytesIn += Buffer.byteLength(text);
      this.buffer += text;
      this.processBuffer();
    });

    // Stderr → capture last N bytes for diagnostics
    const stderrLimit = this.options.stderrCaptureLimitBytes ?? DEFAULT_STDERR_LIMIT;
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (text: string) => {
      this.stderrBuffer += text;
      if (this.stderrBuffer.length > stderrLimit) {
        this.stderrBuffer = this.stderrBuffer.slice(-stderrLimit);
      }
    });

    // Crash detection — the critical fix from architect review
    child.on('exit', (code, signal) => {
      this._isConnected = false;
      activeProcesses.delete(child);
      this.emit('close', code ?? undefined, signal ?? undefined);
    });

    child.on('error', (err) => {
      this._isConnected = false;
      // A spawn failure emits 'error' but never 'exit', so deregister here too.
      if (hasExited(child)) activeProcesses.delete(child);
      this.emit('error', err);
    });

    // Wait for the process to be ready
    // We consider it ready when: process is spawned and has not immediately exited
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        cleanup();
        reject(new Error(`Failed to start server: ${err.message}`));
      };
      const onExit = (code: number | null) => {
        cleanup();
        reject(new Error(`Server exited immediately with code ${code}. stderr: ${this.stderrBuffer.slice(-500)}`));
      };
      let startupTimer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (startupTimer) clearTimeout(startupTimer);
        startupTimer = undefined;
        child.off('error', onError);
        child.off('exit', onExit);
      };

      child.on('error', onError);
      child.once('exit', onExit);

      // Give the process a brief moment to fail fast, then consider it connected
      startupTimer = setTimeout(() => {
        cleanup();
        this._isConnected = true;
        this._metrics.connectTime = Date.now() - startTime;
        resolve();
      }, 500);
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const child = this.child;
    if (child && hasExited(child)) {
      throw new Error(
        `Server process has exited (code ${child.exitCode ?? 'null'}, signal ${child.signalCode ?? 'none'})`,
      );
    }
    if (!child?.stdin?.writable || child.stdin.destroyed) {
      throw new Error('Transport not connected or stdin not writable');
    }

    const data = JSON.stringify(message) + '\n';
    this._metrics.bytesOut += Buffer.byteLength(data);
    this._metrics.messagesSent++;
    this._metrics.lastActivityAt = Date.now();

    return new Promise((resolve, reject) => {
      try {
        child.stdin!.write(data, (err) => {
          if (err) reject(new Error(`Failed to write to stdin: ${err.message}`));
          else resolve();
        });
      } catch (err) {
        reject(new Error(`Failed to write to stdin: ${(err as Error).message}`));
      }
    });
  }

  async close(): Promise<void> {
    if (!this.child) return;

    const child = this.child;
    this.child = null;
    this._isConnected = false;

    // Already exited: nothing to wait for. Still sweep the process group in
    // case a launcher exited and left the real server behind.
    if (hasExited(child)) {
      signalTree(child, 'SIGKILL');
      activeProcesses.delete(child);
      return;
    }

    // Graceful shutdown: close stdin → SIGTERM → wait → SIGKILL
    try {
      child.stdin?.end();
    } catch {
      // stdin may already be closed
    }

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        signalTree(child, 'SIGKILL');
        resolve();
      }, SIGTERM_GRACE_MS);

      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });

      signalTree(child, 'SIGTERM');
    });

    // The group leader is gone; make sure no member of its group outlives it.
    signalTree(child, 'SIGKILL');
    activeProcesses.delete(child);
  }

  kill(): void {
    if (this.child) {
      signalTree(this.child, 'SIGKILL');
      activeProcesses.delete(this.child);
      this.child = null;
      this._isConnected = false;
    }
  }

  on<K extends keyof TransportEvents>(event: K, handler: TransportEvents[K]): void {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler as (...args: unknown[]) => void);
  }

  off<K extends keyof TransportEvents>(event: K, handler: TransportEvents[K]): void {
    this.handlers.get(event)?.delete(handler as (...args: unknown[]) => void);
  }

  private emit<K extends keyof TransportEvents>(event: K, ...args: Parameters<TransportEvents[K]>): void {
    const handlers = this.handlers.get(event);
    if (handlers) {
      for (const handler of handlers) {
        try {
          handler(...(args as unknown[]));
        } catch (err) {
          console.error(`Error in ${event} handler:`, err);
        }
      }
    }
  }

  private processBuffer(): void {
    const lines = this.buffer.split('\n');
    // Keep the last incomplete line in the buffer
    this.buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const message = JSON.parse(trimmed) as JSONRPCMessage;
        this._metrics.messagesReceived++;
        this._metrics.lastActivityAt = Date.now();
        this.emit('message', message);
      } catch {
        // Non-JSON output (e.g. server debug logs) — ignore
      }
    }
  }
}
