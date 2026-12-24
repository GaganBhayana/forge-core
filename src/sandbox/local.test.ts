import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { EXIT_DRAIN_MS, buildChildEnv, createLocalRunner } from './local.ts';
import type { RunOutput } from './types.ts';
import type { Clock } from '../util/clock.ts';
import type { Result } from '../util/result.ts';
import type { ForgeError } from '../util/errors.ts';

const NODE = process.execPath;
let dir = '';

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forge-sandbox-'));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function node(script: string): [string, string[]] {
  return [NODE, ['-e', script]];
}

function value(result: Result<RunOutput, ForgeError>): RunOutput {
  assert.ok(result.ok, result.ok ? '' : `expected ok, got ${result.error.code}: ${result.error.message}`);
  return result.value;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

describe('createLocalRunner exit status', () => {
  it('captures stdout, stderr and exit code 0', async () => {
    const out = value(await createLocalRunner().run(...node('process.stdout.write("out"); process.stderr.write("err")'), { cwd: dir }));
    assert.equal(out.exitCode, 0);
    assert.equal(out.signal, null);
    assert.equal(out.stdout, 'out');
    assert.equal(out.stderr, 'err');
    assert.equal(out.stdoutBytes, 3);
    assert.equal(out.truncated, false);
    assert.equal(out.timedOut, false);
    assert.ok(out.durationMs >= 0);
  });

  it('returns a non-zero exit code as a successful run', async () => {
    const out = value(await createLocalRunner().run(...node('process.exit(3)'), { cwd: dir }));
    assert.equal(out.exitCode, 3);
    assert.equal(out.signal, null);
    assert.equal(out.timedOut, false);
  });

  it('reports a process ended by a signal', async () => {
    const out = value(await createLocalRunner().run(...node('process.kill(process.pid, "SIGTERM")'), { cwd: dir }));
    assert.equal(out.exitCode, null);
    assert.equal(out.signal, 'SIGTERM');
    assert.equal(out.timedOut, false);
  });

  it('passes arguments without a shell', async () => {
    const out = value(await createLocalRunner().run(NODE, ['-e', 'console.log(process.argv[1])', '$HOME; echo hi'], { cwd: dir }));
    assert.equal(out.stdout, '$HOME; echo hi\n');
  });

  it('honours cwd', async () => {
    const out = value(await createLocalRunner().run(...node('process.stdout.write(process.cwd())'), { cwd: dir }));
    assert.equal(await realpath(out.stdout), await realpath(dir));
  });

  it('measures durationMs with the injected clock', async () => {
    let time = 1_000;
    const clock: Clock = { now: () => (time += 7), sleep: async () => {} };
    const out = value(await createLocalRunner({ clock }).run(...node(''), { cwd: dir }));
    assert.equal(out.durationMs, 7);
  });
});

describe('createLocalRunner timeout', () => {
  it('kills a hung command and returns promptly', async () => {
    const started = Date.now();
    const out = value(await createLocalRunner().run(...node('process.stdout.write("started"); setInterval(() => {}, 1000)'), { cwd: dir, timeoutMs: 300 }));
    assert.ok(Date.now() - started < 5_000);
    assert.equal(out.timedOut, true);
    assert.equal(out.signal, 'SIGKILL');
    assert.equal(out.exitCode, null);
    assert.equal(out.stdout, 'started');
  });

  it('kills grandchildren in the process group', async () => {
    const marker = join(dir, 'timeout-marker');
    const started = Date.now();
    const out = value(
      await createLocalRunner().run('sh', ['-c', `(sleep 0.6; echo late > '${marker}') & sleep 30`], { cwd: dir, timeoutMs: 200 }),
    );
    assert.ok(Date.now() - started < 5_000);
    assert.equal(out.timedOut, true);
    await delay(1_000);
    assert.equal(await exists(marker), false, 'the background grandchild should have been killed');
  });

  it('kills processes left in the group when the command exits', async () => {
    const marker = join(dir, 'exit-marker');
    const started = Date.now();
    const out = value(await createLocalRunner().run('sh', ['-c', `(sleep 0.6; echo late > '${marker}') & echo done`], { cwd: dir, timeoutMs: 10_000 }));
    assert.ok(Date.now() - started < 5_000);
    assert.equal(out.exitCode, 0);
    assert.equal(out.timedOut, false);
    assert.equal(out.stdout, 'done\n');
    await delay(1_000);
    assert.equal(await exists(marker), false, 'the leftover background process should have been killed');
  });

  // Starts a detached (setsid) grandchild that inherits stdout and lives for 3 s.
  const escape = 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }).unref();';

  it('returns soon after exit when a process outside the group holds the pipes', async () => {
    const started = Date.now();
    const out = value(await createLocalRunner().run(...node(`${escape} setTimeout(() => console.log("done"), 300)`), { cwd: dir, timeoutMs: 10_000 }));
    const elapsed = Date.now() - started;
    assert.ok(elapsed < EXIT_DRAIN_MS + 2_000, `took ${elapsed} ms`);
    assert.equal(out.exitCode, 0);
    assert.equal(out.timedOut, false);
    assert.equal(out.stdout, 'done\n');
  });

  it('still returns at the timeout when a process outside the group holds the pipes', async () => {
    const started = Date.now();
    const out = value(await createLocalRunner().run(...node(`${escape} setInterval(() => {}, 1000)`), { cwd: dir, timeoutMs: 300 }));
    assert.ok(Date.now() - started < 2_500);
    assert.equal(out.timedOut, true);
    assert.equal(out.signal, 'SIGKILL');
  });
});

