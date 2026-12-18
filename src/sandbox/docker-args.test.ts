import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DOCKER_POLICY, RESERVED_DOCKER_ENV, dockerRunArgs, type DockerPolicy, type DockerRunArgs, type DockerRunSpec } from './docker-args.ts';
import type { ForgeError } from '../util/errors.ts';

const DIGEST = `sha256:${'a1'.repeat(32)}`;
const IMAGE = `alpine@${DIGEST}`;
const BASE: DockerRunSpec = { image: IMAGE, command: 'node', args: ['test.js'], cwd: '/home/u/repo', name: 'job-1' };

function build(overrides: Partial<DockerRunSpec> = {}): DockerRunArgs {
  const result = dockerRunArgs({ ...BASE, ...overrides });
  assert.ok(result.ok, result.ok ? '' : `expected ok, got ${result.error.message}`);
  return result.value;
}

function refuse(overrides: Partial<DockerRunSpec>): ForgeError {
  const result = dockerRunArgs({ ...BASE, ...overrides });
  assert.ok(!result.ok, `expected INVALID_INPUT for ${JSON.stringify(overrides)}`);
  assert.equal(result.error.code, 'INVALID_INPUT');
  return result.error;
}

/** The docker options: everything between `run` and the image. */
function options(args: readonly string[], image = IMAGE): string[] {
  const at = args.indexOf(image);
  assert.ok(at > 0, 'image missing from args');
  return args.slice(1, at);
}

