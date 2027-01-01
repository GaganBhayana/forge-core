import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import {
  array,
  boolean,
  enumOf,
  nullable,
  number,
  object,
  optional,
  parse,
  string,
  type Infer,
  type Schema,
  type SchemaIssue,
} from '../schema/schema.ts';
import type { HeaderValue } from './webhook.ts';

/** Header naming the event, for example `pull_request`. */
export const EVENT_HEADER = 'x-github-event';
/** Header holding the unique ID of one delivery. Redeliveries reuse it. */
export const DELIVERY_HEADER = 'x-github-delivery';

/** GitHub's documented cap on webhook payloads (25 MB). */
export const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;

/** Request headers as Node's `IncomingHttpHeaders` presents them. Names match case-insensitively. */
export type WebhookHeaders = Readonly<Record<string, HeaderValue>>;

/** Why a delivery could not be parsed. Carried in `ForgeError.details.reason`. */
export type WebhookParseFailureReason =
  | 'missing_event'
  | 'invalid_event'
  | 'missing_delivery'
  | 'invalid_delivery'
  | 'too_large'
  | 'invalid_json'
  | 'invalid_payload';

const int = () => number({ int: true });

const account = object({ id: int(), login: string(), type: string() });
const repository = object({ id: int(), name: string(), full_name: string(), private: boolean(), owner: account });
const installationRef = optional(object({ id: int() }));
const gitRef = object({ ref: string(), sha: string() });
const prBranch = object({ ref: string(), sha: string(), repo: nullable(object({ full_name: string() })) });
const commit = object({ id: string(), message: string() });

const pullRequestPayload = object({
  action: string(),
  number: int(),
  pull_request: object({
    id: int(),
    number: int(),
    title: string(),
    body: nullable(string()),
    state: enumOf(['open', 'closed']),
    draft: optional(boolean()),
    merged: optional(nullable(boolean())),
    html_url: string(),
    user: account,
    head: prBranch,
    base: prBranch,
  }),
  repository,
  sender: account,
  installation: installationRef,
});

const issueCommentPayload = object({
  action: string(),
  issue: object({
    number: int(),
    title: string(),
    state: string(),
    user: account,
    /** Present only when the issue is a pull request. */
    pull_request: optional(object({ url: string() })),
  }),
  comment: object({ id: int(), body: string(), html_url: string(), user: account }),
  repository,
  sender: account,
  installation: installationRef,
});

const checkSuitePayload = object({
  action: string(),
  check_suite: object({
    id: int(),
    head_branch: nullable(string()),
    head_sha: string(),
    status: nullable(string()),
    conclusion: nullable(string()),
    pull_requests: array(object({ number: int(), head: gitRef, base: gitRef })),
  }),
  repository,
  sender: account,
  installation: installationRef,
});

const pushPayload = object({
  ref: string(),
  before: string(),
  after: string(),
  created: boolean(),
  deleted: boolean(),
  forced: boolean(),
  commits: array(commit),
  head_commit: nullable(commit),
  repository,
  sender: account,
  installation: installationRef,
});

/**
 * The account an App is installed on: a user or organization (with `login` and
 * `type`) or an enterprise (with `slug` and no `login`).
 */
const installationAccount = object({
  id: int(),
  login: optional(string()),
  slug: optional(string()),
  type: optional(string()),
});

const installationPayload = object({
  action: string(),
  installation: object({ id: int(), account: installationAccount, repository_selection: string() }),
  repositories: optional(array(object({ id: int(), full_name: string(), private: boolean() }))),
  sender: account,
});

const PAYLOAD_SCHEMAS = {
  pull_request: pullRequestPayload,
  issue_comment: issueCommentPayload,
  check_suite: checkSuitePayload,
  push: pushPayload,
  installation: installationPayload,
} as const;

