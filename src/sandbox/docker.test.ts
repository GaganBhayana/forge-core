import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DOCKER_KILL_TIMEOUT_MS, createDockerRunner } from './docker.ts';
import { createLocalRunner } from './local.ts';
import type { RunOptions, RunOutput, Runner } from './types.ts';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';

const IMAGE = `alpine@sha256:${'a'.repeat(64)}`;
const CWD = '/srv/job';

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

type Reply = Partial<RunOutput> | ForgeError;

/** A runner that records every call and answers with the next canned reply. */
class FakeRunner implements Runner {
  readonly calls: Call[] = [];
  readonly #replies: readonly Reply[];

  constructor(replies: readonly Reply[] = []) {
    this.#replies = replies;
  }

  async run(command: string, args: readonly string[], options: RunOptions): Promise<Result<RunOutput, ForgeError>> {
    const reply = this.#replies[this.calls.length] ?? {};
    this.calls.push({ command, args: [...args], options });
    if (reply instanceof ForgeError) return err(reply);
    return ok({
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      truncated: false,
      timedOut: false,
      durationMs: 5,
      ...reply,
    });
  }
}

function value(result: Result<RunOutput, ForgeError>): RunOutput {
  assert.ok(result.ok, result.ok ? '' : `expected ok, got ${result.error.code}: ${result.error.message}`);
  return result.value;
}

function failure(result: Result<RunOutput, ForgeError>): ForgeError {
  assert.ok(!result.ok, 'expected an error result');
  return result.error;
}

function nameOf(args: readonly string[]): string {
  const option = args.find((arg) => arg.startsWith('--name='));
  assert.ok(option, 'no --name in the docker arguments');
  return option.slice('--name='.length);
}

describe('createDockerRunner normal runs', () => {
  it('starts docker run with the policy arguments through the local runner', async () => {
    const fake = new FakeRunner([{ stdout: 'hi\n', stdoutBytes: 3 }]);
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    const out = value(await runner.run('echo', ['hi'], { cwd: CWD, timeoutMs: 5_000, maxOutputBytes: 100 }));
    assert.equal(out.stdout, 'hi\n');
    assert.equal(out.exitCode, 0);
    assert.equal(fake.calls.length, 1);
    const [call] = fake.calls;
    assert.equal(call?.command, 'docker');
    assert.equal(call?.args[0], 'run');
    assert.ok(call?.args.includes('--pull=never'));
    assert.ok(call?.args.includes('--network=none'));
    assert.ok(call?.args.includes('--entrypoint=echo'));
    assert.deepEqual(call?.args.slice(-2), [IMAGE, 'hi']);
    assert.deepEqual(call?.options, { cwd: CWD, env: {}, timeoutMs: 5_000, maxOutputBytes: 100 });
  });

  it('uses the given docker executable and a fresh container name per run', async () => {
    const fake = new FakeRunner();
    const runner = createDockerRunner({ image: IMAGE, docker: '/usr/local/bin/docker', local: fake });
    value(await runner.run('true', [], { cwd: CWD }));
    value(await runner.run('true', [], { cwd: CWD }));
    assert.equal(fake.calls[0]?.command, '/usr/local/bin/docker');
    assert.notEqual(nameOf(fake.calls[0]?.args ?? []), nameOf(fake.calls[1]?.args ?? []));
    assert.equal(fake.calls[0]?.options.timeoutMs, undefined, 'the local runner applies its own default timeout');
  });

  it('passes env values only through the CLI environment, never in the arguments', async () => {
    const fake = new FakeRunner();
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    const secret = 'sk-test-0123456789abcdef';
    value(await runner.run('sh', ['-c', 'echo "$TOKEN"'], { cwd: CWD, env: { TOKEN: secret, MODE: 'ci' } }));
    const [call] = fake.calls;
    assert.deepEqual(call?.options.env, { TOKEN: secret, MODE: 'ci' });
    assert.ok(call?.args.includes('--env=TOKEN'));
    assert.ok(call?.args.includes('--env=MODE'));
    assert.ok(!call?.args.some((arg) => arg.includes(secret) || arg.startsWith('--env=MODE=') || arg.startsWith('--env=TOKEN=')));
  });

  it('returns the command exit code, including 126 and 127 without a Docker error line', async () => {
    const fake = new FakeRunner([{ exitCode: 3 }, { exitCode: 127, stderr: 'sh: foo: not found\n' }, { exitCode: 126 }]);
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    assert.equal(value(await runner.run('sh', ['-c', 'exit 3'], { cwd: CWD })).exitCode, 3);
    assert.equal(value(await runner.run('sh', ['-c', 'foo'], { cwd: CWD })).exitCode, 127);
    assert.equal(value(await runner.run('sh', ['-c', 'exit 126'], { cwd: CWD })).exitCode, 126);
  });

  it('returns a command exit 125 without a Docker error line, such as git bisect run’s skip', async () => {
    const fake = new FakeRunner([{ exitCode: 125, stderr: 'skip\n' }, { exitCode: 125 }]);
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    const out = value(await runner.run('sh', ['-c', 'echo skip >&2; exit 125'], { cwd: CWD }));
    assert.equal(out.exitCode, 125);
    assert.equal(out.stderr, 'skip\n');
    assert.equal(value(await runner.run('sh', ['-c', 'exit 125'], { cwd: CWD })).exitCode, 125);
  });

  it('returns the exit when the command printed to stdout or logged Docker text mid-line', async () => {
    const daemonLine = 'docker: Error response from daemon: failed to create task: exec: "x": executable file not found\n';
    const fake = new FakeRunner([
      { exitCode: 127, stdout: 'built\n', stdoutBytes: 6, stderr: daemonLine },
      { exitCode: 125, stdout: 'ok\n', stdoutBytes: 3, stderr: daemonLine },
      { exitCode: 127, stderr: 'test log: Error response from daemon: 404\nOCI runtime create failed in fixture\n' },
    ]);
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    const built = value(await runner.run('sh', ['-c', 'make'], { cwd: CWD }));
    assert.equal(built.exitCode, 127);
    assert.equal(built.stdout, 'built\n');
    assert.equal(value(await runner.run('sh', ['-c', 'make'], { cwd: CWD })).exitCode, 125);
    assert.equal(value(await runner.run('sh', ['-c', 'make'], { cwd: CWD })).exitCode, 127);
  });
});

