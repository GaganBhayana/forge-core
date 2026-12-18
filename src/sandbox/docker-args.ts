import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';

/** Resource and isolation settings for one container. Every field is optional; see {@link DEFAULT_DOCKER_POLICY}. */
export interface DockerPolicy {
  /** Memory cap in bytes, also used as the memory+swap cap so the container cannot swap. At least 6 MiB. */
  readonly memoryBytes?: number;
  /** CPU cap, for example `0.5` or `2`. Between 0.01 and 1024, rounded to thousandths. */
  readonly cpus?: number;
  /** Most processes and threads the container may have at once. A positive integer. */
  readonly pidsLimit?: number;
  /** Size cap in bytes of the writable tmpfs at `/tmp`. A positive integer. */
  readonly tmpfsBytes?: number;
  /**
   * Numeric `uid:gid` to run as. Root (uid 0 or gid 0) is refused, and so is a bare `uid`:
   * Docker runs a uid with no passwd entry in the image with gid 0.
   */
  readonly user?: string;
  /** Mount the work directory read-write. Defaults to read-only. */
  readonly writable?: boolean;
  /** Accept an image by tag, such as `node:22`. Defaults to requiring a `sha256` digest. */
  readonly allowTags?: boolean;
  /** `'none'` (default) gives the container no network; `'default'` uses Docker's `bridge` network. */
  readonly network?: 'none' | 'default';
}

/** The policy used for any field a {@link DockerPolicy} leaves out. */
export const DEFAULT_DOCKER_POLICY: Readonly<Required<DockerPolicy>> = Object.freeze({
  memoryBytes: 512 * 1024 * 1024,
  cpus: 1,
  pidsLimit: 256,
  tmpfsBytes: 64 * 1024 * 1024,
  user: '65534:65534',
  writable: false,
  allowTags: false,
  network: 'none',
});

/** Where the work directory is mounted inside the container, and the container's working directory. */
export const DOCKER_WORKDIR = '/work';

/**
 * The container's `HOME`. The root filesystem is read-only and callers cannot pass `HOME`
 * (it is in {@link RESERVED_DOCKER_ENV}), so it points at the writable `/tmp` tmpfs where
 * tools can keep caches and config (`~/.cache`, `~/.npm`, `~/.gitconfig`).
 */
export const DOCKER_HOME = '/tmp';

/**
 * Environment names {@link dockerRunArgs} refuses: values are handed to the `docker`
 * CLI through its own environment on the host, so these would reconfigure the CLI
 * (which daemon it talks to, its config directory, proxies, TLS roots, telemetry
 * export), its Go runtime (`GODEBUG`) or its C library, or, for the dynamic loader's
 * `LD_*` variables such as `LD_PRELOAD`, run code inside the CLI, instead of only
 * reaching the container. An entry ending in `*` stands for every name with that prefix.
 */
export const RESERVED_DOCKER_ENV: readonly string[] = Object.freeze([
  'DOCKER_*',
  'LD_*',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'GODEBUG',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'OTEL_*',
  'HOME',
  'PATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
]);

/** Input to {@link dockerRunArgs}. */
export interface DockerRunSpec {
  /** Image reference, pinned by digest (`name@sha256:<64 hex>`) unless `policy.allowTags` is set. */
  readonly image: string;
  /** Program to run. It replaces the image's entrypoint, so the container runs exactly `command` with `args`. */
  readonly command: string;
  /** Arguments for `command`. They follow the image, so Docker never reads them as its own options. */
  readonly args?: readonly string[];
  /** Absolute, normalized host directory mounted at `/work`. Symlinks are not resolved here; pass a real path. */
  readonly cwd: string;
  /** Variables for the container. Only the names reach the argument list; see {@link DockerRunArgs.env}. */
  readonly env?: Readonly<Record<string, string>>;
  /** Overrides for {@link DEFAULT_DOCKER_POLICY}. */
  readonly policy?: DockerPolicy;
  /** Container name. Defaults to `forge-sandbox-<random UUID>`. */
  readonly name?: string;
}

