import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { VERSION } from './index.ts';

test('exports a semver version string', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

test('VERSION matches package.json', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(VERSION, pkg.version);
});

test('CHANGELOG has a dated section for VERSION and a link for every version heading', async () => {
  const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const headings = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\] - \d{4}-\d{2}-\d{2}$/gm)].map((match) => match[1]);
  assert.equal(headings[0], VERSION, 'the newest dated section is the package version');
  const repo = 'https://github.com/GaganBhayana/forge-core';
  assert.ok(changelog.includes(`\n[Unreleased]: ${repo}/compare/v${VERSION}...HEAD\n`), '[Unreleased] compares from the newest version');
  for (const version of headings) {
    assert.ok(changelog.includes(`\n[${version}]: ${repo}/releases/tag/v${version}\n`), `[${version}] has a link definition`);
  }
});

test('exposes the utilities at the root and as the util namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.ok, 'function');
  assert.equal(typeof forge.ForgeError, 'function');
  assert.equal(forge.util.createLogger, forge.createLogger);
  assert.equal(forge.util.retry, forge.retry);
});

test('every subpath export resolves to the same module as its namespace', async () => {
  const forge = await import('./index.ts');
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
    exports: Record<string, unknown>;
  };
  const names = ['github', 'evidence', 'llm', 'sandbox', 'schema', 'util', 'http', 'queue', 'config'] as const;
  assert.deepEqual(
    Object.keys(pkg.exports).filter((key) => key !== '.' && key !== './package.json').sort(),
    names.map((name) => `./${name}`).sort(),
  );
  assert.equal(await import('forge-core'), forge);
  for (const name of names) {
    const entry: unknown = await import(`forge-core/${name}`);
    assert.deepEqual(Object.keys(entry as object).sort(), Object.keys(forge[name]).sort(), name);
    for (const [key, value] of Object.entries(forge[name])) {
      assert.equal((entry as Record<string, unknown>)[key], value, `${name}.${key}`);
    }
  }
});

test('exposes the github namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.github.verifySignature, 'function');
  assert.equal(forge.github.SIGNATURE_HEADER, 'x-hub-signature-256');
});

test('exposes webhook event parsing and dedup in the github namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.github.parseWebhookEvent, 'function');
  assert.equal(typeof forge.github.DeliveryDedupStore, 'function');
  assert.equal(forge.github.EVENT_HEADER, 'x-github-event');
});

test('exposes App JWT signing in the github namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.github.createAppJwt, 'function');
  assert.equal(typeof forge.github.loadAppPrivateKey, 'function');
  assert.equal(forge.github.APP_JWT_LIFETIME_SECONDS, 540);
});

test('exposes the installation token cache in the github namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.github.createInstallationTokenCache, 'function');
  assert.equal(forge.github.INSTALLATION_TOKEN_REFRESH_MS, 300_000);
});

test('exposes the REST client and the http namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.github.createGitHubRest, 'function');
  assert.equal(typeof forge.github.isBranchName, 'function');
  assert.equal(forge.github.MAX_COMMIT_FILES, 100);
  assert.equal(typeof forge.http.createFetchClient, 'function');
  assert.equal(typeof forge.http.FakeHttpClient, 'function');
});

test('exposes sticky comment upsert in the github namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.github.upsertStickyComment, 'function');
  assert.equal(forge.github.MAX_COMMENT_LENGTH, 65_536);
});

test('exposes the webhook app server in the github namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.github.createApp, 'function');
});

test('exposes the llm namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.llm.asUntrustedData, 'function');
  assert.equal(typeof forge.llm.BudgetLedger, 'function');
  assert.equal(typeof forge.llm.withBudget, 'function');
  assert.equal(typeof forge.llm.FakeLlmProvider, 'function');
});

test('exposes the sandbox namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.sandbox.createLocalRunner, 'function');
  assert.equal(typeof forge.sandbox.withRunLimits, 'function');
  assert.equal(forge.sandbox.DEFAULT_MAX_OUTPUT_BYTES, 1024 * 1024);
  assert.equal(typeof forge.sandbox.dockerRunArgs, 'function');
  assert.equal(forge.sandbox.DEFAULT_DOCKER_POLICY.network, 'none');
  assert.equal(typeof forge.sandbox.createDockerRunner, 'function');
  assert.equal(typeof forge.sandbox.createActionsDispatchRunner, 'function');
  assert.equal(forge.sandbox.CORRELATION_INPUT, 'correlation_id');
  assert.equal(typeof forge.sandbox.readZip, 'function');
  assert.equal(forge.sandbox.DEFAULT_ZIP_LIMITS.maxEntries, 1_000);
});

test('exposes the queue namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.queue.createMemoryQueue, 'function');
  assert.equal(forge.queue.MAX_JOB_KEY_LENGTH, 512);
});

test('exposes the config namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.config.parseYaml, 'function');
  assert.equal(typeof forge.config.loadConfig, 'function');
  assert.equal(forge.config.YAML_LIMITS.maxDepth, 32);
});