/** The fields forge-core reads from a `pull_request` payload. */
export type PullRequestPayload = Infer<typeof pullRequestPayload>;
/** The fields forge-core reads from an `issue_comment` payload. */
export type IssueCommentPayload = Infer<typeof issueCommentPayload>;
/** The fields forge-core reads from a `check_suite` payload. */
export type CheckSuitePayload = Infer<typeof checkSuitePayload>;
/** The fields forge-core reads from a `push` payload. */
export type PushPayload = Infer<typeof pushPayload>;
/** The fields forge-core reads from an `installation` payload. */
export type InstallationPayload = Infer<typeof installationPayload>;

/** Event names parsed into typed payloads. */
export type KnownEventName = keyof typeof PAYLOAD_SCHEMAS;
/** Every event name with a typed payload. */
export const KNOWN_EVENTS = Object.keys(PAYLOAD_SCHEMAS) as readonly KnownEventName[];

interface EventBase {
  /** The raw `x-github-event` value. */
  readonly name: string;
  readonly deliveryId: string;
  /** The payload's `action`, when it has a string one (`push` has none). */
  readonly action: string | undefined;
  /** The whole parsed JSON body, including fields the typed payload leaves out. Untrusted. */
  readonly raw: Readonly<Record<string, unknown>>;
}

/** A known event with its validated payload. Unmodelled fields are only in `raw`. */
export interface KnownEvent<N extends KnownEventName, P> extends EventBase {
  readonly type: N;
  readonly name: N;
  readonly payload: P;
}

/** Any event without a typed payload, such as `ping` or `workflow_run`. */
export interface UnknownEvent extends EventBase {
  readonly type: 'unknown';
}

/** A parsed `pull_request` delivery. */
export type PullRequestEvent = KnownEvent<'pull_request', PullRequestPayload>;
/** A parsed `issue_comment` delivery. */
export type IssueCommentEvent = KnownEvent<'issue_comment', IssueCommentPayload>;
/** A parsed `check_suite` delivery. */
export type CheckSuiteEvent = KnownEvent<'check_suite', CheckSuitePayload>;
/** A parsed `push` delivery. */
export type PushEvent = KnownEvent<'push', PushPayload>;
/** A parsed `installation` delivery. */
export type InstallationEvent = KnownEvent<'installation', InstallationPayload>;

/** A parsed delivery. Switch on `type` to narrow the payload. */
export type WebhookEvent =
  | PullRequestEvent
  | IssueCommentEvent
  | CheckSuiteEvent
  | PushEvent
  | InstallationEvent
  | UnknownEvent;

/** Options for {@link parseWebhookEvent}. */
export interface ParseWebhookOptions {
  /** Reject bodies larger than this many bytes. Defaults to {@link DEFAULT_MAX_BODY_BYTES}. */
  readonly maxBodyBytes?: number;
}

const EVENT_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const DELIVERY_ID = /^[A-Za-z0-9-]{1,128}$/;
const MAX_REPORTED_ISSUES = 20;

/**
 * Parses a webhook delivery into a typed event. Verify the signature with
 * `verifySignature` first; this function trusts nothing but does not check it.
 *
 * The body must be JSON (set the webhook content type to `application/json`).
 * `pull_request`, `issue_comment`, `check_suite`, `push` and `installation`
 * get validated payloads; any other well-formed event becomes `type: 'unknown'`.
 * Failures are `INVALID_INPUT` errors whose `details.reason` is a
 * {@link WebhookParseFailureReason}; `invalid_payload` also carries `details.issues`.
 */
