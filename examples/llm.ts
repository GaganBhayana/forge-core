import { err, ok, type ForgeError, type Result } from 'forge-core';
import { BudgetLedger, UNTRUSTED_DATA_SYSTEM_NOTE, asUntrustedData, withBudget, type LlmProvider } from 'forge-core/llm';

/** Asks a model to summarise an untrusted PR body, within a hard budget for the run. */
export async function summarise(provider: LlmProvider, prBody: string): Promise<Result<string, ForgeError>> {
  const ledger = new BudgetLedger({ maxUsd: 0.25, maxTokens: 20_000 });
  const model = withBudget(provider, ledger);
  const reply = await model.complete({
    system: `Summarise pull requests in one sentence. ${UNTRUSTED_DATA_SYSTEM_NOTE}`,
    messages: [{ role: 'user', content: asUntrustedData('pull request body', prBody) }],
    maxTokens: 200,
  });
  return reply.ok ? ok(reply.value.text) : err(reply.error);
}
