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