export function parseWebhookEvent(
  headers: WebhookHeaders,
  rawBody: string | Uint8Array,
  options: ParseWebhookOptions = {},
): Result<WebhookEvent, ForgeError> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new RangeError(`maxBodyBytes must be a positive integer, got ${maxBodyBytes}`);
  }
  const name = readHeader(headers, EVENT_HEADER, EVENT_NAME, 'missing_event', 'invalid_event');
  if (!name.ok) return name;
  const deliveryId = readHeader(headers, DELIVERY_HEADER, DELIVERY_ID, 'missing_delivery', 'invalid_delivery');
  if (!deliveryId.ok) return deliveryId;
  const body = parseBody(rawBody, maxBodyBytes);
  if (!body.ok) return body;

  const raw = body.value;
  const base = {
    name: name.value,
    deliveryId: deliveryId.value,
    action: typeof raw['action'] === 'string' ? raw['action'] : undefined,
    raw,
  };
  if (!isKnownEvent(base.name)) return ok({ ...base, type: 'unknown' });

  const schema: Schema<unknown> = PAYLOAD_SCHEMAS[base.name];
  const payload = parse(schema, raw, { maxIssues: MAX_REPORTED_ISSUES });
  if (!payload.ok) return invalidPayload(base.name, payload.error);
  // The cast pairs `name` with its payload, which TypeScript cannot follow through the lookup.
  return ok({ ...base, type: base.name, payload: payload.value } as WebhookEvent);
}

/** True when `name` is one of {@link KNOWN_EVENTS}. */
export function isKnownEvent(name: string): name is KnownEventName {
  return Object.hasOwn(PAYLOAD_SCHEMAS, name);
}

function readHeader(
  headers: WebhookHeaders,
  header: string,
  pattern: RegExp,
  missing: WebhookParseFailureReason,
  invalid: WebhookParseFailureReason,
): Result<string, ForgeError> {
  let value = lookup(headers, header);
  if (Array.isArray(value)) {
    if (value.length > 1) return failure(invalid, `Repeated ${header} header.`);
    value = value[0];
  }
  if (value === undefined || value === null) return failure(missing, `Missing ${header} header.`);
  if (typeof value !== 'string') return failure(invalid, `${header} header must be a string.`);
  const trimmed = value.trim();
  if (trimmed === '') return failure(missing, `Empty ${header} header.`);
  if (!pattern.test(trimmed)) return failure(invalid, `${header} header has an unexpected format.`);
  return ok(trimmed);
}

function lookup(headers: WebhookHeaders, name: string): HeaderValue {
  if (Object.hasOwn(headers, name)) return headers[name];
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) return headers[key];
  }
  return undefined;
}

function parseBody(rawBody: string | Uint8Array, maxBytes: number): Result<Record<string, unknown>, ForgeError> {
  if (byteLength(rawBody, maxBytes) > maxBytes) {
    return failure('too_large', `Webhook body is larger than ${maxBytes} bytes.`);
  }

  let text: string;
  try {
    text = typeof rawBody === 'string' ? rawBody : new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
  } catch {
    return failure('invalid_json', 'Webhook body is not valid UTF-8.');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's message can quote the body, so it is not passed on.
    return failure('invalid_json', 'Webhook body is not valid JSON.');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    // Reuse the schema's root issue so every `invalid_payload` carries `details.issues`.
    const root = parse(object({}), value);
    const issues = root.ok ? [] : root.error;
    return failure('invalid_payload', 'Webhook body must be a JSON object.', { issues });
  }
  return ok(value as Record<string, unknown>);
}

/** The body's UTF-8 size, skipping the count for strings that cannot exceed `maxBytes`. */
function byteLength(rawBody: string | Uint8Array, maxBytes: number): number {
  if (typeof rawBody !== 'string') return rawBody.byteLength;
  // One UTF-16 code unit encodes to at most 3 UTF-8 bytes.
  return rawBody.length * 3 <= maxBytes ? rawBody.length : Buffer.byteLength(rawBody, 'utf8');
}

function invalidPayload(name: KnownEventName, issues: SchemaIssue[]): Result<never, ForgeError> {
  return failure('invalid_payload', `Webhook ${name} payload does not match the expected shape.`, { issues });
}

function failure(
  reason: WebhookParseFailureReason,
  message: string,
  extra: Readonly<Record<string, unknown>> = {},
): Result<never, ForgeError> {
  return err(new ForgeError('INVALID_INPUT', message, { details: { reason, ...extra } }));
}