describe('createLocalRunner output cap', () => {
  it('keeps the first maxOutputBytes of stdout and counts the rest', async () => {
    const out = value(await createLocalRunner().run(...node('process.stdout.write("a".repeat(200000))'), { cwd: dir, maxOutputBytes: 1000 }));
    assert.equal(out.exitCode, 0);
    assert.equal(out.stdout, 'a'.repeat(1000));
    assert.equal(out.stdoutBytes, 200_000);
    assert.equal(out.truncated, true);
  });

  it('caps stderr separately from stdout', async () => {
    const out = value(
      await createLocalRunner().run(...node('process.stdout.write("ok"); process.stderr.write("e".repeat(5000))'), { cwd: dir, maxOutputBytes: 10 }),
    );
    assert.equal(out.stdout, 'ok');
    assert.equal(out.stderr, 'e'.repeat(10));
    assert.equal(out.stderrBytes, 5000);
    assert.equal(out.truncated, true);
  });

  it('counts bytes, not characters, and never splits a character', async () => {
    const out = value(await createLocalRunner().run(...node('process.stdout.write("é".repeat(10))'), { cwd: dir, maxOutputBytes: 5 }));
    assert.equal(out.stdout, 'éé');
    assert.equal(out.stdoutBytes, 20);
    assert.equal(out.truncated, true);
  });

  it('does not flag output exactly at the cap', async () => {
    const out = value(await createLocalRunner().run(...node('process.stdout.write("é".repeat(10))'), { cwd: dir, maxOutputBytes: 20 }));
    assert.equal(out.stdout, 'é'.repeat(10));
    assert.equal(out.truncated, false);
  });

  it('keeps nothing with a cap of 0', async () => {
    const out = value(await createLocalRunner().run(...node('console.log("x")'), { cwd: dir, maxOutputBytes: 0 }));
    assert.equal(out.stdout, '');
    assert.equal(out.stdoutBytes, 2);
    assert.equal(out.truncated, true);
  });
});