describe('createDockerRunner timeout', () => {
  it('kills the container by name after the CLI timed out', async () => {
    const fake = new FakeRunner([{ exitCode: null, signal: 'SIGKILL', timedOut: true, stdout: 'partial' }, { exitCode: 0 }]);
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    const out = value(await runner.run('sleep', ['600'], { cwd: CWD, timeoutMs: 1_000 }));
    assert.equal(out.timedOut, true);
    assert.equal(out.stdout, 'partial');
    assert.equal(fake.calls.length, 2);
    const kill = fake.calls[1];
    assert.equal(kill?.command, 'docker');
    assert.deepEqual(kill?.args, ['kill', nameOf(fake.calls[0]?.args ?? [])]);
    assert.deepEqual(kill?.options.env, {});
    assert.equal(kill?.options.timeoutMs, DOCKER_KILL_TIMEOUT_MS);
  });

  it('accepts a container that was already gone when killed', async () => {
    const fake = new FakeRunner([
      { exitCode: null, signal: 'SIGKILL', timedOut: true },
      { exitCode: 1, stderr: 'Error response from daemon: No such container: forge-sandbox-x\n' },
    ]);
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    assert.equal(value(await runner.run('sleep', ['600'], { cwd: CWD, timeoutMs: 1_000 })).timedOut, true);
  });

  it('reports UPSTREAM naming the container when the kill fails', async () => {
    const fake = new FakeRunner([
      { exitCode: null, signal: 'SIGKILL', timedOut: true },
      { exitCode: 1, stderr: 'Cannot connect to the Docker daemon\n' },
    ]);
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    const error = failure(await runner.run('sleep', ['600'], { cwd: CWD, timeoutMs: 1_000 }));
    const name = nameOf(fake.calls[0]?.args ?? []);
    assert.equal(error.code, 'UPSTREAM');
    assert.match(error.message, new RegExp(`container ${name} may still be running`));
    assert.equal(error.details.container, name);
  });

  it('reports UPSTREAM when the kill itself times out or cannot start', async () => {
    const hung = new FakeRunner([{ timedOut: true, exitCode: null }, { timedOut: true, exitCode: null }]);
    const error = failure(await createDockerRunner({ image: IMAGE, local: hung }).run('sleep', ['9'], { cwd: CWD }));
    assert.match(error.message, /docker kill timed out/);
    const gone = new FakeRunner([{ timedOut: true, exitCode: null }, new ForgeError('NOT_FOUND', 'cannot start docker')]);
    const error2 = failure(await createDockerRunner({ image: IMAGE, local: gone }).run('sleep', ['9'], { cwd: CWD }));
    assert.equal(error2.code, 'UPSTREAM');
    assert.match(error2.message, /could not start \(NOT_FOUND\)/);
  });
});

