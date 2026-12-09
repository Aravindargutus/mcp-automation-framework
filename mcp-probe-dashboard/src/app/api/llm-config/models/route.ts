/**
 * API Route: GET /api/llm-config/models
 * Proxies the Ollama /api/tags endpoint to list locally available models.
 * Avoids CORS issues and provides a consistent response format.
 */
import { NextResponse } from 'next/server';
import { getLLMConfig } from '@/lib/llm-store';
import { oauthLimiter, RateLimitError, ValidationError, isLocalOllamaUrl } from '@/lib/security';
import { safeFetch } from '@/lib/safe-fetch';

export async function GET(request: Request) {
  try {
    oauthLimiter.consume('llm-config:models');
  } catch (err) {
    if (err instanceof RateLimitError) {
      return NextResponse.json({ models: [], error: err.message }, { status: 429 });
    }
    throw err;
  }

  // Determine Ollama host: prefer query param (unsaved UI state), then stored config, then default
  const { searchParams } = new URL(request.url);
  const baseUrlParam = searchParams.get('baseUrl');

  // Allowlist: only a local Ollama server (localhost / 127.0.0.1 / [::1], port 11434).
  // Any other loopback host/port is refused so this route can't be used to probe
  // local services. The URL is parsed (not pattern-matched) and reduced to its origin.
  const sanitizeOllamaHost = (url: string): string | null => {
    const trimmed = url.trim();
    if (!isLocalOllamaUrl(trimmed)) return null;
    return new URL(trimmed).origin;
  };

  let ollamaHost = 'http://localhost:11434';
  if (baseUrlParam) {
    const safe = sanitizeOllamaHost(baseUrlParam);
    if (!safe) {
      return NextResponse.json({ models: [], error: 'Invalid Ollama host. Only a local Ollama URL (localhost:11434) is allowed.' }, { status: 400 });
    }
    ollamaHost = safe;
  } else {
    const config = getLLMConfig();
    if (config?.baseUrl) {
      ollamaHost = sanitizeOllamaHost(config.baseUrl) ?? 'http://localhost:11434';
    }
  }

  try {
    const res = await safeFetch(
      `${ollamaHost}/api/tags`,
      { signal: AbortSignal.timeout(5000) },
      { allowLocalhost: true, maxRedirects: 0, fieldName: 'baseUrl' },
    );

    if (!res.ok) {
      return NextResponse.json({
        models: [],
        error: `Ollama returned HTTP ${res.status}`,
      });
    }

    const data = await res.json();
    const models: string[] = (data.models ?? []).map(
      (m: { name?: string; model?: string }) => m.name ?? m.model ?? 'unknown',
    );

    return NextResponse.json({ models });
  } catch (err) {
    if (err instanceof ValidationError) {
      return NextResponse.json({ models: [], error: err.message }, { status: 400 });
    }
    const message = (err as Error)?.message ?? '';
    const code = (err as { code?: string })?.code ?? '';
    const isConnectionError =
      code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      (err as Error)?.name === 'AbortError' ||
      (err as Error)?.name === 'TimeoutError' ||
      message.includes('ECONNREFUSED') ||
      message.includes('ECONNRESET') ||
      message.includes('fetch failed') ||
      message.includes('aborted');

    return NextResponse.json({
      models: [],
      error: isConnectionError
        ? "Ollama is not running. Start it with 'ollama serve'"
        : 'Failed to fetch models from Ollama',
    });
  }
}
