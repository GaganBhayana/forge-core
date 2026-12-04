import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

interface Entry {
  'forge-core-source': string;
  types: string;
  default: string;
}

/** The package's module entry points (everything in `exports` except `./package.json`). */
async function moduleEntries(): Promise<[string, Entry][]> {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
  return Object.entries(pkg.exports).filter((pair): pair is [string, Entry] => pair[0] !== './package.json');
}

/** The TypeScript compiler: the local install when present (CI), else `tsc` on PATH (offline sessions). */
function tscCommand(): { command: string; prefix: string[] } {
  try {
    return { command: process.execPath, prefix: [createRequire(import.meta.url).resolve('typescript/bin/tsc')] };
  } catch {
    return { command: 'tsc', prefix: [] };
  }
}

test('every export maps its source file to the matching dist .d.ts and .js, types before default', async () => {
  const entries = await moduleEntries();
  assert.ok(entries.length >= 8);
  for (const [name, entry] of entries) {
    assert.deepEqual(Object.keys(entry), ['forge-core-source', 'types', 'default'], name);
    assert.match(entry['forge-core-source'], /^\.\/src\/[\w/-]+\.ts$/, name);
    const base = entry['forge-core-source'].replace(/^\.\/src\//, './dist/').replace(/\.ts$/, '');
    assert.equal(entry.types, `${base}.d.ts`, name);
    assert.equal(entry.default, `${base}.js`, name);
  }
});

test('the build emits JavaScript and declarations for every entry point, without tests', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'forge-core-build-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const { command, prefix } = tscCommand();
  try {
    await run(command, [...prefix, '-p', join(root, 'tsconfig.build.json'), '--outDir', outDir], { timeout: 120_000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      t.skip('TypeScript compiler not found');
      return;
    }
    const output = error as { stdout?: string; stderr?: string };
    assert.fail(`build failed:\n${output.stdout ?? ''}${output.stderr ?? ''}`);
  }

  const emitted = await readdir(outDir, { recursive: true });
  assert.deepEqual(emitted.filter((file) => file.includes('.test.')), []);

  for (const [name, entry] of await moduleEntries()) {
    const built = (target: string): string => join(outDir, target.replace(/^\.\/dist\//, ''));
    await access(built(entry.types));
    const fromDist: object = await import(pathToFileURL(built(entry.default)).href);
    const fromSource: object = await import(pathToFileURL(join(root, entry['forge-core-source'])).href);
    assert.deepEqual(Object.keys(fromDist).sort(), Object.keys(fromSource).sort(), name);
  }
});
