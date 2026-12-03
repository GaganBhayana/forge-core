import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERSION } from './index.ts';

test('exports a semver version string', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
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

test('exposes the REST client and the http namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.github.createGitHubRest, 'function');
  assert.equal(typeof forge.http.createFetchClient, 'function');
  assert.equal(typeof forge.http.FakeHttpClient, 'function');
});

test('exposes sticky comment upsert in the github namespace', async () => {
  const forge = await import('./index.ts');
  assert.equal(typeof forge.github.upsertStickyComment, 'function');
  assert.equal(forge.github.MAX_COMMENT_LENGTH, 65_536);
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
  assert.equal(forge.sandbox.DEFAULT_MAX_OUTPUT_BYTES, 1024 * 1024);
});