describe('createLocalRunner environment', () => {
  const printEnv = node('process.stdout.write(JSON.stringify(process.env))');

  it('does not leak parent environment variables', async () => {
    process.env.FORGE_SANDBOX_LEAK_CHECK = 'parent-secret';
    try {
      const out = value(await createLocalRunner().run(...printEnv, { cwd: dir }));
      assert.deepEqual(JSON.parse(out.stdout), {});
    } finally {
      delete process.env.FORGE_SANDBOX_LEAK_CHECK;
    }
  });

  it('copies only allowlisted parent variables and lets run env win', async () => {
    const runner = createLocalRunner({
      inheritEnv: ['FORGE_A', 'FORGE_B', 'FORGE_MISSING'],
      parentEnv: { FORGE_A: 'a', FORGE_B: 'b', FORGE_SECRET: 's' },
    });
    const out = value(await runner.run(...printEnv, { cwd: dir, env: { FORGE_B: 'override', FORGE_C: 'c' } }));
    assert.deepEqual(JSON.parse(out.stdout), { FORGE_A: 'a', FORGE_B: 'override', FORGE_C: 'c' });
  });

  it('inherits allowlisted names from process.env by default', async () => {
    process.env.FORGE_SANDBOX_ALLOWED = 'yes';
    process.env.FORGE_SANDBOX_DENIED = 'no';
    try {
      const out = value(await createLocalRunner({ inheritEnv: ['FORGE_SANDBOX_ALLOWED'] }).run(...printEnv, { cwd: dir }));
      assert.deepEqual(JSON.parse(out.stdout), { FORGE_SANDBOX_ALLOWED: 'yes' });
    } finally {
      delete process.env.FORGE_SANDBOX_ALLOWED;
      delete process.env.FORGE_SANDBOX_DENIED;
    }
  });

  it('buildChildEnv ignores parent names outside the allowlist', () => {
    assert.deepEqual(buildChildEnv([], { PATH: '/bin' }, {}), {});
    assert.deepEqual(buildChildEnv(['PATH'], { PATH: '/bin' }, { X: '1' }), { PATH: '/bin', X: '1' });
  });

  it('buildChildEnv copies only own string values from the parent', () => {
    assert.deepEqual(buildChildEnv(['constructor', 'toString', 'hasOwnProperty'], {}, {}), {});
    const parent: Record<string, string | undefined> = { UNSET: undefined };
    assert.deepEqual(buildChildEnv(['UNSET'], parent, {}), {});
  });

  it('passes a __proto__ variable through as an ordinary name', async () => {
    const env = JSON.parse('{"__proto__": "p", "A": "1"}') as Record<string, string>;
    const out = value(await createLocalRunner().run(...printEnv, { cwd: dir, env }));
    assert.deepEqual(JSON.parse(out.stdout), { ['__proto__']: 'p', A: '1' });
  });
});