describe('createDockerRunner start failures', () => {
  it('reports a missing image as NOT_FOUND naming the image', async () => {
    const stderr = `Unable to find image '${IMAGE}' locally\ndocker: Error response from daemon: No such image: ${IMAGE}\n`;
    const fake = new FakeRunner([{ exitCode: 125, stderr }]);
    const error = failure(await createDockerRunner({ image: IMAGE, local: fake }).run('true', [], { cwd: CWD }));
    assert.equal(error.code, 'NOT_FOUND');
    assert.ok(error.message.includes(IMAGE));
    assert.equal(error.details.image, IMAGE);
    assert.equal(fake.calls.length, 1, 'nothing is pulled or retried');
  });

  it('reports Docker’s error after a CLI warning line as a start failure', async () => {
    const stderr =
      'WARNING: Your kernel does not support swap limit capabilities or the cgroup is not mounted. Memory limited without swap.\n' +
      'docker: Error response from daemon: failed to create task for container: exec: "nope": executable file not found in $PATH\n';
    const fake = new FakeRunner([{ exitCode: 127, stderr }]);
    const error = failure(await createDockerRunner({ image: IMAGE, local: fake }).run('nope', [], { cwd: CWD }));
    assert.equal(error.code, 'NOT_FOUND');
  });

  it('reports other exit 125 failures as UPSTREAM with Docker’s message', async () => {
    const stderr = 'docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist.\n';
    const fake = new FakeRunner([{ exitCode: 125, stderr }]);
    const error = failure(await createDockerRunner({ image: IMAGE, local: fake }).run('true', [], { cwd: CWD }));
    assert.equal(error.code, 'UPSTREAM');
    assert.equal(error.details.exitCode, 125);
    assert.equal(error.details.stderr, stderr);
  });

  it('reports 126 and 127 with a Docker error line as start failures', async () => {
    const fake = new FakeRunner([
      { exitCode: 127, stderr: 'docker: Error response from daemon: failed to create task: exec: "nope": executable file not found in $PATH\n' },
      { exitCode: 126, stderr: 'docker: Error response from daemon: failed to create task: exec: "/work/run.sh": permission denied\n' },
    ]);
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    const missing = failure(await runner.run('nope', [], { cwd: CWD }));
    assert.equal(missing.code, 'NOT_FOUND');
    assert.match(missing.message, /command not found in the image: nope/);
    const denied = failure(await runner.run('/work/run.sh', [], { cwd: CWD }));
    assert.equal(denied.code, 'INVALID_INPUT');
  });

  it('cuts long Docker messages in details', async () => {
    const fake = new FakeRunner([{ exitCode: 125, stderr: `docker: ${'x'.repeat(5_000)}` }]);
    const error = failure(await createDockerRunner({ image: IMAGE, local: fake }).run('true', [], { cwd: CWD }));
    assert.equal(String(error.details.stderr).length, 2_003);
  });

  it('passes through a local runner error, such as a missing docker executable', async () => {
    const fake = new FakeRunner([new ForgeError('NOT_FOUND', 'cannot start docker')]);
    const error = failure(await createDockerRunner({ image: IMAGE, local: fake }).run('true', [], { cwd: CWD }));
    assert.equal(error.code, 'NOT_FOUND');
    assert.equal(fake.calls.length, 1);
  });
});

