import { ForgeError, err, ok, type Result } from 'forge-core';
import { upsertStickyComment, type StickyCommentResult, type WebhookContext, type WebhookHandlers } from 'forge-core/github';

/** First line of the hello comment. `upsertStickyComment` finds the comment again by it. */
export const HELLO_MARKER = '<!-- forge-core:hello-app -->';

/** The comment the app keeps on each new pull request. It quotes nothing from the PR. */
export const HELLO_BODY = 'Hello! :wave: Thanks for opening this pull request.';

/**
 * Says hello on a pull request with one sticky comment. Only a comment by
 * `botLogin` (the App's bot user, such as `hello-app[bot]`) counts as the
 * app's own, and a rerun or redelivery leaves an existing hello alone.
 */
export async function sayHello(
  context: WebhookContext,
  botLogin: string,
): Promise<Result<StickyCommentResult | undefined, ForgeError>> {
  const { event, github, log } = context;
  if (event.type !== 'pull_request') return ok(undefined);
  if (github === undefined) {
    return err(new ForgeError('INVALID_INPUT', 'delivery has no installation, so there is no client to comment with'));
  }
  const pr = event.payload;
  const ref = { owner: pr.repository.owner.login, repo: pr.repository.name, number: pr.number };
  const posted = await upsertStickyComment(github, ref, HELLO_MARKER, HELLO_BODY, { author: botLogin });
  if (!posted.ok) return posted;
  log.info('hello comment', { action: posted.value.action, number: pr.number });
  return posted;
}

/** The app's webhook handlers: hello on every newly opened pull request. */
export function helloHandlers(botLogin: string): WebhookHandlers {
  return { 'pull_request.opened': (context) => sayHello(context, botLogin) };
}
