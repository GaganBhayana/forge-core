import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, createSecretKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { FakeClock } from '../util/clock.ts';
import { isForgeError, type ForgeError } from '../util/errors.ts';
import type { Result } from '../util/result.ts';
import {
  APP_JWT_BACKDATE_SECONDS,
  APP_JWT_LIFETIME_SECONDS,
  createAppJwt,
  loadAppPrivateKey,
  type AppJwt,
  type AppJwtOptions,
} from './app-jwt.ts';

// Keys are generated per run so no private key, even a test one, is committed.
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PKCS8 = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PKCS1 = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const NOW = 1_700_000_000_000;
const clock = { now: () => NOW };

interface Decoded {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signed: Buffer;
  signature: Buffer;
}

function decode(token: string): Decoded {
  const parts = token.split('.');
  assert.equal(parts.length, 3);
  for (const part of parts) assert.match(part, /^[A-Za-z0-9_-]+$/, 'base64url without padding');
  const [header = '', payload = '', signature = ''] = parts;
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>,
    signed: Buffer.from(`${header}.${payload}`),
    signature: Buffer.from(signature, 'base64url'),
  };
}

function verifies(token: string, publicKey: KeyObject): boolean {
  const { signed, signature } = decode(token);
  return verify('sha256', signed, publicKey, signature);
}

function value(result: Result<AppJwt, ForgeError>): AppJwt {
  if (!result.ok) assert.fail(`expected ok, got ${result.error.message}`);
  return result.value;
}

function reasonOf(result: Result<unknown, ForgeError>): unknown {
  assert.equal(result.ok, false);
  if (result.ok) return undefined;
  assert.ok(isForgeError(result.error, 'INVALID_INPUT'));
  return result.error.details['reason'];
}

function jwt(overrides: Partial<AppJwtOptions> = {}): Result<AppJwt, ForgeError> {
  return createAppJwt({ appId: 12345, privateKey: PKCS8, clock, ...overrides });
}

test('signs an RS256 JWT that verifies with the public key', () => {
  const { token } = value(jwt());
  const decoded = decode(token);
  assert.deepEqual(decoded.header, { alg: 'RS256', typ: 'JWT' });
  assert.equal(decoded.signature.length, 256);
  assert.equal(verifies(token, rsa.publicKey), true);
  assert.equal(verifies(token, generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey), false);
});

test('sets iat 60 s back, exp 9 min ahead and iss to the App ID', () => {
  const result = value(jwt());
  const seconds = NOW / 1000;
  assert.deepEqual(decode(result.token).payload, {
    iat: seconds - 60,
    exp: seconds + 540,
    iss: 12345,
  });
  assert.equal(APP_JWT_BACKDATE_SECONDS + APP_JWT_LIFETIME_SECONDS, 600, 'GitHub allows at most 10 minutes');
  assert.equal(result.issuedAt, NOW - 60_000);
  assert.equal(result.expiresAt, NOW + 540_000);
});

test('rounds a mid-second time down to whole seconds', () => {
  const result = value(jwt({ clock: new FakeClock({ start: NOW + 999 }) }));
  const { payload } = decode(result.token);
  assert.equal(payload['iat'], NOW / 1000 - 60);
  assert.equal(payload['exp'], NOW / 1000 + 540);
  assert.equal(result.expiresAt, NOW + 540_000);
});

test('keeps a Client ID or numeric string as a string iss', () => {
  assert.equal(decode(value(jwt({ appId: 'Iv23liAbCdEf123456' })).token).payload['iss'], 'Iv23liAbCdEf123456');
  assert.equal(decode(value(jwt({ appId: 'Iv1.8a61f9b3a7aba766' })).token).payload['iss'], 'Iv1.8a61f9b3a7aba766');
  assert.equal(decode(value(jwt({ appId: '12345' })).token).payload['iss'], '12345');
  assert.equal(decode(value(jwt({ appId: String(Number.MAX_SAFE_INTEGER) })).token).payload['iss'], String(Number.MAX_SAFE_INTEGER));
  assert.equal(decode(value(jwt({ appId: 'x'.repeat(100) })).token).payload['iss'], 'x'.repeat(100));
});

test('uses the system clock by default', () => {
  const before = Math.floor(Date.now() / 1000);
  const { payload } = decode(value(createAppJwt({ appId: 1, privateKey: PKCS8 })).token);
  const after = Math.floor(Date.now() / 1000);
  const iat = payload['iat'] as number;
  assert.ok(iat >= before - 60 && iat <= after - 60, `iat ${iat} not within [${before - 60}, ${after - 60}]`);
});

test('accepts PKCS#1, a loaded KeyObject and the same key always gives the same token', () => {
  const fromPkcs1 = value(jwt({ privateKey: PKCS1 })).token;
  const loaded = loadAppPrivateKey(PKCS1);
  assert.ok(loaded.ok);
  const fromKeyObject = value(jwt({ privateKey: loaded.value })).token;
  assert.equal(verifies(fromPkcs1, rsa.publicKey), true);
  assert.equal(fromKeyObject, fromPkcs1);
  assert.equal(value(jwt()).token, fromPkcs1, 'PKCS#1 v1.5 signatures are deterministic');
});