/** What {@link dockerRunArgs} produces. */
export interface DockerRunArgs {
  /**
   * Arguments for the `docker` executable, starting with `run`. Holds no caller environment
   * values; the only value it sets is the fixed `HOME` ({@link DOCKER_HOME}).
   */
  readonly args: string[];
  /** The container name, for example to `docker kill` it on timeout. */
  readonly name: string;
  /**
   * The environment values, to be set in the `docker` CLI's own environment: each
   * `--env=NAME` in `args` makes Docker copy that variable from there into the container.
   */
  readonly env: Record<string, string>;
}

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const USER = /^(\d{1,10}):(\d{1,10})$/;
const MAX_ID = 4_294_967_294;
const MIN_MEMORY_BYTES = 6 * 1024 * 1024;
const MAX_IMAGE_LENGTH = 512;
const MAX_NAME_LENGTH = 255;

// The reference grammar of github.com/distribution/reference, without IPv6 hosts.
const PATH_COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const DOMAIN_COMPONENT = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])';
const DOMAIN = `${DOMAIN_COMPONENT}(?:\\.${DOMAIN_COMPONENT})*(?::[0-9]+)?`;
const IMAGE_NAME = new RegExp(`^(?:${DOMAIN}/)?${PATH_COMPONENT}(?:/${PATH_COMPONENT})*$`);
const IMAGE_TAG = /^\w[\w.-]{0,127}$/;
const IMAGE_DIGEST = /^sha256:[a-f0-9]{64}$/;

/** Host paths never mounted as the work directory: the whole host, runtime sockets and kernel interfaces. */
const FORBIDDEN_MOUNTS = ['/', '/var'];
const FORBIDDEN_TREES = ['/run', '/var/run', '/proc', '/sys', '/dev'];

/**
 * Builds the `docker run` argument list for running `command` with `args` in a
 * locked-down container. Pure apart from the random default name: no I/O.
 *
 * Always emitted: `--rm`, `--pull=never`, `--network=none` (or `bridge` when the policy
 * says `'default'`), `--read-only`, a size-capped `/tmp` tmpfs, `--cap-drop=ALL`,
 * `--security-opt=no-new-privileges`, `--pids-limit`, `--memory` and an equal
 * `--memory-swap`, `--cpus`, a non-root numeric `--user`, the work directory as a
 * `--mount` bind at `/work` (read-only unless `writable`), `--workdir=/work`, a fixed
 * `--env=HOME=/tmp` (see {@link DOCKER_HOME}), `--name` and `--entrypoint=<command>`.
 * Each caller env entry becomes `--env=NAME`, never `NAME=value`.
 * Every option carries its value after `=`, so no value can be read as another option.
 * Never emitted: `--privileged`, host PID, IPC or network namespaces, or added capabilities.
 *
 * Any invalid field is an `INVALID_INPUT` error naming it in `details.field`: an image not
 * pinned by `sha256` digest (unless `allowTags`), a malformed reference or digest, an env
 * name outside `[A-Z_][A-Z0-9_]*` or in {@link RESERVED_DOCKER_ENV} (such as `DOCKER_HOST` or
 * `LD_PRELOAD`), a `cwd` that is
 * relative, not normalized, holds a comma, quote or control character (which would break
 * the `--mount` syntax), or is `/`, `/var` or under `/run`, `/var/run`, `/proc`, `/sys` or
 * `/dev`, a `policy` that is not an object, and out-of-range policy values. Messages never contain env values.
 */
