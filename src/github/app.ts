import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { ForgeError } from '../util/errors.ts';
import { createLogger, type Logger } from '../util/log.ts';
import { err, ok, type Result } from '../util/result.ts';
import { DeliveryDedupStore } from './dedup.ts';
import { DEFAULT_MAX_BODY_BYTES, EVENT_HEADER, parseWebhookEvent, type WebhookEvent } from './events.ts';
import type { InstallationTokenCache } from './installation-token.ts';
import { createGitHubRest, type GitHubRest, type GitHubRestOptions } from './rest.ts';
import { SIGNATURE_HEADER, verifySignature } from './webhook.ts';

/** What a handler receives for one delivery. */
export interface WebhookContext {
  /** The parsed delivery. Its payload is untrusted data; narrow it with `event.type`. */
  readonly event: WebhookEvent;
  /** `installation.id` from the payload, when it has a valid one. */
  readonly installationId: number | undefined;
  /**
   * A REST client authenticated as that installation. `undefined` when the payload
   * has no installation or `createApp` was given no `github` options.
   */
  readonly github: GitHubRest | undefined;
  /** The app's logger, bound to the delivery ID, event name, action and installation ID. */
  readonly log: Logger;
}

/**
 * Handles one delivery. Throwing, rejecting or returning a failed `Result`
 * marks the delivery as failed: it is logged, and its delivery ID is forgotten
 * so a redelivery from GitHub runs again. That redelivery runs every matching
 * handler again, including ones that already succeeded, so handlers should be
 * idempotent (update a sticky comment rather than post a new one, say).
 */
export type WebhookHandler = (
  context: WebhookContext,
) => void | Result<unknown, unknown> | Promise<void | Result<unknown, unknown>>;

/**
 * Handlers keyed by event name (`push`), or by event name and action
 * (`pull_request.opened`). A delivery runs the `name.action` handler and then
 * the `name` handler, when they exist.
 */
export type WebhookHandlers = Readonly<Record<string, WebhookHandler>>;

/** The handler work for one accepted delivery, handed to a {@link WebhookScheduler}. */
export interface WebhookJob {
  readonly deliveryId: string;
  readonly eventName: string;
  /** The handler keys that run, most specific first. */
  readonly keys: readonly string[];
  /**
   * Runs every matching handler, one after another; a failing handler does not
   * stop the next. Never rejects: failures are logged and returned as an
   * `UPSTREAM` error whose `cause` is the first failure. When the installation
   * client cannot be created, no handler runs and that error is the `cause`.
   */
  run(): Promise<Result<void, ForgeError>>;
}

/**
 * Takes a job for later. It must not run the job before returning, since the
 * 202 response is sent after it returns. Throwing (a full queue, say) makes the
 * app answer 503 and forget the delivery ID, so GitHub can redeliver it.
 */
export type WebhookScheduler = (job: WebhookJob) => void;

/**
 * Seen delivery IDs for {@link createApp}. `DeliveryDedupStore` fits; a store
 * shared between instances (Redis, a database) may answer asynchronously.
 */
export interface WebhookDedupStore {
  /** Records a delivery ID. Returns `true` the first time it is seen and `false` for a repeat. */
  add(id: string): boolean | Promise<boolean>;
  /** Forgets a delivery ID, so a redelivery runs again. */
  delete(id: string): unknown;
}

/** How {@link createApp} builds installation clients: REST options plus an installation token source. */
export interface AppGitHubOptions extends Omit<GitHubRestOptions, 'token'> {
  /** Usually the cache from `createInstallationTokenCache`. */
  readonly tokens: Pick<InstallationTokenCache, 'tokenSource'>;
}