describe('createDockerRunner input checks', () => {
  it('returns dockerRunArgs errors before starting anything', async () => {
    const fake = new FakeRunner();
    const tagged = failure(await createDockerRunner({ image: 'alpine:3', local: fake }).run('true', [], { cwd: CWD }));
    assert.equal(tagged.code, 'INVALID_INPUT');
    assert.equal(tagged.details.field, 'image');
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    const relative = failure(await runner.run('true', [], { cwd: 'work' }));
    assert.equal(relative.details.field, 'cwd');
    const reserved = failure(await runner.run('true', [], { cwd: CWD, env: { DOCKER_HOST: 'tcp://evil:2375' } }));
    assert.equal(reserved.details.field, 'env');
    assert.ok(!reserved.message.includes('evil'));
    assert.equal(fake.calls.length, 0);
  });

  it('keeps network none unless the policy allows the default network', async () => {
    const fake = new FakeRunner();
    const locked = createDockerRunner({ image: IMAGE, local: fake });
    value(await locked.run('true', [], { cwd: CWD, network: 'none' }));
    assert.ok(fake.calls[0]?.args.includes('--network=none'));
    const refused = failure(await locked.run('true', [], { cwd: CWD, network: 'default' }));
    assert.equal(refused.code, 'INVALID_INPUT');
    assert.equal(refused.details.field, 'network');
    assert.equal(fake.calls.length, 1);
  });

  it('uses the policy network by default and lets a run ask for none', async () => {
    const fake = new FakeRunner();
    const open = createDockerRunner({ image: IMAGE, policy: { network: 'default' }, local: fake });
    value(await open.run('true', [], { cwd: CWD }));
    value(await open.run('true', [], { cwd: CWD, network: 'none' }));
    value(await open.run('true', [], { cwd: CWD, network: 'default' }));
    assert.deepEqual(
      fake.calls.map((call) => call.args.find((arg) => arg.startsWith('--network='))),
      ['--network=bridge', '--network=none', '--network=bridge'],
    );
  });

  it('reports a bad policy network as INVALID_INPUT and throws for a bad run network', async () => {
    const fake = new FakeRunner();
    const badPolicy = createDockerRunner({ image: IMAGE, policy: { network: 'host' as never }, local: fake });
    assert.equal(failure(await badPolicy.run('true', [], { cwd: CWD })).details.field, 'policy.network');
    for (const network of ['none', 'default'] as const) {
      const error = failure(await badPolicy.run('true', [], { cwd: CWD, network }));
      assert.equal(error.code, 'INVALID_INPUT');
      assert.equal(error.details.field, 'policy.network', `a run asking for ${network}`);
    }
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    await assert.rejects(runner.run('true', [], { cwd: CWD, network: 'host' as never }), TypeError);
    assert.equal(fake.calls.length, 0);
  });

  it('rejects a bad docker executable or local runner when created', () => {
    assert.throws(() => createDockerRunner({ image: IMAGE, docker: '' }), TypeError);
    assert.throws(() => createDockerRunner({ image: IMAGE, local: {} as Runner }), TypeError);
  });
});

/** The `docker` executable on `PATH`, if any. */
async function dockerOnPath(): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, 'docker');
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

interface DockerSetup {
  readonly docker: string;
  readonly digest: string;
  readonly dir: string;
  readonly local: Runner;
}

/**
 * Runs `body` with the `docker` CLI and a local alpine image pinned by its repo digest,
 * or skips the test with a reason when either is missing (images are never pulled).
 */
