import { createPrivateKey, KeyObject, sign } from 'node:crypto';
import { systemClock, type Clock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';

/** Seconds `iat` is set in the past, to allow for clock drift between us and GitHub. */
export const APP_JWT_BACKDATE_SECONDS = 60;

/** Seconds from now until `exp`. With the backdate the token spans 10 minutes, GitHub's maximum. */
export const APP_JWT_LIFETIME_SECONDS = 9 * 60;

/** Smallest RSA modulus accepted. GitHub issues 2048-bit App keys. */
export const MIN_APP_KEY_BITS = 2048;

/** Why an App JWT could not be made. Carried in `ForgeError.details.reason`. */
export type AppJwtFailureReason = 'app-id' | 'key-format' | 'key-encrypted' | 'key-type' | 'key-size';

/** Options for {@link createAppJwt}. */
export interface AppJwtOptions {
  /**
   * Sent as the `iss` claim: the numeric App ID, or the App's Client ID
   * (for example `Iv23li...`), which GitHub also accepts. A number stays a
   * number in the token and a string stays a string. A string of digits must
   * be a positive integer without leading zeros, like a numeric App ID.
   */
  readonly appId: number | string;
  /**
   * The App's private key: a PEM string (PKCS#1 `BEGIN RSA PRIVATE KEY`, as
   * GitHub downloads it, or PKCS#8) or a key from {@link loadAppPrivateKey}.
   * Pass a loaded key when signing often, to skip parsing the PEM each time.
   */
  readonly privateKey: string | KeyObject;
  /** Time source. Defaults to the system clock. */
  readonly clock?: Pick<Clock, 'now'>;
}

/** A signed App JWT and its validity window. */
export interface AppJwt {
  /** The compact JWT, for an `Authorization: Bearer` header. */
  readonly token: string;
  /** The `iat` claim, in milliseconds since the Unix epoch. */
  readonly issuedAt: number;
  /** The `exp` claim, in milliseconds since the Unix epoch. */
  readonly expiresAt: number;
}

/** GitHub Client IDs start with a letter (`Iv1.`, `Iv23li`); no leading `-` or `.`. */
const CLIENT_ID = /^[A-Za-z][A-Za-z0-9._-]{0,99}$/;
/** A numeric App ID given as a string, as it comes from an environment variable. */
const NUMERIC_ID = /^[1-9][0-9]*$/;
/** PKCS#8 `ENCRYPTED PRIVATE KEY` or a PKCS#1 key with an OpenSSL `Proc-Type: 4,ENCRYPTED` header. */
const ENCRYPTED_PEM = /-----BEGIN ENCRYPTED PRIVATE KEY-----|^Proc-Type:[ \t]*4,[ \t]*ENCRYPTED/m;
const HEADER = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));

/**
 * Parses and checks a GitHub App private key once, so it can be reused.
 *
 * Accepts PKCS#1 or PKCS#8 PEM. A key pasted into an environment variable
 * with literal `\n` (or `\r\n`) sequences instead of line breaks is accepted too. Returns
 * `INVALID_INPUT` with `details.reason` `key-format` (not a private key PEM),
 * `key-encrypted` (needs a passphrase), `key-type` (not RSA) or `key-size`
 * (under 2048 bits). Messages never include the key.
 */
export function loadAppPrivateKey(pem: string): Result<KeyObject, ForgeError> {
  if (typeof pem !== 'string') return failure('key-format', 'App private key must be a PEM string.');
  const text = normalisePem(pem);
  if (text === '') return failure('key-format', 'App private key is empty.');
  // Checked on the text: the error OpenSSL gives for a missing passphrase varies by version.
  if (ENCRYPTED_PEM.test(text)) {
    return failure('key-encrypted', 'App private key is encrypted; decrypt it before use.');
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: text, format: 'pem' });
  } catch {
    return failure('key-format', 'App private key is not a valid PEM private key.');
  }
  return checkKey(key);
}

/**
 * Creates a GitHub App JWT signed with RS256, for the `/app` endpoints and
 * for exchanging into installation tokens.
 *
 * `iat` is the current second minus {@link APP_JWT_BACKDATE_SECONDS} and
 * `exp` the current second plus {@link APP_JWT_LIFETIME_SECONDS}, so the
 * token is valid for 10 minutes and tolerates a minute of clock drift.
 * Returns `INVALID_INPUT` with `details.reason` `app-id` for an App ID
 * (number or digit string) that is not a positive integer or a Client ID
 * that does not start with a letter, or one of the key reasons from
 * {@link loadAppPrivateKey}. Throws a `RangeError` if the clock returns
 * a non-finite time, since that is a setup bug.
 */
export function createAppJwt(options: AppJwtOptions): Result<AppJwt, ForgeError> {
  const issuer = checkAppId(options.appId);
  if (!issuer.ok) return issuer;
  const key = options.privateKey instanceof KeyObject ? checkKey(options.privateKey) : loadAppPrivateKey(options.privateKey);
  if (!key.ok) return key;

  const now = (options.clock ?? systemClock).now();
  if (!Number.isFinite(now)) throw new RangeError(`Clock returned a non-finite time: ${now}`);
  const seconds = Math.floor(now / 1000);
  const iat = seconds - APP_JWT_BACKDATE_SECONDS;
  const exp = seconds + APP_JWT_LIFETIME_SECONDS;

  const signingInput = `${HEADER}.${base64url(JSON.stringify({ iat, exp, iss: issuer.value }))}`;
  const signature = sign('sha256', Buffer.from(signingInput), key.value).toString('base64url');
  return ok({ token: `${signingInput}.${signature}`, issuedAt: iat * 1000, expiresAt: exp * 1000 });
}

function checkAppId(appId: unknown): Result<number | string, ForgeError> {
  if (typeof appId === 'number') {
    if (Number.isSafeInteger(appId) && appId > 0) return ok(appId);
    return failure('app-id', 'App ID must be a positive integer.');
  }
  if (typeof appId === 'string') {
    if (NUMERIC_ID.test(appId) && Number.isSafeInteger(Number(appId))) return ok(appId);
    if (CLIENT_ID.test(appId)) return ok(appId);
  }
  return failure(
    'app-id',
    'App ID must be a positive integer, or a Client ID that starts with a letter and holds only letters, digits, ".", "_" and "-".',
  );
}

function checkKey(key: KeyObject): Result<KeyObject, ForgeError> {
  if (key.type !== 'private') return failure('key-type', 'App key must be a private key.');
  if (key.asymmetricKeyType !== 'rsa') {
    return failure('key-type', `App key must be an RSA key for RS256, got ${key.asymmetricKeyType ?? 'unknown'}.`);
  }
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < MIN_APP_KEY_BITS) {
    return failure('key-size', `App key must be at least ${MIN_APP_KEY_BITS} bits, got ${bits}.`);
  }
  return ok(key);
}

/** Trims the PEM and turns literal `\r\n` or `\n` escapes into line breaks when it has none. */
function normalisePem(pem: string): string {
  const text = pem.trim();
  return text.includes('\n') ? text : text.replaceAll('\\r\\n', '\n').replaceAll('\\n', '\n');
}

function base64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function failure(reason: AppJwtFailureReason, message: string): Result<never, ForgeError> {
  return err(new ForgeError('INVALID_INPUT', message, { details: { reason } }));
}
