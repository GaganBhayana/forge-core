import { parse, type ParseOptions, type Schema, type SchemaIssue } from '../schema/schema.ts';
import { err, type Result } from '../util/result.ts';
import { parseYaml, type YamlError, type YamlOptions } from './yaml.ts';

/** Why {@link loadConfig} failed: the text is not supported YAML, or the value does not match the schema. */
export type ConfigError =
  | { readonly kind: 'yaml'; readonly error: YamlError }
  | { readonly kind: 'schema'; readonly issues: readonly SchemaIssue[] };

/** Options for {@link loadConfig}: the YAML limits and the schema's issue cap. */
export interface LoadConfigOptions extends YamlOptions, ParseOptions {}

/**
 * Parses a config file with {@link parseYaml}, then validates it with `schema`.
 * An empty file parses to `null`, so give the schema a default for it if one is wanted.
 */
export function loadConfig<T>(text: string, schema: Schema<T>, options: LoadConfigOptions = {}): Result<T, ConfigError> {
  const parsed = parseYaml(text, options);
  if (!parsed.ok) return err({ kind: 'yaml', error: parsed.error });
  const validated = parse(schema, parsed.value, options);
  return validated.ok ? validated : err({ kind: 'schema', issues: validated.error });
}