async function withDocker(t: TestContext, body: (setup: DockerSetup) => Promise<void>): Promise<void> {
  const docker = await dockerOnPath();
  if (docker === undefined) {
    t.skip('docker is not on PATH');
    return;
  }
  const local = createLocalRunner({ inheritEnv: ['PATH', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'HOME'] });
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'forge-docker-')));
  try {
    const inspect = await local.run(docker, ['image', 'inspect', '--format', '{{index .RepoDigests 0}}', 'alpine'], {
      cwd: dir,
      timeoutMs: 30_000,
    });
    const digest = inspect.ok && inspect.value.exitCode === 0 ? inspect.value.stdout.trim() : '';
    if (!/^\S+@sha256:[a-f0-9]{64}$/.test(digest)) {
      t.skip('no local alpine image with a repo digest (images are never pulled), or the daemon is unreachable');
      return;
    }
    await body({ docker, digest, dir, local });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('createDockerRunner with Docker', () => {
  it('runs alpine by digest', async (t) => {
    await withDocker(t, async ({ docker, digest, dir, local }) => {
      const runner = createDockerRunner({ image: digest, docker, local });
      const out = value(await runner.run('sh', ['-c', 'echo "$GREETING from $(id -u)"'], { cwd: dir, env: { GREETING: 'hello' }, timeoutMs: 60_000 }));
      assert.equal(out.exitCode, 0);
      assert.equal(out.stdout, 'hello from 65534\n');
    });
  });

  it('keeps the command’s own exit 125', async (t) => {
    await withDocker(t, async ({ docker, digest, dir, local }) => {
      const runner = createDockerRunner({ image: digest, docker, local });
      const out = value(await runner.run('sh', ['-c', 'echo skip >&2; exit 125'], { cwd: dir, timeoutMs: 60_000 }));
      assert.equal(out.exitCode, 125);
      assert.equal(out.stderr, 'skip\n');
    });
  });

  it('stops the container when the run times out', async (t) => {
    await withDocker(t, async ({ docker, digest, dir, local }) => {
      const names: string[] = [];
      const recording: Runner = {
        run(command, args, options) {
          if (args[0] === 'run') names.push(nameOf(args));
          return local.run(command, args, options);
        },
      };
      const runner = createDockerRunner({ image: digest, docker, local: recording });
      const out = value(await runner.run('sleep', ['30'], { cwd: dir, timeoutMs: 2_000 }));
      assert.equal(out.timedOut, true);
      assert.equal(names.length, 1);
      const running = await local.run(docker, ['ps', '--quiet', '--filter', `name=^/${names[0]}$`], { cwd: dir, timeoutMs: 30_000 });
      assert.ok(running.ok && running.value.exitCode === 0, 'docker ps failed');
      assert.equal(running.value.stdout, '', 'the container is still running');
    });
  });
});

describe('createDockerRunner collect', () => {
  async function jobDir(t: TestContext): Promise<string> {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'forge-docker-collect-')));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    return cwd;
  }

  async function writeArtifact(cwd: string): Promise<void> {
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(cwd, 'out'));
    await writeFile(join(cwd, 'out', 'report.json'), '{"ok":true}');
  }

  it('reads the collect directory on the host after the container ends', async (t) => {
    const cwd = await jobDir(t);
    const fake = new FakeRunner();
    // The fake "container" writes into the mounted work directory while it runs.
    const local: Runner = {
      run: async (command, args, options) => {
        await writeArtifact(cwd);
        return fake.run(command, args, options);
      },
    };
    const runner = createDockerRunner({ image: IMAGE, local, policy: { writable: true } });
    const out = value(await runner.run('make', ['report'], { cwd, collect: { dir: 'out', maxFiles: 5, maxBytes: 1000 } }));
    assert.deepEqual(out.artifacts?.map((a) => [a.path, Buffer.from(a.bytes).toString()]), [['report.json', '{"ok":true}']]);
    assert.equal(out.artifactReport?.limit, null);
    assert.equal(fake.calls.length, 1);
    assert.equal('collect' in (fake.calls[0]?.options ?? {}), false, 'collect must not reach the docker CLI run');
  });

  it('collects after docker kill when the run timed out', async (t) => {
    const cwd = await jobDir(t);
    await writeArtifact(cwd);
    const fake = new FakeRunner([{ timedOut: true, exitCode: null, signal: 'SIGKILL' }, { exitCode: 0 }]);
    const runner = createDockerRunner({ image: IMAGE, local: fake });
    const out = value(await runner.run('sleep', ['99'], { cwd, collect: { dir: 'out', maxFiles: 5, maxBytes: 1000 } }));
    assert.equal(out.timedOut, true);
    assert.equal(fake.calls[1]?.args[0], 'kill');
    assert.equal(out.artifacts?.length, 1);
  });

  it('does not collect when the container could not start or be stopped', async (t) => {
    const cwd = await jobDir(t);
    await writeArtifact(cwd);
    const collect = { dir: 'out', maxFiles: 5, maxBytes: 1000 };
    const notStarted = new FakeRunner([{ exitCode: 125, stderr: 'docker: Error response from daemon: boom\n' }]);
    assert.equal(failure(await createDockerRunner({ image: IMAGE, local: notStarted }).run('x', [], { cwd, collect })).code, 'UPSTREAM');
    const notKilled = new FakeRunner([{ timedOut: true, exitCode: null }, { exitCode: 1, stderr: 'permission denied' }]);
    assert.equal(failure(await createDockerRunner({ image: IMAGE, local: notKilled }).run('x', [], { cwd, collect })).code, 'UPSTREAM');
  });

  it('throws for bad collect options before starting docker', async () => {
    const fake = new FakeRunner();
    const run = createDockerRunner({ image: IMAGE, local: fake }).run('x', [], { cwd: CWD, collect: { dir: '/etc', maxFiles: 1, maxBytes: 1 } });
    await assert.rejects(run, TypeError);
    assert.equal(fake.calls.length, 0);
  });
});
