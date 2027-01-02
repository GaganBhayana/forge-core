import { ForgeError, err, ok, type Result } from 'forge-core';
import type { HttpClient } from 'forge-core/http';

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/**
 * Reads the version the npm registry tags `latest` for a package. The client returns any
 * HTTP status as a success, so this function decides what a 404 means; transport
 * failures (network, timeout, an oversized body) arrive as errors and pass through.
 */
export async function latestVersion(http: HttpClient, name: string): Promise<Result<string, ForgeError>> {
  if (name.length > 214 || !PACKAGE_NAME.test(name)) return err(new ForgeError('INVALID_INPUT', 'not a valid npm package name'));
  const path = name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  const response = await http.request({
    method: 'GET',
    url: `https://registry.npmjs.org/${path}/latest`,
    headers: { accept: 'application/json' },
    maxResponseBytes: 1_000_000,
  });
  if (!response.ok) return response;
  const { status, body } = response.value;
  if (status === 404) return err(new ForgeError('NOT_FOUND', `no package ${name} on npm`));
  if (status !== 200) return err(new ForgeError('UPSTREAM', `npm registry answered ${status}`));
  let version: unknown;
  try {
    version = (JSON.parse(body) as { version?: unknown }).version;
  } catch {
    version = undefined;
  }
  return typeof version === 'string' ? ok(version) : err(new ForgeError('UPSTREAM', 'npm registry sent an unexpected answer'));
}
