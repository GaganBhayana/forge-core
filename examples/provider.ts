import { ForgeError, err, type Result } from 'forge-core';
import { formatYamlError, parseYaml } from 'forge-core/config';
import { createFetchClient, type HttpClient } from 'forge-core/http';
import { createProvider, type ProviderSetup } from 'forge-core/llm';

/**
 * Builds the model provider from a config file such as:
 *
 *   provider: anthropic
 *   model: claude-sonnet-5-5
 *   apiKeyEnv: ANTHROPIC_API_KEY
 *   budget: { maxUsd: 0.5, maxTokens: 200000 }
 *   cache: { maxEntries: 500, ttlMs: 3600000 }
 */
export function providerFromYaml(
  text: string,
  http: HttpClient = createFetchClient(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Result<ProviderSetup, ForgeError> {
  const parsed = parseYaml(text);
  if (!parsed.ok) return err(new ForgeError('INVALID_INPUT', formatYamlError(parsed.error, '.forge-llm.yml')));
  return createProvider(parsed.value, { http, env });
}