test('accepts a key with escaped newlines and surrounding whitespace, as pasted into an env var', () => {
  const escaped = `  ${PKCS1.trim().replaceAll('\n', '\\n')}\n`;
  assert.ok(!escaped.trim().includes('\n'));
  assert.equal(verifies(value(jwt({ privateKey: escaped })).token, rsa.publicKey), true);
  const crlf = PKCS8.replaceAll('\n', '\r\n');
  assert.equal(verifies(value(jwt({ privateKey: crlf })).token, rsa.publicKey), true);
});

test('accepts a CRLF key with escaped line breaks, as JSON-escaped into a secret store', () => {
  const escaped = PKCS1.trim().replaceAll('\n', '\\r\\n');
  assert.ok(escaped.includes('\\r\\n') && !escaped.includes('\n'));
  assert.equal(verifies(value(jwt({ privateKey: escaped })).token, rsa.publicKey), true);
  const encrypted = rsa.privateKey.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'secret' }).toString();
  assert.equal(reasonOf(jwt({ privateKey: encrypted.trim().replaceAll('\n', '\\r\\n') })), 'key-encrypted');
});

test('rejects App IDs that are not positive integers or plain Client IDs', () => {
  const numbers = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53];
  // Env vars are strings, so digit strings must meet the same rule as numbers.
  const digitStrings = ['0', '-1', '-5', '007', '+1', '1.5', String(2 ** 53)];
  const notClientIds = ['', 'has space', 'a/b', 'x'.repeat(101), 'Iv1\n.x', '-', '.', '...', '_', '-Iv1', '.Iv1'];
  for (const appId of [...numbers, ...digitStrings, ...notClientIds]) {
    assert.equal(reasonOf(jwt({ appId })), 'app-id', String(appId));
  }
  assert.equal(reasonOf(jwt({ appId: null as unknown as number })), 'app-id');
});

test('rejects text that is not a private key PEM', () => {
  const publicPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const truncated = PKCS8.slice(0, PKCS8.length / 2);
  for (const privateKey of ['', '   ', 'not a key', publicPem, truncated, PKCS8.replace('PRIVATE KEY', 'CERTIFICATE')]) {
    assert.equal(reasonOf(jwt({ privateKey })), 'key-format', privateKey.slice(0, 40));
  }
  assert.equal(reasonOf(loadAppPrivateKey(undefined as unknown as string)), 'key-format');
});

test('rejects an encrypted PKCS#8 or PKCS#1 key with its own reason', () => {
  for (const type of ['pkcs8', 'pkcs1'] as const) {
    const encrypted = rsa.privateKey.export({ type, format: 'pem', cipher: 'aes-256-cbc', passphrase: 'secret' }).toString();
    assert.equal(reasonOf(jwt({ privateKey: encrypted })), 'key-encrypted', type);
    assert.equal(reasonOf(jwt({ privateKey: encrypted.trim().replaceAll('\n', '\\n') })), 'key-encrypted', `${type} escaped`);
  }
});

test('rejects keys that cannot sign RS256', () => {
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pss = generateKeyPairSync('rsa-pss', { modulusLength: 2048 });
  const ed = generateKeyPairSync('ed25519');
  for (const key of [ec.privateKey, pss.privateKey, ed.privateKey]) {
    assert.equal(reasonOf(jwt({ privateKey: key })), 'key-type', String(key.asymmetricKeyType));
    assert.equal(reasonOf(jwt({ privateKey: key.export({ type: 'pkcs8', format: 'pem' }).toString() })), 'key-type');
  }
  assert.equal(reasonOf(jwt({ privateKey: rsa.publicKey })), 'key-type');
  assert.equal(reasonOf(jwt({ privateKey: createSecretKey(Buffer.alloc(32)) })), 'key-type');
  assert.equal(reasonOf(jwt({ privateKey: createPublicKey(rsa.privateKey) })), 'key-type');
});

test('rejects RSA keys under 2048 bits', () => {
  const small = generateKeyPairSync('rsa', { modulusLength: 1024 });
  assert.equal(reasonOf(jwt({ privateKey: small.privateKey })), 'key-size');
  assert.equal(reasonOf(loadAppPrivateKey(small.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString())), 'key-size');
});

test('error messages and JSON never include key material', () => {
  const body = PKCS8.split('\n')[1] ?? '';
  assert.ok(body.length > 20);
  const broken = PKCS8.replace(body, body.split('').reverse().join(''));
  for (const result of [jwt({ privateKey: broken }), jwt({ privateKey: body }), jwt({ appId: body + ' ', privateKey: PKCS8 })]) {
    assert.equal(result.ok, false);
    if (result.ok) continue;
    const text = `${result.error.message} ${JSON.stringify(result.error)}`;
    assert.ok(!text.includes(body.slice(0, 16)), text);
    assert.ok(!text.includes('BEGIN'), text);
  }
});

test('throws for a clock that returns a non-finite time', () => {
  assert.throws(() => jwt({ clock: { now: () => Number.NaN } }), RangeError);
});