describe('dockerRunArgs default policy', () => {
  it('locks the container down', () => {
    const { args, name, env } = build();
    assert.equal(name, 'job-1');
    assert.deepEqual(env, {});
    assert.deepEqual(args, [
      'run',
      '--rm',
      '--pull=never',
      '--name=job-1',
      '--network=none',
      '--read-only',
      `--tmpfs=/tmp:rw,nosuid,nodev,mode=1777,size=${64 * 1024 * 1024}`,
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=256',
      `--memory=${512 * 1024 * 1024}`,
      `--memory-swap=${512 * 1024 * 1024}`,
      '--cpus=1',
      '--user=65534:65534',
      '--mount=type=bind,source=/home/u/repo,target=/work,readonly',
      '--workdir=/work',
      '--env=HOME=/tmp',
      '--entrypoint=node',
      IMAGE,
      'test.js',
    ]);
  });

  it('generates a unique container name when none is given', () => {
    const { name: _, ...unnamed } = BASE;
    const generate = (): DockerRunArgs => {
      const result = dockerRunArgs(unnamed);
      assert.ok(result.ok);
      return result.value;
    };
    const first = generate();
    const second = generate();
    assert.match(first.name, /^forge-sandbox-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.ok(first.args.includes(`--name=${first.name}`));
    assert.notEqual(first.name, second.name);
  });

  it('treats undefined policy fields as defaults and leaves args optional', () => {
    const { args: _, ...noArgs } = BASE;
    const result = dockerRunArgs({ ...noArgs, policy: { memoryBytes: undefined, network: undefined } as unknown as DockerPolicy });
    assert.ok(result.ok);
    const { args } = result.value;
    assert.deepEqual(args, build({ args: [] }).args);
    assert.ok(args.includes('--network=none'));
    assert.equal(args.at(-1), IMAGE);
  });

  it('exports a frozen default policy', () => {
    assert.ok(Object.isFrozen(DEFAULT_DOCKER_POLICY));
    assert.equal(DEFAULT_DOCKER_POLICY.network, 'none');
    assert.equal(DEFAULT_DOCKER_POLICY.allowTags, false);
  });
});

describe('dockerRunArgs policy overrides', () => {
  const cases: { policy: DockerPolicy; present: string[]; absent: string[] }[] = [
    { policy: { memoryBytes: 1024 ** 3 }, present: [`--memory=${1024 ** 3}`, `--memory-swap=${1024 ** 3}`], absent: [`--memory=${512 * 1024 * 1024}`] },
    { policy: { memoryBytes: 6 * 1024 * 1024 }, present: [`--memory=${6 * 1024 * 1024}`], absent: [] },
    { policy: { cpus: 0.5 }, present: ['--cpus=0.5'], absent: ['--cpus=1'] },
    { policy: { cpus: 2 }, present: ['--cpus=2'], absent: [] },
    { policy: { cpus: 0.01 }, present: ['--cpus=0.01'], absent: [] },
    { policy: { cpus: 1.23456 }, present: ['--cpus=1.235'], absent: [] },
    { policy: { pidsLimit: 64 }, present: ['--pids-limit=64'], absent: ['--pids-limit=256'] },
    { policy: { tmpfsBytes: 1024 }, present: ['--tmpfs=/tmp:rw,nosuid,nodev,mode=1777,size=1024'], absent: [] },
    { policy: { user: '1000:1000' }, present: ['--user=1000:1000'], absent: ['--user=65534:65534'] },
    {
      policy: { writable: true },
      present: ['--mount=type=bind,source=/home/u/repo,target=/work', '--read-only'],
      absent: ['--mount=type=bind,source=/home/u/repo,target=/work,readonly'],
    },
    { policy: { writable: false }, present: ['--mount=type=bind,source=/home/u/repo,target=/work,readonly'], absent: [] },
    { policy: { network: 'default' }, present: ['--network=bridge'], absent: ['--network=none'] },
    { policy: { network: 'none' }, present: ['--network=none'], absent: [] },
  ];
  for (const { policy, present, absent } of cases) {
    it(`applies ${JSON.stringify(policy)}`, () => {
      const { args } = build({ policy });
      for (const arg of present) assert.ok(args.includes(arg), `missing ${arg}`);
      for (const arg of absent) assert.ok(!args.includes(arg), `unexpected ${arg}`);
      assert.equal(args.length, build().args.length);
    });
  }

  it('never emits privileged or host-namespace options under any policy', () => {
    const policies: DockerPolicy[] = [...cases.map((c) => c.policy), { writable: true, network: 'default', allowTags: true }];
    for (const policy of policies) {
      const opts = options(build({ policy, args: ['--privileged', '--pid=host', '-v', '/var/run/docker.sock:/s'] }).args);
      for (const opt of opts) {
        assert.ok(opt.startsWith('--'), opt);
        assert.ok(!/^--(privileged|pid=|ipc=|uts=|userns=|cgroupns=|cap-add|device|volume|volumes-from|security-opt=(seccomp|apparmor|label))/.test(opt), opt);
        assert.ok(!opt.includes('host') && !opt.includes('docker.sock'), opt);
      }
      assert.ok(opts.includes('--cap-drop=ALL'));
      assert.ok(opts.includes('--security-opt=no-new-privileges'));
    }
  });
});

describe('dockerRunArgs images', () => {
  const accepted: { image: string; policy?: DockerPolicy }[] = [
    { image: IMAGE },
    { image: `library/alpine@${DIGEST}` },
    { image: `ghcr.io/owner/my-tool_x/sub@${DIGEST}` },
    { image: `localhost:5000/team/app@${DIGEST}` },
    { image: `registry.example.com/a__b/c.d--e@${DIGEST}` },
    { image: `node:22@${DIGEST}` },
    { image: 'node:22-alpine', policy: { allowTags: true } },
    { image: 'node', policy: { allowTags: true } },
    { image: 'localhost:5000/app:v1.2.3', policy: { allowTags: true } },
  ];
  for (const { image, policy } of accepted) {
    it(`accepts ${image}`, () => {
      const { args } = build({ image, ...(policy === undefined ? {} : { policy }) });
      assert.equal(args.at(-2), image);
      assert.equal(args.at(-3), '--entrypoint=node');
    });
  }

  const rejected: { image: string; policy?: DockerPolicy; why: RegExp }[] = [
    { image: 'node:22', why: /pinned by digest/ },
    { image: 'node', why: /pinned by digest/ },
    { image: 'localhost:5000/app', why: /pinned by digest/ },
    { image: 'node:22', policy: { allowTags: false }, why: /pinned by digest/ },
    { image: 'alpine@sha256:abc', why: /digest/ },
    { image: `alpine@sha256:${'A1'.repeat(32)}`, why: /digest/ },
    { image: `alpine@sha256:${'a1'.repeat(32)}0`, why: /digest/ },
    { image: `alpine@sha512:${'a1'.repeat(64)}`, why: /digest/ },
    { image: `alpine@${DIGEST}@${DIGEST}`, why: /digest/ },
    { image: `alpine@${DIGEST}\n`, why: /digest/ },
    { image: '--privileged', policy: { allowTags: true }, why: /valid reference/ },
    { image: `--privileged@${DIGEST}`, why: /valid reference/ },
    { image: `-v@${DIGEST}`, why: /valid reference/ },
    { image: `Alpine@${DIGEST}`, why: /valid reference/ },
    { image: ` alpine@${DIGEST}`, why: /valid reference/ },
    { image: `alpine @${DIGEST}`, why: /valid reference/ },
    { image: `alp\nine@${DIGEST}`, why: /valid reference/ },
    { image: 'node:22\n', policy: { allowTags: true }, why: /valid reference/ },
    { image: 'node:22 --privileged', policy: { allowTags: true }, why: /valid reference/ },
    { image: 'node:', policy: { allowTags: true }, why: /valid reference/ },
    { image: 'node:.x', policy: { allowTags: true }, why: /valid reference/ },
    { image: `node:${'a'.repeat(129)}`, policy: { allowTags: true }, why: /valid reference/ },
    { image: `a//b@${DIGEST}`, why: /valid reference/ },
    { image: `a/@${DIGEST}`, why: /valid reference/ },
    { image: `@${DIGEST}`, why: /valid reference/ },
    { image: `${'a'.repeat(256)}@${DIGEST}`, why: /valid reference/ },
    { image: `${'a/'.repeat(300)}a`, policy: { allowTags: true }, why: /1 to 512/ },
    { image: '', why: /1 to 512/ },
  ];
  for (const { image, policy, why } of rejected) {
    it(`rejects ${JSON.stringify(image).slice(0, 60)}${policy?.allowTags === true ? ' even with allowTags' : ''}`, () => {
      const error = refuse({ image, ...(policy === undefined ? {} : { policy }) });
      assert.match(error.message, why);
      assert.deepEqual(error.details, { field: 'image' });
      assert.ok(!error.message.includes('\n'));
    });
  }

  it('rejects a non-string image', () => {
    refuse({ image: 42 as unknown as string });
  });
});

describe('dockerRunArgs environment', () => {
  it('passes each name as --env=NAME and returns the values separately', () => {
    const env = { CI: 'true', NODE_OPTIONS: '--max-old-space-size=256', _X1: '' };
    const result = build({ env });
    assert.deepEqual(result.env, env);
    assert.notEqual(result.env, env);
    assert.deepEqual(
      result.args.filter((arg) => arg.startsWith('--env')),
      ['--env=HOME=/tmp', '--env=CI', '--env=NODE_OPTIONS', '--env=_X1'],
    );
  });

  it('never puts an env value in the argument list', () => {
    const env = {
      TOKEN: 'ghp_s3cr3tT0kenValue',
      MULTI: 'line one\nline two',
      OPTION: '--privileged --pid=host',
      MOUNT: 'type=bind,source=/,target=/host',
      EQUALS: 'TOKEN=other',
      EXPAND: '${HOME}/$(id)`id`',
      UNICODE: 'pässwörd-日本-🔑',
      EMPTY_LOOKING: '   ',
    };
    const { args } = build({ env, policy: { writable: true, network: 'default' } });
    for (const value of Object.values(env)) {
      for (const arg of args) assert.ok(!arg.includes(value), `${JSON.stringify(value)} leaked into ${JSON.stringify(arg)}`);
    }
    const envArgs = args.filter((a) => a.startsWith('--env'));
    assert.equal(envArgs[0], '--env=HOME=/tmp');
    for (const arg of envArgs.slice(1)) assert.match(arg, /^--env=[A-Z_][A-Z0-9_]*$/);
  });

  const badNames = ['path', 'Path', '1ABC', 'A-B', 'A B', 'A=B', '', 'A\nB', '__proto__', 'ÄB', 'A.B', '--privileged'];
  for (const name of badNames) {
    it(`rejects env name ${JSON.stringify(name)} without quoting it`, () => {
      const error = refuse({ env: { OK: 'x', [name]: 'secret-value-123' } });
      assert.match(error.message, /env name 2 does not match/);
      assert.deepEqual(error.details, { field: 'env' });
      assert.ok(!error.message.includes('secret-value-123'));
    });
  }

  for (const name of ['DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_', 'HOME', 'PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'LD_', 'GCONV_PATH', 'GLIBC_TUNABLES', 'GODEBUG', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_']) {
    it(`rejects ${name}, which would configure the docker CLI`, () => {
      const error = refuse({ env: { [name]: 'tcp://attacker:2375' } });
      assert.match(error.message, /reserved/);
      assert.ok(!error.message.includes('attacker'));
    });
  }

  it('gives the container a writable HOME on the /tmp tmpfs under any policy', () => {
    for (const policy of [{}, { writable: true }, { user: '1000:1000', tmpfsBytes: 1024 }] as DockerPolicy[]) {
      const { args } = build({ policy });
      assert.equal(args.filter((arg) => arg.startsWith('--env=HOME')).length, 1);
      assert.ok(args.includes('--env=HOME=/tmp'));
      assert.ok(args.some((arg) => arg.startsWith('--tmpfs=/tmp:rw,')));
    }
  });

  it('lists the loader prefix among the reserved names', () => {
    assert.ok(RESERVED_DOCKER_ENV.includes('LD_*'));
  });

  it('accepts names that only look like reserved ones', () => {
    const env = { MY_DOCKER_HOST: 'x', HOMEDIR: 'y', XPATH: 'z', LDFLAGS: '-s', OLD_PRELOAD: 'w', GOFLAGS: '-v', SSL_CERT: 'v', HOTEL_ID: 'u' };
    assert.deepEqual(build({ env }).env, env);
  });

  it('rejects values that are not strings or hold NUL bytes, without quoting them', () => {
    for (const value of [42, null, 'secret\0value']) {
      const error = refuse({ env: { TOKEN: value as string } });
      assert.match(error.message, /TOKEN/);
      assert.ok(!error.message.includes('secret'));
    }
    refuse({ env: ['A'] as unknown as Record<string, string> });
  });
});

describe('dockerRunArgs work directory', () => {
  const accepted = ['/home/u/repo', '/srv/a:b', '/srv/with space', '/srv/ünïcode/日本', '/srv/a=b', '/srv/repo/', '/variable', '/running', '/devices/x', '/tmp/x'];
  for (const cwd of accepted) {
    it(`mounts ${JSON.stringify(cwd)} as one argument`, () => {
      const { args } = build({ cwd });
      assert.ok(args.includes(`--mount=type=bind,source=${cwd},target=/work,readonly`));
      assert.ok(args.includes('--workdir=/work'));
    });
  }

  const rejected: { cwd: string; why: RegExp }[] = [
    { cwd: '', why: /absolute/ },
    { cwd: 'repo', why: /absolute/ },
    { cwd: './repo', why: /absolute/ },
    { cwd: '../repo', why: /absolute/ },
    { cwd: '~/repo', why: /absolute/ },
    { cwd: 'C:\\repo', why: /absolute/ },
    { cwd: '/a/../etc', why: /normalized/ },
    { cwd: '/a/./b', why: /normalized/ },
    { cwd: '//a', why: /normalized/ },
    { cwd: '/a//b', why: /normalized/ },
    { cwd: '/a/..', why: /normalized/ },
    { cwd: '/srv/a,b', why: /commas/ },
    { cwd: '/srv/a,source=/,target=/x', why: /commas/ },
    { cwd: '/srv/"a"', why: /quotes/ },
    { cwd: '/srv/a\nb', why: /control/ },
    { cwd: '/srv/a\r', why: /control/ },
    { cwd: '/srv/a\tb', why: /control/ },
    { cwd: '/srv/a\0', why: /control/ },
    { cwd: '/srv/a\u007f', why: /control/ },
    { cwd: '/', why: /host root/ },
    { cwd: '/var', why: /host root/ },
    { cwd: '/var/', why: /host root/ },
    { cwd: '/run', why: /host root/ },
    { cwd: '/run/user/1000', why: /host root/ },
    { cwd: '/var/run', why: /host root/ },
    { cwd: '/var/run/docker.sock', why: /host root/ },
    { cwd: '/home/u/docker.sock', why: /host root/ },
    { cwd: '/proc/1/root', why: /host root/ },
    { cwd: '/sys', why: /host root/ },
    { cwd: '/dev', why: /host root/ },
  ];
  for (const { cwd, why } of rejected) {
    it(`rejects cwd ${JSON.stringify(cwd)}`, () => {
      const error = refuse({ cwd });
      assert.match(error.message, why);
      assert.deepEqual(error.details, { field: 'cwd' });
      assert.ok(!/[\n\r\0]/.test(error.message));
    });
  }

  it('rejects a non-string cwd', () => {
    assert.match(refuse({ cwd: undefined as unknown as string }).message, /absolute/);
  });
});

describe('dockerRunArgs command and arguments', () => {
  it('puts the command in --entrypoint and option-looking args after the image', () => {
    const hostile = ['--privileged', '-v', '/:/host', '--network=host', '; rm -rf /', '$(id)', '', 'a\nb'];
    const { args } = build({ command: '--privileged', args: hostile });
    const at = args.indexOf(IMAGE);
    assert.equal(args[at - 1], '--entrypoint=--privileged');
    assert.deepEqual(args.slice(at + 1), hostile);
    assert.ok(!options(args).includes('--privileged'));
  });

  it('keeps a command with spaces or equals signs as one value', () => {
    assert.ok(build({ command: '/usr/local/bin/my tool=x' }).args.includes('--entrypoint=/usr/local/bin/my tool=x'));
  });

  const rejected: { spec: Partial<DockerRunSpec>; field: string }[] = [
    { spec: { command: '' }, field: 'command' },
    { spec: { command: 'node\0' }, field: 'command' },
    { spec: { command: 1 as unknown as string }, field: 'command' },
    { spec: { args: ['ok', 'bad\0'] }, field: 'args' },
    { spec: { args: [1] as unknown as string[] }, field: 'args' },
    { spec: { args: 'test.js' as unknown as string[] }, field: 'args' },
  ];
  for (const { spec, field } of rejected) {
    it(`rejects ${field} ${JSON.stringify(spec[field as keyof DockerRunSpec])}`, () => {
      assert.deepEqual(refuse(spec).details, { field });
    });
  }
});

describe('dockerRunArgs invalid policy and name', () => {
  const rejected: { policy: Record<string, unknown>; field: string }[] = [
    { policy: { memoryBytes: 6 * 1024 * 1024 - 1 }, field: 'policy.memoryBytes' },
    { policy: { memoryBytes: 1.5e9 + 0.5 }, field: 'policy.memoryBytes' },
    { policy: { memoryBytes: '512m' }, field: 'policy.memoryBytes' },
    { policy: { memoryBytes: Infinity }, field: 'policy.memoryBytes' },
    { policy: { cpus: 0 }, field: 'policy.cpus' },
    { policy: { cpus: 0.009 }, field: 'policy.cpus' },
    { policy: { cpus: 1025 }, field: 'policy.cpus' },
    { policy: { cpus: Number.NaN }, field: 'policy.cpus' },
    { policy: { cpus: '1' }, field: 'policy.cpus' },
    { policy: { pidsLimit: 0 }, field: 'policy.pidsLimit' },
    { policy: { pidsLimit: -1 }, field: 'policy.pidsLimit' },
    { policy: { pidsLimit: 1.5 }, field: 'policy.pidsLimit' },
    { policy: { tmpfsBytes: 0 }, field: 'policy.tmpfsBytes' },
    { policy: { tmpfsBytes: 1e300 }, field: 'policy.tmpfsBytes' },
    { policy: { user: '0' }, field: 'policy.user' },
    // A bare uid with no passwd entry in the image runs with gid 0.
    { policy: { user: '1001' }, field: 'policy.user' },
    { policy: { user: '0:0' }, field: 'policy.user' },
    { policy: { user: '1000:0' }, field: 'policy.user' },
    { policy: { user: '000' }, field: 'policy.user' },
    { policy: { user: 'root' }, field: 'policy.user' },
    { policy: { user: 'node' }, field: 'policy.user' },
    { policy: { user: '1000:' }, field: 'policy.user' },
    { policy: { user: '-1' }, field: 'policy.user' },
    { policy: { user: '1000\n' }, field: 'policy.user' },
    { policy: { user: '4294967295' }, field: 'policy.user' },
    { policy: { user: 1000 }, field: 'policy.user' },
    { policy: { writable: 'yes' }, field: 'policy.writable' },
    { policy: { allowTags: 1 }, field: 'policy.allowTags' },
    { policy: { network: 'host' }, field: 'policy.network' },
    { policy: { network: 'bridge' }, field: 'policy.network' },
    { policy: { network: 'container:abc' }, field: 'policy.network' },
  ];
  for (const { policy, field } of rejected) {
    it(`rejects ${JSON.stringify(policy)}`, () => {
      assert.deepEqual(refuse({ policy: policy as DockerPolicy }).details, { field });
    });
  }

  for (const policy of [null, 'abc', 42, true, ['writable']]) {
    it(`rejects policy ${JSON.stringify(policy)} that is not an object`, () => {
      assert.deepEqual(refuse({ policy: policy as unknown as DockerPolicy }).details, { field: 'policy' });
    });
  }

  for (const name of ['', '-x', '_x', 'a b', 'a/b', 'a\n', `a${'b'.repeat(128)}`, '--privileged']) {
    it(`rejects container name ${JSON.stringify(name).slice(0, 40)}`, () => {
      assert.deepEqual(refuse({ name }).details, { field: 'name' });
    });
  }

  it('accepts a container name of 128 characters', () => {
    const name = `a${'b'.repeat(127)}`;
    assert.equal(build({ name }).name, name);
  });
});
