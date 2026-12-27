import { errorMessage } from './errors.ts';
import { request } from './http.ts';
import type { Logger } from './logger.ts';
import type { AccountResult, Config } from './types.ts';

const NOTIFY_TIMEOUT_MS = 10_000;

/**
 * Build webhook notification lines for a completed account run.
 *
 * @param result - Account result with claimed, failed, and error fields.
 * @param config - Application configuration controlling no-freebie notifications.
 * @param label - Masked account label.
 * @returns Notification messages in the established summary order.
 */
export const buildNotifications = (result: AccountResult, config: Config, label: string): string[] => {
  const notifications: string[] = [];
  if (result.claimed.length > 0) {
    notifications.push(`${label} claimed ${result.claimed.length} freebies: ${result.claimed.join(', ')}`);
  } else if (result.failed.length === 0 && !result.authExpired && config.notifyIfNoUnclaimedFreebies) {
    notifications.push(`${label} has no unclaimed freebies`);
  }

  if (result.failed.length > 0) {
    notifications.push(`${label} failed to claim ${result.failed.length}: ${result.failed.join('; ')}`);
  }

  if (result.authExpired) {
    notifications.push(`${label} login expired; run --login`);
  } else if (result.error) {
    notifications.push(`${label} error: ${result.error}`);
  }

  return notifications;
};

/**
 * Send claim summary messages to the configured webhook.
 *
 * Delivery is best-effort and never throws. It posts once with a 10 second
 * timeout and no retries, and never logs the webhook URL because it can contain
 * secrets. `json` posts `{"text": "Title\nBody"}`; `text` posts the joined body
 * with the title in a `Title` header.
 *
 * @param config - Notification settings with `webhookUrl` and `webhookFormat`.
 * @param messages - Summary lines to deliver; an empty list skips the request.
 * @param version - Package version used in the title and User-Agent.
 * @param logger - Logger for delivery success and failure messages.
 * @param signal - Optional shutdown signal forwarded to the request.
 * @returns A promise that resolves once delivery has been attempted.
 */
export const sendNotifications = async (
  config: Pick<Config, 'webhookUrl' | 'webhookFormat'>,
  messages: string[],
  version: string,
  logger: Logger,
  signal?: AbortSignal
): Promise<void> => {
  if (!config.webhookUrl || messages.length === 0) {
    return;
  }

  const title = `Epicgames Freebies Claimer ${version}`;
  const body = messages.join('\n');
  const headers: Record<string, string> = {
    'User-Agent': `epicgames-freebies-claimer/${version}`
  };
  let payload: string;
  if (config.webhookFormat === 'json') {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify({ text: `${title}\n${body}` });
  } else {
    headers['Content-Type'] = 'text/plain';
    headers.Title = title;
    payload = body;
  }

  try {
    const response = await request(config.webhookUrl, {
      method: 'POST',
      headers,
      body: payload,
      timeoutMs: NOTIFY_TIMEOUT_MS,
      retryDelays: [],
      signal
    });
    if (response.status >= 200 && response.status < 300) {
      logger.info('Push notification sent');
    } else {
      logger.warn(`Failed to send push notification (HTTP ${response.status})`);
    }
  } catch (error) {
    if (!signal?.aborted) {
      logger.warn(`Failed to send push notification (${errorMessage(error)})`);
    }
  }
};