describe('createLocalRunner network', () => {
  it("refuses network: 'none' with INVALID_INPUT before starting the command", async () => {
    const marker = join(dir, 'network-none-ran');
    const result = await createLocalRunner().run(...node(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`), {
      cwd: dir,
      network: 'none',
    });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(result.error.details.field, 'network');
    assert.equal(await exists(marker), false);
  });

  it("runs with network: 'default' and rejects other values", async () => {
    assert.equal(value(await createLocalRunner().run(...node(''), { cwd: dir, network: 'default' })).exitCode, 0);
    await assert.rejects(createLocalRunner().run(...node(''), { cwd: dir, network: 'host' as never }), TypeError);
  });
});

describe('createLocalRunner start failures', () => {
  it('returns NOT_FOUND for a missing command', async () => {
    const result = await createLocalRunner().run('forge-no-such-command', [], { cwd: dir });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'NOT_FOUND');
    assert.match(result.error.message, /forge-no-such-command/);
  });

  it('returns NOT_FOUND for a missing cwd or a cwd that is a file', async () => {
    const file = join(dir, 'plain-file');
    await writeFile(file, 'x');
    for (const cwd of [join(dir, 'missing'), file]) {
      const result = await createLocalRunner().run(...node(''), { cwd });
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'NOT_FOUND');
      assert.match(result.error.message, /cwd/);
    }
  });

  it('returns INVALID_INPUT for a file that is not executable', async () => {
    const file = join(dir, 'not-executable');
    await writeFile(file, '#!/bin/sh\n');
    await chmod(file, 0o644);
    const result = await createLocalRunner().run(file, [], { cwd: dir });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
  });

  it('returns INVALID_INPUT for a NUL byte in an argument', async () => {
    const result = await createLocalRunner().run(NODE, ['a\0b'], { cwd: dir });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
  });
});

describe('createLocalRunner invalid options', () => {
  const runner = createLocalRunner();

  it('rejects bad timeoutMs values', async () => {
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
      await assert.rejects(runner.run(...node(''), { cwd: dir, timeoutMs }), RangeError, `timeoutMs ${timeoutMs}`);
    }
  });

  it('rejects bad maxOutputBytes values', async () => {
    for (const maxOutputBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(runner.run(...node(''), { cwd: dir, maxOutputBytes }), RangeError, `maxOutputBytes ${maxOutputBytes}`);
    }
  });

  it('rejects an empty command, an empty cwd and bad env entries', async () => {
    await assert.rejects(runner.run('', [], { cwd: dir }), TypeError);
    await assert.rejects(runner.run(NODE, [], { cwd: '' }), TypeError);
    await assert.rejects(runner.run(NODE, [], { cwd: dir, env: { 'A=B': '1' } }), TypeError);
    await assert.rejects(runner.run(NODE, [], { cwd: dir, env: { A: 'x\0y' } }), TypeError);
  });

  it('rejects a bad inheritEnv name when the runner is created', () => {
    assert.throws(() => createLocalRunner({ inheritEnv: [''] }), TypeError);
    assert.throws(() => createLocalRunner({ inheritEnv: ['A=B'] }), TypeError);
  });
});

describe('createLocalRunner collect', () => {
  const writeOut = 'const fs = require("fs"); fs.mkdirSync("out/sub", { recursive: true }); fs.writeFileSync("out/a.txt", "alpha"); fs.writeFileSync("out/sub/b.bin", Buffer.from([0, 255]));';

  it('returns the files the command wrote in the collect directory', async () => {
    const cwd = await mkdtemp(join(dir, 'collect-'));
    const out = value(await createLocalRunner().run(...node(writeOut), { cwd, collect: { dir: 'out', maxFiles: 10, maxBytes: 100 } }));
    assert.equal(out.exitCode, 0);
    assert.deepEqual(
      out.artifacts?.map((a) => [a.path, [...a.bytes]]),
      [
        ['a.txt', [...Buffer.from('alpha')]],
        ['sub/b.bin', [0, 255]],
      ],
    );
    assert.deepEqual(out.artifactReport, { dirFound: true, totalBytes: 7, skipped: [], skippedCount: 0, limit: null });
  });

  it('leaves artifacts out when the run does not ask for them', async () => {
    const cwd = await mkdtemp(join(dir, 'collect-'));
    const out = value(await createLocalRunner().run(...node(writeOut), { cwd }));
    assert.equal('artifacts' in out, false);
    assert.equal('artifactReport' in out, false);
  });

  it('collects after a timeout and after a failing exit', async () => {
    const cwd = await mkdtemp(join(dir, 'collect-'));
    const collect = { dir: 'out', maxFiles: 10, maxBytes: 100 };
    const hung = value(await createLocalRunner().run(...node(`${writeOut} setInterval(() => {}, 1000);`), { cwd, timeoutMs: 1_000, collect }));
    assert.equal(hung.timedOut, true);
    assert.equal(hung.artifacts?.length, 2);
    const failed = value(await createLocalRunner().run(...node(`${writeOut} process.exit(3);`), { cwd, collect }));
    assert.equal(failed.exitCode, 3);
    assert.equal(failed.artifacts?.length, 2);
  });

  it('reports a collect directory the command never made', async () => {
    const cwd = await mkdtemp(join(dir, 'collect-'));
    const out = value(await createLocalRunner().run(...node(''), { cwd, collect: { dir: 'out', maxFiles: 1, maxBytes: 1 } }));
    assert.deepEqual(out.artifacts, []);
    assert.equal(out.artifactReport?.dirFound, false);
  });

  it('reports dirFound: false when the command removed its own cwd', async () => {
    const cwd = await mkdtemp(join(dir, 'collect-'));
    const removeCwd = `${writeOut} fs.rmSync(process.cwd(), { recursive: true });`;
    const out = value(await createLocalRunner().run(...node(removeCwd), { cwd, collect: { dir: 'out', maxFiles: 10, maxBytes: 100 } }));
    assert.equal(out.exitCode, 0);
    assert.deepEqual(out.artifacts, []);
    assert.deepEqual(out.artifactReport, { dirFound: false, totalBytes: 0, skipped: [], skippedCount: 0, limit: null });
  });

  it('does not collect when the command cannot start', async () => {
    const cwd = await mkdtemp(join(dir, 'collect-'));
    const result = await createLocalRunner().run(join(cwd, 'missing'), [], { cwd, collect: { dir: '.', maxFiles: 1, maxBytes: 1 } });
    assert.equal(result.ok, false);
  });

  it('throws for bad collect options before starting the command', async () => {
    const cwd = await mkdtemp(join(dir, 'collect-'));
    const marker = join(cwd, 'started');
    const run = createLocalRunner().run(...node(`require("fs").writeFileSync(${JSON.stringify(marker)}, "")`), {
      cwd,
      collect: { dir: '../elsewhere', maxFiles: 1, maxBytes: 1 },
    });
    await assert.rejects(run, TypeError);
    assert.equal(await exists(marker), false);
  });
});
