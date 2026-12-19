/**
 * Network policy for connections mcp-probe makes on the dashboard's behalf.
 *
 * mcp-probe's HttpTransport and LLMClient default to global fetch (CLI
 * behaviour). In the dashboard every such request goes through safeFetch
 * instead: the resolved address is checked at connect time (defeats DNS
 * rebinding) and redirects are re-validated (or refused for POST), so a URL
 * that passed assertResolvesPublic() cannot be bent to 127.0.0.1 or
 * 169.254.169.254 later.
 */
import { isLocalOllamaUrl } from './security';
import { safeFetch } from './safe-fetch';

type ProbeModule = Pick<typeof import('mcp-probe'), 'setHttpTransportFetch' | 'setLLMClientFetch'>;

/** MCP server requests: public addresses only (same policy as validateServerConfig). */
export function mcpServerFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  return safeFetch(url, init, {
    fieldName: 'transport.url',
    // Tool calls can be slow; the probe client enforces its own request timeouts.
    timeoutMs: 300_000,
    maxBytes: 16 * 1_048_576,
  });
}

/** LLM requests: public addresses, plus loopback only for a local Ollama URL. No redirects. */
export function llmFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  return safeFetch(url, init, {
    fieldName: 'llmConfig.baseUrl',
    allowLocalhost: isLocalOllamaUrl(String(url)),
    maxRedirects: 0,
    timeoutMs: 120_000,
    maxBytes: 8 * 1_048_576,
  });
}

/** Route all of mcp-probe's HTTP traffic in this process through the guarded fetches. */
export function installProbeFetch(mod: ProbeModule): void {
  mod.setHttpTransportFetch(mcpServerFetch);
  mod.setLLMClientFetch(llmFetch);
}
