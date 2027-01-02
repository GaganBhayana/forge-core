import { ForgeError, err, ok, type Result } from 'forge-core';
import type { HttpClient } from 'forge-core/http';
import { object, parse, string } from 'forge-core/schema';

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** The part of the registry's answer this example reads; other keys are dropped. */
const latestManifest = object({
  version: string({ min: 5, max: 256, pattern: /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?/ }),
});

/**
 * Reads the version the npm registry tags `latest` for a package. The client returns any
 * HTTP status as a success, so this function decides what a 404 means; transport
 * failures (network, timeout, an oversized body) arrive as errors and pass through.
 * The body is untrusted, so its `version` is checked with a schema before it is returned.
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
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return err(new ForgeError('UPSTREAM', 'npm registry sent something other than JSON'));
  }
  const manifest = parse(latestManifest, json);
  return manifest.ok ? ok(manifest.value.version) : err(new ForgeError('UPSTREAM', 'npm registry sent an unexpected answer'));
}
