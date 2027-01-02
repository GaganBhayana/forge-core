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
