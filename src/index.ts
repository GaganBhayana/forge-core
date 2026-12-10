/**
 * forge-core: shared engine for trustworthy AI-era developer tools.
 *
 * The root entry exports the utilities (`ok`, `err`, `ForgeError`, `createLogger`,
 * `retry`, ...) directly and every other module as a namespace (`github`, `evidence`,
 * `llm`, `sandbox`, `schema`, `http`, `queue`, `config`). Each module is also its own entry point,
 * for example `forge-core/github`, so a product can import only what it uses.
 */

/** The package version. Kept equal to `version` in `package.json` by a test. */
export const VERSION = '0.1.0';

export * from './util/index.ts';
export * as util from './util/index.ts';
export * as schema from './schema/index.ts';
export * as evidence from './evidence/index.ts';
export * as github from './github/index.ts';
export * as http from './http/index.ts';
export * as llm from './llm/index.ts';
export * as sandbox from './sandbox/index.ts';
export * as queue from './queue/index.ts';
export * as config from './config/index.ts';