/** Options for {@link createApp}. */
export interface AppOptions {
  /** The webhook secret set in the GitHub App settings. Every delivery must be signed with it. */
  readonly secret: string | Uint8Array;
  readonly handlers: WebhookHandlers;
  /** The only path that accepts deliveries, matched exactly (the query string is ignored). Defaults to `/`. */
  readonly path?: string;
  /** Largest body accepted, in bytes; larger ones get 413. Defaults to GitHub's 25 MB payload cap. */
  readonly maxBodyBytes?: number;
  /** Gives handlers an installation-scoped `github` client. Leave unset for handlers that need none. */
  readonly github?: AppGitHubOptions;
  /**
   * Seen delivery IDs. Defaults to an in-memory `DeliveryDedupStore`; pass a shared
   * one when running several instances. A rejected `add` answers 500; a failed
   * `delete` is logged.
   */
  readonly dedup?: WebhookDedupStore;
  /** Where accepted jobs go. Defaults to running each job with `setImmediate`, after the response is sent. */
  readonly schedule?: WebhookScheduler;
  /** Defaults to `createLogger()`. Headers, bodies, URLs and the secret are never logged. */
  readonly log?: Logger;
}

/** A `node:http` request listener, for `http.createServer(handler)`. */
export type AppRequestHandler = (request: IncomingMessage, response: ServerResponse) => void;

interface App {
  readonly secret: string | Uint8Array;
  readonly handlers: ReadonlyMap<string, WebhookHandler>;
  readonly path: string;
  readonly maxBodyBytes: number;
  readonly client: ((installationId: number) => GitHubRest) | undefined;
  readonly dedup: WebhookDedupStore;
  readonly schedule: WebhookScheduler;
  readonly log: Logger;
}

type BodyFailure = 'too_large' | 'aborted';

const HANDLER_KEY = /^[a-z][a-z0-9_]{0,63}(?:\.[a-z0-9_]{1,64})?$/;

/**
 * Creates a request handler for GitHub App webhooks.
 *
 * Only `POST` to `path` is served (other paths get 404, other methods 405).
 * The raw body, capped at `maxBodyBytes` (413), is checked against
 * `x-hub-signature-256` before anything else is read (401), then parsed (415
 * for a non-JSON content type, 400 for bad JSON, headers or payload). Deliveries
 * with no matching handler get 200, as do `ping` (`pong`) and repeats of a seen
 * `x-github-delivery` ID (`duplicate`). Otherwise the job is scheduled and the
 * response is 202 before any handler runs. Handler failures are logged and never
 * reach the process. Throws a `TypeError` or `RangeError` for invalid options.
 */
export function createApp(options: AppOptions): AppRequestHandler {
  const app = checkOptions(options);
  return (request, response) => {
    handleRequest(app, request, response).catch((error: unknown) => {
      app.log.error('webhook request failed', { error });
      if (!response.headersSent) reply(response, 500, { error: 'internal error' });
      else response.destroy();
    });
  };
}

