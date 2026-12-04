import { err, ok, type ForgeError, type Result } from 'forge-core';
import { SIGNATURE_HEADER, parseWebhookEvent, verifySignature, type WebhookHeaders } from 'forge-core/github';

/** Verifies a webhook delivery, parses it and describes what happened. */
export function handleDelivery(secret: string, headers: WebhookHeaders, rawBody: string): Result<string, ForgeError> {
  const verified = verifySignature(secret, rawBody, headers[SIGNATURE_HEADER]);
  if (!verified.ok) return err(verified.error);
  const parsed = parseWebhookEvent(headers, rawBody);
  if (!parsed.ok) return err(parsed.error);
  const event = parsed.value;
  switch (event.type) {
    case 'pull_request':
      return ok(`PR #${event.payload.number} ${event.payload.action} in ${event.payload.repository.full_name}`);
    case 'unknown':
      return ok(`ignored ${event.name}`);
    default:
      return ok(`${event.type} received`);
  }
}
