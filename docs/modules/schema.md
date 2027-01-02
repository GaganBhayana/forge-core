# forge-core/schema

A small runtime validator with static type inference, for config files, JSON from other processes and model answers. A schema checks an `unknown` value and returns a typed, freshly built copy, or every problem it found with the path to it. It has no dependencies and never uses `eval`.

```ts
import { object, string, number, optional, parse, type Infer } from 'forge-core/schema';
```

## Main calls

| Call | Accepts |
| --- | --- |
| `string({ min?, max?, pattern? })` | A string; `min` and `max` count UTF-16 code units. `pattern` must match the whole value (it is wrapped as `^(?:...)$`, and its `g`, `y` and `m` flags are dropped) |
| `number({ int?, min?, max? })` | A finite number; `NaN` and the infinities are refused |
| `boolean()` | `true` or `false` only (not `"true"`) |
| `enumOf(['a', 'b'])` | One of a fixed list of strings |
| `literal(value)` | Exactly one string, number, boolean or `null`, compared with `===` |
| `array(item, { min?, max? })` | An array whose items all match `item`; every bad item is reported |
| `object(shape, { unknownKeys? })` | A plain object (prototype `Object.prototype` or `null`) with the keys in `shape` |
| `optional(inner)` | `undefined`, or inside `object` a missing key |
| `nullable(inner)` | `null` or a value matching `inner` |
| `parse(schema, value, { maxIssues? })` | Runs a schema: `Result<T, SchemaIssue[]>` |
| `Infer<typeof schema>` | The TypeScript type a schema produces |
| `formatPath(segments)` | Formats a path as `rules[2].severity`; keys that are not identifiers become `["a.b"]` |

`object` drops unknown keys by default (`unknownKeys: 'strip'`). Use `unknownKeys: 'reject'` for files people write by hand, so a typo such as `threshhold:` is reported instead of ignored. An optional key that is missing or `undefined` is left out of the result.

## Errors

`parse` never throws for bad input. A failure is a list of `SchemaIssue { code, path, message }`, up to `maxIssues` (100 by default). `path` is empty for the root value. The codes are `invalid_type`, `too_small`, `too_big`, `not_integer`, `pattern`, `invalid_enum`, `invalid_literal` and `unknown_key`.

Building a schema that can never pass throws a `RangeError`: a non-finite bound, or `min` greater than `max`. So does a `maxIssues` that is not a positive integer.

## Security notes

- Messages describe the expected type and the kind of value received (`expected string, received number`); they never quote a string from the input. A `pattern` issue names the schema's pattern, and an enum issue lists the allowed values.
- **`path` can hold keys from the input**: an `unknown_key` issue names the unknown key, and keys of objects inside arrays or records appear in longer paths. `formatPath` JSON-quotes a key that is not an identifier, so control characters come out escaped, but Markdown does not: a key `[x](https://example.com)` is still a link. Escape paths (for example with `escapeText` from [forge-core/evidence](evidence.md)) before putting them in a comment or check run.
- The result is a new object: it holds only the keys in the shape, built with `Object.fromEntries`, so a `__proto__` key in the input is data and cannot change a prototype.
- Arrays, dates, maps and class instances are refused where a plain object is expected.
- `maxIssues` caps the work for a huge invalid input: checking stops once the list is full.

## Example

This example validates a triage verdict that another process or a model wrote. Its test shows the issue lines for a value with five problems:

```ts
// examples/schema.ts
import { err, type Result } from 'forge-core';
import { array, enumOf, literal, nullable, number, object, parse, string, type Infer } from 'forge-core/schema';

const verdict = object(
  {
    version: literal(1),
    label: enumOf(['review-now', 'needs-info', 'low-evidence']),
    score: number({ int: true, min: 0, max: 100 }),
    reasons: array(string({ min: 1, max: 200 }), { max: 5 }),
    closesIssue: nullable(number({ int: true, min: 1 })),
  },
  { unknownKeys: 'reject' },
);

/** A triage verdict as another process or a model writes it. */
export type Verdict = Infer<typeof verdict>;

/**
 * Validates untrusted JSON as a {@link Verdict}. Returns the parsed copy, or one line per
 * problem (at most 10) located by its path, such as `reasons[1]: expected string, received number`.
 */
export function readVerdict(json: string): Result<Verdict, string[]> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return err(['(root): not valid JSON']);
  }
  const parsed = parse(verdict, value, { maxIssues: 10 });
  return parsed.ok ? parsed : err(parsed.error.map((issue) => `${issue.path || '(root)'}: ${issue.message}`));
}
```

To read a YAML config file with a schema, use `loadConfig` from [forge-core/config](config.md). To ask a model for JSON that matches a schema, with repair turns, `forge-core/llm` has `completeJson`.
