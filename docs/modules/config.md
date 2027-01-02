# forge-core/config

Reads repository config files such as `.proof.yml`: `parseYaml` parses the subset of YAML that config files use, safely enough for files from untrusted repositories, and `loadConfig` parses and then validates the value with a [schema](schema.md).

```ts
import { formatYamlError, loadConfig, parseYaml } from 'forge-core/config';
```

## Main calls

| Call | What it does |
| --- | --- |
| `parseYaml(text, { maxBytes?, maxDepth?, maxLineLength? })` | Parses a document into a JSON value: `Result<YamlValue, YamlError>` |
| `loadConfig(text, schema, options?)` | `parseYaml`, then `parse(schema, value)`: `Result<T, ConfigError>` |
| `formatYamlError(error, file?)` | `file:line:column: message`, ready to show in a check run or comment |
| `YAML_LIMITS` | The default limits: 1 MiB (`maxBytes`), nesting depth 32 (`maxDepth`) and 16,384 characters a line (`maxLineLength`) |

`loadConfig` takes the YAML limits and the schema's `maxIssues` in one options object. An empty file parses to `null`, so a schema that should accept an empty file needs to allow that.

## The YAML subset

Supported: block mappings and lists, single-line flow collections (`[a, b]`, `{ k: v }`), plain, single-quoted and double-quoted scalars, `|` and `>` block scalars (with `-` and `+` chomping), comments, and one optional `---` document marker. Plain scalars resolve with the YAML 1.2 core schema, so `true`, `false`, `null`, `~` and numbers are typed while `yes`, `no` and `on` stay strings. Keys are always strings.

Refused, each with its own error code: anchors (`anchor`), aliases (`alias`), tags (`tag`), directives (`directive`), more than one document (`multiple_documents`), complex keys (`complex_key`), merge keys (`merge_key`), duplicate keys (`duplicate_key`), a bad `\` escape in a double-quoted string (`invalid_escape`), tab indentation (`tab_indent`), inconsistent indentation (`bad_indentation`), control characters (`invalid_character`), numbers a JSON value cannot hold (`number_out_of_range`) and features such as multi-line plain, quoted or flow values (`syntax`, `unterminated_string`, `unterminated_flow` or `unsupported`). Use a `|` or `>` block scalar for long text. The limits give `too_large`, `line_too_long` and `too_deep`.

## Errors

A `YamlError` is `{ code, message, line, column }`, with `line` and `column` starting at 1 (columns count UTF-16 code units). A `ConfigError` says which step failed:

- `{ kind: 'yaml', error }` — the text is not supported YAML;
- `{ kind: 'schema', issues }` — the value does not match the schema (see [schema errors](schema.md#errors)).

Limits that are not positive integers throw a `RangeError`; nothing else throws.

## Security notes

- **YAML messages never quote the input**, only its position, so they are safe to show or log for files from untrusted repositories.
- **Schema issue paths can**: a `{ kind: 'schema' }` error's `path` is built from the file's keys, so with `unknownKeys: 'reject'` a misspelt or hostile key appears in it (see [schema security notes](schema.md#security-notes)). Escape paths before putting them in Markdown.
- **Time is linear in the input**, and the size, line length and depth limits bound the work, so a hostile file cannot make the parser hang or run out of stack. A fuzz test (`src/config/yaml.fuzz.test.ts`) runs mutated documents on every check.
- **No aliases**, so there is no "billion laughs" expansion, and no tags, so a file cannot ask for a type.
- A `__proto__` key is stored as an ordinary own property; it never changes an object's prototype.

## Example

This example reads `.example.yml` and turns every YAML or schema problem into one readable line:

```ts
// examples/config.ts
import { err, ok, type Result } from 'forge-core';
import { formatYamlError, loadConfig } from 'forge-core/config';
import { array, boolean, number, object, optional, string, type Infer } from 'forge-core/schema';

const settings = object(
  {
    enabled: boolean(),
    threshold: number({ min: 0, max: 100 }),
    labels: optional(array(string({ min: 1, max: 50 }), { max: 20 })),
  },
  { unknownKeys: 'reject' },
);

/** The settings a repository can put in `.example.yml`. */
export type Settings = Infer<typeof settings>;

/** Reads `.example.yml` and returns its settings, or one readable line per problem. */
export function readSettings(text: string): Result<Settings, string[]> {
  const loaded = loadConfig(text, settings);
  if (loaded.ok) return ok(loaded.value);
  if (loaded.error.kind === 'yaml') return err([formatYamlError(loaded.error.error, '.example.yml')]);
  return err(loaded.error.issues.map((issue) => `.example.yml: ${issue.path || '(root)'}: ${issue.message}`));
}
```

Its test checks that `threshold: *limit` gives `.example.yml:2:12: aliases (*name) are not supported` and that `enabled: yes` gives `.example.yml: enabled: expected boolean, received string`.
