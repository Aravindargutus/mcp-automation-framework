/**
 * API Route: POST /api/llm-config/test
 * Tests LLM connectivity with a minimal call.
 */
import { NextResponse } from 'next/server';
import { getLLMConfig } from '@/lib/llm-store';
import { oauthLimiter, RateLimitError, ValidationError, isLocalOllamaUrl, normalizeHostname } from '@/lib/security';
import { safeFetch } from '@/lib/safe-fetch';

/** Short, fixed message for a failed LLM call — never echo the response body. */
function httpError(status: number): string {
  if (status === 401 || status === 403) return `API error ${status}: authentication failed. Check the API key.`;
  if (status === 404) return 'API error 404: endpoint or model not found. Check the base URL and model.';
  if (status === 429) return 'API error 429: rate limited by the provider.';
  return `API error ${status}`;
}

export async function POST() {
  try {
    oauthLimiter.consume('llm-config:test');
  } catch (err) {
    if (err instanceof RateLimitError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: 429 });
    }
    throw err;
  }

  const config = getLLMConfig();

  const isOllama = isLocalOllamaUrl(config?.baseUrl);

  if (!config?.enabled || (!config.apiKey && !isOllama)) {
    return NextResponse.json({ ok: false, error: 'LLM judge not configured' });
  }

  try {
    const host = normalizeHostname(new URL(config.baseUrl).hostname);
    const isAnthropic = host === 'anthropic.com' || host.endsWith('.anthropic.com');
    // Loopback is only reachable for a local Ollama server; private ranges never.
    const fetchOpts = { allowLocalhost: isOllama, fieldName: 'baseUrl', maxBytes: 262_144 };

    if (isAnthropic) {
      // Anthropic Messages API
      const res = await safeFetch(`${config.baseUrl.replace(/\/$/, '')}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': config.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: config.model,
          max_tokens: 10,
          messages: [{ role: 'user', content: 'Respond with: ok' }],
        }),
        signal: AbortSignal.timeout(15000),
      }, fetchOpts);

      if (!res.ok) {
        return NextResponse.json({ ok: false, error: httpError(res.status) });
      }

      const data = await res.json();
      return NextResponse.json({
        ok: true,
        model: data.model,
        tokensUsed: data.usage?.input_tokens + data.usage?.output_tokens,
      });
    } else {
      // OpenAI-compatible (including Ollama)
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (config.apiKey) {
        headers['Authorization'] = `Bearer ${config.apiKey}`;
      }
      const res = await safeFetch(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          max_tokens: 10,
          messages: [{ role: 'user', content: 'Respond with: ok' }],
        }),
        signal: AbortSignal.timeout(15000),
      }, fetchOpts);

      if (!res.ok) {
        return NextResponse.json({ ok: false, error: httpError(res.status) });
      }

      const data = await res.json();
      return NextResponse.json({
        ok: true,
        model: data.model,
        tokensUsed: data.usage?.total_tokens,
      });
    }
  } catch (err) {
    if (err instanceof ValidationError) {
      return NextResponse.json({ ok: false, error: err.message });
    }
    return NextResponse.json({
      ok: false,
      error: isOllama
        ? "Cannot connect to Ollama. Make sure it's running (ollama serve)"
        : 'Connection test failed. Please check your configuration.',
    });
  }
}
