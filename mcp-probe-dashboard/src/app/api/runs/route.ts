import { NextResponse } from 'next/server';
import { startRun } from '@/lib/probe-client';
import { listRuns } from '@/lib/run-store';
import { getServer } from '@/lib/server-store';
import {
  validateServerConfigResolved,
  assertResolvesPublic,
  isLocalOllamaUrl,
  mutationLimiter,
  RateLimitError,
  ValidationError,
} from '@/lib/security';
import { getLLMConfig } from '@/lib/llm-store';

export async function GET() {
  const runs = listRuns().map((r) => ({
    runId: r.runId,
    status: r.status,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    progress: r.progress,
    report: r.report
      ? {
          duration: r.report.duration,
          servers: (r.report.servers as any[]).map((s) => ({
            serverName: s.serverName,
            score: s.score ?? null,
          })),
        }
      : undefined,
  }));
  return NextResponse.json(runs);
}

export async function POST(req: Request) {
  try {
    mutationLimiter.consume('runs:post');
  } catch (err) {
    if (err instanceof RateLimitError) {
      return NextResponse.json({ error: err.message }, { status: 429 });
    }
    throw err;
  }

  const body = await req.json();
  if (!body.servers?.length) {
    return NextResponse.json({ error: 'servers array is required' }, { status: 400 });
  }

  // Only run servers that were saved through the dashboard. Configs from the
  // request body are never executed directly: the frontend sends masked
  // copies, and running arbitrary configs would let a request start any command.
  const resolvedServers = [];
  for (const s of body.servers as Array<{ name?: unknown }>) {
    const stored = typeof s?.name === 'string' ? getServer(s.name) : undefined;
    if (!stored) {
      return NextResponse.json(
        { error: `Server "${String(s?.name)}" is not saved. Save it on the Servers page first.` },
        { status: 404 },
      );
    }
    resolvedServers.push(stored);
  }

  // Validate each server config
  try {
    for (const server of resolvedServers) {
      await validateServerConfigResolved(server);
    }
    // startRun() uses the saved LLM config when enabled; re-check its baseUrl too.
    const llmConfig = getLLMConfig();
    if (llmConfig?.enabled) {
      await assertResolvesPublic(llmConfig.baseUrl, 'llmConfig.baseUrl', {
        allowLocalhost: isLocalOllamaUrl(llmConfig.baseUrl),
      });
    }
  } catch (err) {
    if (err instanceof ValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json({ error: 'Invalid server configuration' }, { status: 400 });
  }

  const runId = await startRun({
    servers: resolvedServers,
    suites: body.suites,
  });
  return NextResponse.json({ runId });
}