function checkOptions(options: AppOptions): App {
  const { secret, path = '/', maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = options;
  if (typeof secret === 'string' ? secret === '' : !(secret instanceof Uint8Array) || secret.byteLength === 0) {
    throw new TypeError('Webhook secret must not be empty.');
  }
  if (!path.startsWith('/') || /[?#\s]/.test(path)) {
    throw new TypeError(`path must start with "/" and hold no query, fragment or spaces, got ${JSON.stringify(path)}`);
  }
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new RangeError(`maxBodyBytes must be a positive integer, got ${maxBodyBytes}`);
  }
  return {
    secret,
    handlers: checkHandlers(options.handlers),
    path,
    maxBodyBytes,
    client: clientFactory(options.github),
    dedup: options.dedup ?? new DeliveryDedupStore(),
    schedule: options.schedule ?? runSoon,
    log: options.log ?? createLogger(),
  };
}

function checkHandlers(handlers: WebhookHandlers): ReadonlyMap<string, WebhookHandler> {
  if (typeof handlers !== 'object' || handlers === null) throw new TypeError('handlers must be an object.');
  const map = new Map<string, WebhookHandler>();
  for (const [key, handler] of Object.entries(handlers)) {
    if (!HANDLER_KEY.test(key)) {
      throw new TypeError(`handler key ${JSON.stringify(key)} must be an event name or "event.action" in lower case`);
    }
    if (typeof handler !== 'function') throw new TypeError(`handler ${key} must be a function`);
    map.set(key, handler);
  }
  return map;
}

/** Builds installation clients; one is built eagerly so bad REST options fail at startup. */
function clientFactory(github: AppGitHubOptions | undefined): ((installationId: number) => GitHubRest) | undefined {
  if (github === undefined) return undefined;
  const { tokens, ...rest } = github;
  createGitHubRest({ ...rest, token: 'unused' });
  return (installationId) => createGitHubRest({ ...rest, token: tokens.tokenSource(installationId) });
}

/** The default scheduler. `run` never rejects; the catch only guards a custom logger that throws. */
const runSoon: WebhookScheduler = (job) => {
  setImmediate(() => {
    job.run().catch(() => undefined);
  });
};

async function handleRequest(app: App, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (pathOf(request.url) !== app.path) return refuse(app, response, 404, 'not found', 'debug');
  if (request.method !== 'POST') return refuse(app, response, 405, 'method not allowed', 'debug', { allow: 'POST' });

  const body = await readBody(request, app.maxBodyBytes);
  if (!body.ok) {
    if (body.error === 'aborted') return;
    return refuse(app, response, 413, 'payload too large', 'warn', { connection: 'close' });
  }
  const verified = verifySignature(app.secret, body.value, request.headers[SIGNATURE_HEADER]);
  if (!verified.ok) {
    app.log.warn('webhook signature rejected', { reason: verified.error.details['reason'] });
    return reply(response, 401, { error: 'invalid signature' });
  }
  if (!isJson(request.headers['content-type'])) {
    return refuse(app, response, 415, 'webhook content type must be application/json', 'warn');
  }
  const parsed = parseWebhookEvent(request.headers, body.value, { maxBodyBytes: app.maxBodyBytes });
  if (!parsed.ok) return rejectDelivery(app, request.headers, response, parsed.error);
  await accept(app, parsed.value, response);
}

/** Answers a delivery that verified but did not parse. */
function rejectDelivery(app: App, headers: IncomingHttpHeaders, response: ServerResponse, error: ForgeError): void {
  const reason = error.details['reason'];
  if (reason === 'invalid_payload') {
    // A payload shape forge-core does not model only matters when a handler wants the event.
    const name = firstHeader(headers[EVENT_HEADER]);
    if (name !== undefined && ![...app.handlers.keys()].some((key) => key === name || key.startsWith(`${name}.`))) {
      app.log.debug('webhook ignored', { event: name });
      return reply(response, 200, { status: 'ignored' });
    }
  }
  app.log.warn('webhook delivery rejected', { reason, message: error.message });
  reply(response, 400, { error: 'invalid delivery' });
}

async function accept(app: App, event: WebhookEvent, response: ServerResponse): Promise<void> {
  const fields = { deliveryId: event.deliveryId, event: event.name, ...(event.action === undefined ? {} : { action: event.action }) };
  const keys = routeKeys(event).filter((key) => app.handlers.has(key));
  if (keys.length === 0) {
    app.log.debug('webhook ignored', fields);
    return reply(response, 200, { status: event.name === 'ping' ? 'pong' : 'ignored' });
  }
  if (!(await app.dedup.add(event.deliveryId))) {
    app.log.info('webhook duplicate delivery', fields);
    return reply(response, 200, { status: 'duplicate' });
  }
  try {
    app.schedule(createJob(app, event, keys));
  } catch (error) {
    app.log.error('webhook job could not be scheduled', { ...fields, error });
    await forget(app, event.deliveryId, app.log);
    return reply(response, 503, { error: 'unavailable' });
  }
  app.log.info('webhook accepted', { ...fields, handlers: keys });
  reply(response, 202, { status: 'accepted' });
}

/** `name.action` then `name`. */
function routeKeys(event: WebhookEvent): string[] {
  return event.action === undefined ? [event.name] : [`${event.name}.${event.action}`, event.name];
}

function createJob(app: App, event: WebhookEvent, keys: readonly string[]): WebhookJob {
  const installationId = installationIdOf(event.raw);
  const log = app.log.child({
    deliveryId: event.deliveryId,
    event: event.name,
    ...(event.action === undefined ? {} : { action: event.action }),
    ...(installationId === undefined ? {} : { installationId }),
  });
  return {
    deliveryId: event.deliveryId,
    eventName: event.name,
    keys,
    async run() {
      let github: GitHubRest | undefined;
      try {
        github = installationId === undefined ? undefined : app.client?.(installationId);
      } catch (error) {
        log.error('webhook installation client failed', { error });
        await forget(app, event.deliveryId, log);
        return err(new ForgeError('UPSTREAM', 'webhook installation client could not be created', {
          cause: error,
          details: { deliveryId: event.deliveryId, handlers: [] },
        }));
      }
      const context: WebhookContext = { event, installationId, github, log };
      const failures: { key: string; error: unknown }[] = [];
      for (const key of keys) {
        const error = await runHandler(app.handlers.get(key), context);
        if (error === undefined) continue;
        failures.push({ key, error });
        log.error('webhook handler failed', { handler: key, error });
      }
      const first = failures[0];
      if (first === undefined) return ok(undefined);
      await forget(app, event.deliveryId, log);
      const handlers = failures.map((failure) => failure.key);
      return err(new ForgeError('UPSTREAM', `webhook handler failed: ${handlers.join(', ')}`, {
        cause: first.error,
        details: { deliveryId: event.deliveryId, handlers },
      }));
    },
  };
}

/** Forgets a delivery ID so a redelivery runs again. A store that fails is logged, never thrown. */
async function forget(app: App, deliveryId: string, log: Logger): Promise<void> {
  try {
    await app.dedup.delete(deliveryId);
  } catch (error) {
    log.warn('webhook delivery ID could not be forgotten', { deliveryId, error });
  }
}

/** Runs one handler and returns what it failed with, or `undefined` on success. */
async function runHandler(handler: WebhookHandler | undefined, context: WebhookContext): Promise<unknown> {
  if (handler === undefined) return undefined;
  try {
    const result = await handler(context);
    if (isFailedResult(result)) return result.error ?? new Error('handler returned a failed result');
    return undefined;
  } catch (error) {
    return error ?? new Error('handler threw without a value');
  }
}

function isFailedResult(value: unknown): value is { ok: false; error: unknown } {
  return typeof value === 'object' && value !== null && (value as { ok?: unknown }).ok === false && 'error' in value;
}

function installationIdOf(raw: Readonly<Record<string, unknown>>): number | undefined {
  const installation = raw['installation'];
  if (typeof installation !== 'object' || installation === null) return undefined;
  const id = (installation as { id?: unknown }).id;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** Reads the whole body, stopping at `maxBytes`. Bytes past the cap are discarded, not kept. */
function readBody(request: IncomingMessage, maxBytes: number): Promise<Result<Buffer, BodyFailure>> {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) return Promise.resolve(err('too_large'));
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxBytes) {
        chunks.length = 0;
        resolve(err('too_large'));
      } else {
        chunks.push(chunk);
      }
    });
    request.on('end', () => resolve(size > maxBytes ? err('too_large') : ok(Buffer.concat(chunks, size))));
    request.on('error', () => resolve(err('aborted')));
    request.on('close', () => resolve(err('aborted')));
  });
}

function pathOf(url: string | undefined): string {
  const value = url ?? '';
  const query = value.indexOf('?');
  return query === -1 ? value : value.slice(0, query);
}

/** True for `application/json` with any parameters. A missing content type is left to the JSON parser. */
function isJson(contentType: string | undefined): boolean {
  if (contentType === undefined) return true;
  return contentType.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first?.trim();
}

function refuse(
  app: App,
  response: ServerResponse,
  status: number,
  message: string,
  level: 'debug' | 'warn',
  headers: Readonly<Record<string, string>> = {},
): void {
  app.log[level]('webhook request refused', { status });
  reply(response, status, { error: message }, headers);
}

function reply(
  response: ServerResponse,
  status: number,
  body: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>> = {},
): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  response.end(text);
}