export function dockerRunArgs(spec: DockerRunSpec): Result<DockerRunArgs, ForgeError> {
  const shape = checkPolicyShape(spec.policy);
  if (shape !== undefined) return err(shape);
  const policy = { ...DEFAULT_DOCKER_POLICY, ...definedFields(spec.policy) };
  const problem =
    checkImage(spec.image, policy.allowTags) ??
    checkCommand(spec.command, spec.args ?? []) ??
    checkCwd(spec.cwd) ??
    checkEnv(spec.env ?? {}) ??
    checkPolicy(policy) ??
    checkName(spec.name);
  if (problem !== undefined) return err(problem);

  const name = spec.name ?? `forge-sandbox-${randomUUID()}`;
  const env = Object.fromEntries(Object.entries(spec.env ?? {}));
  const mount = `type=bind,source=${spec.cwd},target=${DOCKER_WORKDIR}${policy.writable ? '' : ',readonly'}`;
  const args = [
    'run',
    '--rm',
    '--pull=never',
    `--name=${name}`,
    `--network=${policy.network === 'none' ? 'none' : 'bridge'}`,
    '--read-only',
    `--tmpfs=/tmp:rw,nosuid,nodev,mode=1777,size=${policy.tmpfsBytes}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--pids-limit=${policy.pidsLimit}`,
    `--memory=${policy.memoryBytes}`,
    `--memory-swap=${policy.memoryBytes}`,
    `--cpus=${Math.round(policy.cpus * 1000) / 1000}`,
    `--user=${policy.user}`,
    `--mount=${mount}`,
    `--workdir=${DOCKER_WORKDIR}`,
    `--env=HOME=${DOCKER_HOME}`,
    ...Object.keys(env).map((key) => `--env=${key}`),
    `--entrypoint=${spec.command}`,
    spec.image,
    ...(spec.args ?? []),
  ];
  return ok({ args, name, env });
}

/** Drops `undefined` fields so they fall back to the defaults instead of overriding them. */
function definedFields(policy: DockerPolicy | undefined): DockerPolicy {
  if (policy === undefined) return {};
  return Object.fromEntries(Object.entries(policy).filter(([, value]) => value !== undefined)) as DockerPolicy;
}

function checkPolicyShape(policy: unknown): ForgeError | undefined {
  if (policy === undefined || (typeof policy === 'object' && policy !== null && !Array.isArray(policy))) return undefined;
  return invalid('policy', 'policy must be an object of policy fields');
}

function invalid(field: string, message: string): ForgeError {
  return new ForgeError('INVALID_INPUT', message, { details: { field } });
}

/** JSON-quoted and cut, so untrusted text in a message stays on one short line. */
function quote(text: string): string {
  const quoted = JSON.stringify(text);
  return quoted.length <= 120 ? quoted : `${quoted.slice(0, 117)}...`;
}

function checkImage(image: unknown, allowTags: unknown): ForgeError | undefined {
  if (typeof image !== 'string' || image.length === 0 || image.length > MAX_IMAGE_LENGTH) {
    return invalid('image', `image must be a reference of 1 to ${MAX_IMAGE_LENGTH} characters`);
  }
  const at = image.indexOf('@');
  const reference = at === -1 ? image : image.slice(0, at);
  const digest = at === -1 ? undefined : image.slice(at + 1);
  if (digest !== undefined && !IMAGE_DIGEST.test(digest)) {
    return invalid('image', `image digest must be sha256:<64 lowercase hex>: ${quote(image)}`);
  }
  const colon = reference.lastIndexOf(':');
  const hasTag = colon > reference.lastIndexOf('/');
  const imageName = hasTag ? reference.slice(0, colon) : reference;
  const tag = hasTag ? reference.slice(colon + 1) : undefined;
  if (imageName.length > MAX_NAME_LENGTH || !IMAGE_NAME.test(imageName) || (tag !== undefined && !IMAGE_TAG.test(tag))) {
    return invalid('image', `image is not a valid reference: ${quote(image)}`);
  }
  if (digest === undefined && allowTags !== true) {
    return invalid('image', `image must be pinned by digest (name@sha256:<64 hex>) unless allowTags is set: ${quote(image)}`);
  }
  return undefined;
}

function checkCommand(command: unknown, args: unknown): ForgeError | undefined {
  if (typeof command !== 'string' || command === '' || command.includes('\0')) {
    return invalid('command', 'command must be a non-empty string without NUL bytes');
  }
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string' && !arg.includes('\0'))) {
    return invalid('args', 'args must be an array of strings without NUL bytes');
  }
  return undefined;
}

