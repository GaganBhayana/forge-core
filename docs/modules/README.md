# Module pages

One page per `forge-core` entry point: what it does, its main calls, its errors and its security notes, with a runnable example from [`examples/`](../../examples/).

| Entry point | Page |
| --- | --- |
| `forge-core/util` (its names are also top-level exports of `forge-core`) | [util.md](util.md) |
| `forge-core/schema` | [schema.md](schema.md) |
| `forge-core/config` | [config.md](config.md) |
| `forge-core/http` | [http.md](http.md) |
| `forge-core/evidence` | [evidence.md](evidence.md) |
| `forge-core/queue` | [queue.md](queue.md) |

**Planned (FC-041b):** pages for `forge-core/github`, `forge-core/llm`, `forge-core/sandbox` and the root `forge-core` entry point. Until then, the [README](../../README.md#entry-points) covers them, with [docs/actions-runner.md](../actions-runner.md) for the Actions runner and [docs/hello-app.md](../hello-app.md) for a complete GitHub App.

Every code block that starts with a `// examples/<file>.ts` line is that file exactly, and `examples/examples.test.ts` runs it. `test/docs.test.ts` checks every relative link and anchor in the README and `docs/`.