function checkCwd(cwd: unknown): ForgeError | undefined {
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) {
    return invalid('cwd', `cwd must be an absolute path${typeof cwd === 'string' ? `: ${quote(cwd)}` : ''}`);
  }
  // Commas and quotes are --mount syntax; control characters (a newline ends the CSV record) cut the path short.
  if (/[,"\u0000-\u001f\u007f]/.test(cwd)) {
    return invalid('cwd', `cwd must not contain commas, quotes or control characters: ${quote(cwd)}`);
  }
  const trimmed = cwd.length > 1 && cwd.endsWith('/') ? cwd.slice(0, -1) : cwd;
  if (posix.normalize(trimmed) !== trimmed) {
    return invalid('cwd', `cwd must be a normalized path without ".", ".." or empty segments: ${quote(cwd)}`);
  }
  const underForbiddenTree = FORBIDDEN_TREES.some((tree) => trimmed === tree || trimmed.startsWith(`${tree}/`));
  if (FORBIDDEN_MOUNTS.includes(trimmed) || underForbiddenTree || trimmed.endsWith('.sock')) {
    return invalid('cwd', `cwd must not be the host root, a system directory or a socket: ${quote(cwd)}`);
  }
  return undefined;
}

function checkEnv(env: unknown): ForgeError | undefined {
  if (typeof env !== 'object' || env === null || Array.isArray(env)) {
    return invalid('env', 'env must be an object of names to string values');
  }
  let index = 0;
  for (const [key, value] of Object.entries(env)) {
    // Names are not quoted: a value pasted into the name slot must not end up in a log.
    if (!ENV_NAME.test(key)) {
      return invalid('env', `env name ${index + 1} does not match [A-Z_][A-Z0-9_]*`);
    }
    if (isReservedEnvName(key)) {
      return invalid('env', `env name ${key} is reserved: it would configure the docker CLI`);
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      return invalid('env', `env value for ${key} must be a string without NUL bytes`);
    }
    index += 1;
  }
  return undefined;
}

function isReservedEnvName(key: string): boolean {
  return RESERVED_DOCKER_ENV.some((reserved) => (reserved.endsWith('*') ? key.startsWith(reserved.slice(0, -1)) : key === reserved));
}

function checkPolicy(policy: Required<DockerPolicy>): ForgeError | undefined {
  if (!Number.isSafeInteger(policy.memoryBytes) || policy.memoryBytes < MIN_MEMORY_BYTES) {
    return invalid('policy.memoryBytes', `policy.memoryBytes must be an integer of at least ${MIN_MEMORY_BYTES}`);
  }
  if (typeof policy.cpus !== 'number' || !(policy.cpus >= 0.01 && policy.cpus <= 1024)) {
    return invalid('policy.cpus', 'policy.cpus must be a number from 0.01 to 1024');
  }
  if (!Number.isSafeInteger(policy.pidsLimit) || policy.pidsLimit < 1) {
    return invalid('policy.pidsLimit', 'policy.pidsLimit must be a positive integer');
  }
  if (!Number.isSafeInteger(policy.tmpfsBytes) || policy.tmpfsBytes < 1) {
    return invalid('policy.tmpfsBytes', 'policy.tmpfsBytes must be a positive integer');
  }
  const user = typeof policy.user === 'string' ? USER.exec(policy.user) : null;
  const ids = (user?.slice(1) ?? []).map(Number);
  if (user === null || ids.some((id) => id === 0 || id > MAX_ID)) {
    return invalid('policy.user', 'policy.user must be a numeric non-root uid:gid');
  }
  if (typeof policy.writable !== 'boolean') return invalid('policy.writable', 'policy.writable must be a boolean');
  if (typeof policy.allowTags !== 'boolean') return invalid('policy.allowTags', 'policy.allowTags must be a boolean');
  if (policy.network !== 'none' && policy.network !== 'default') {
    return invalid('policy.network', "policy.network must be 'none' or 'default'");
  }
  return undefined;
}

function checkName(name: unknown): ForgeError | undefined {
  if (name === undefined || (typeof name === 'string' && CONTAINER_NAME.test(name))) return undefined;
  return invalid('name', 'name must match [a-zA-Z0-9][a-zA-Z0-9_.-]* and be at most 128 characters');
}
