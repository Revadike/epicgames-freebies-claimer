import { setTimeout } from 'node:timers/promises';
import type { SessionHandle } from './accounts.ts';
import { epicClient, findOwned } from './epic/api.ts';
import { isAuthExpired } from './epic/auth.ts';
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from './epic/constants.ts';
import { errorMessage, HttpError } from './errors.ts';
import { retryAfterMs } from './http.ts';
import type { Entitlement, EpicClient, FreeGame, QuickPurchaseResult } from './types.ts';

const ACCEPTED_PURCHASE_STATUSES = new Set(['SUCCESS', 'REACHED_PURCHASE_LIMIT']);
// The order processor answers CHECKOUT for store offers in general; the purchase service uses it for unknown offers.
const PURCHASE_REJECTION_DETAILS: Record<string, string> = {
  CHECKOUT: 'CHECKOUT: checkout required',
  CAPTCHA_VERIFY_FAILED: 'CAPTCHA_VERIFY_FAILED: captcha verification failed',
  REJECTED: 'REJECTED'
};

interface GameEvaluation {
  catalogError: string;
  catalogItemIds: string[];
  owned: boolean;
  codeOnly: boolean;
  priceRejection: string | null;
}

interface PurchaseOutcome {
  outcome: 'claimed' | 'unconfirmed' | 'rejected' | 'error';
  orderId: string;
  detail: string;
}

interface EntitlementPoll {
  owned: boolean;
  error: string;
}

const purchaseStatusDetail = (base: string, purchase: QuickPurchaseResult): string =>
  [base, purchase.reasonCode ? `reason: ${purchase.reasonCode}` : '', purchase.errorMessage].filter(Boolean).join('; ');

/**
 * Evaluate ownership, catalog resolution, code-only status, and the zero-price guard for a game.
 * Auth-expired errors propagate; other catalog failures become `catalogError`.
 *
 * @param handle - Account session handle with token retry.
 * @param entitlements - Entitlements already fetched for the account.
 * @param game - Free game offer to check.
 * @param country - Store country code.
 * @param locale - Store locale.
 * @param options - Optional Epic client override and shutdown signal.
 * @returns The per-game verdict, including fetched catalog item ids.
 */
export const evaluateGame = async (
  handle: SessionHandle,
  entitlements: Entitlement[],
  game: FreeGame,
  country: string,
  locale: string,
  options: { client?: EpicClient | undefined; signal?: AbortSignal | undefined } = {}
): Promise<GameEvaluation> => {
  const client = options.client ?? epicClient;
  let catalogItemIds: string[] = [];
  let catalogError = '';
  try {
    catalogItemIds = await handle.withTokenRetry((token) =>
      client.fetchCatalogItems(token, game.namespace, game.offerId, country, locale, options.signal));
  } catch (error) {
    if (isAuthExpired(error)) {
      throw error;
    }

    catalogError = errorMessage(error);
  }

  // Without catalog item ids ownership cannot be confirmed after purchase.
  if (catalogItemIds.length === 0 && !catalogError) {
    catalogError = 'no catalog items';
  }

  let priceRejection: string | null = null;
  try {
    const price = await client.verifyOfferPrice(game.namespace, game.offerId, country, options.signal);
    if (price.discountPrice !== 0 || price.offerType === 'OTHERS' || price.isCodeRedemptionOnly) {
      priceRejection = `${price.discountPrice} ${price.currencyCode} (${price.offerType})`;
    }
  } catch (error) {
    priceRejection = errorMessage(error) || 'price check failed';
  }

  return {
    catalogError,
    catalogItemIds,
    owned: Boolean(findOwned(entitlements, { ...game, catalogItemIds })),
    codeOnly: game.isCodeRedemptionOnly,
    priceRejection
  };
};

const pollOwnership = async (
  handle: SessionHandle,
  client: EpicClient,
  accountId: string,
  game: FreeGame,
  signal: AbortSignal | undefined,
  pollIntervalMs: number
): Promise<EntitlementPoll> => {
  let lastError = '';
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    if (attempt > 0 && pollIntervalMs > 0) {
      await setTimeout(pollIntervalMs, undefined, signal ? { signal } : undefined);
    }

    try {
      const entitlements = await handle.withTokenRetry((token) => client.fetchEntitlements(token, accountId, signal));
      if (findOwned(entitlements, game)) {
        return { owned: true, error: '' };
      }
    } catch (error) {
      if (isAuthExpired(error) || signal?.aborted) {
        throw error;
      }

      lastError = errorMessage(error);
    }
  }

  return { owned: false, error: lastError };
};

const purchaseErrorOutcome = (error: unknown): PurchaseOutcome => {
  if (isAuthExpired(error)) {
    throw error;
  }

  if (!(error instanceof HttpError && error.status === 429)) {
    return { outcome: 'error', orderId: '', detail: errorMessage(error) };
  }

  const retryMs = error.headers ? retryAfterMs(error.headers) : undefined;
  const retry = retryMs === undefined ? '' : `; retry in ${Math.ceil(retryMs / 1000)}s`;
  return { outcome: 'rejected', orderId: '', detail: `rate limited (HTTP 429)${retry}` };
};

/**
 * Purchase a free game and poll entitlements to confirm ownership.
 * Auth-expired errors propagate; rate limits and other purchase failures
 * return non-claimed outcomes with a detail string.
 *
 * @param handle - Account session handle with token retry.
 * @param accountId - Epic account id making the purchase.
 * @param game - Free game offer to purchase.
 * @param catalogItemIds - Catalog item ids resolved for the offer.
 * @param options - Optional Epic client override, shutdown signal, and poll interval override.
 * @returns The purchase and confirmation outcome.
 */
export const purchaseGame = async (
  handle: SessionHandle,
  accountId: string,
  game: FreeGame,
  catalogItemIds: string[],
  options: { client?: EpicClient | undefined; signal?: AbortSignal | undefined; pollIntervalMs?: number | undefined } = {}
): Promise<PurchaseOutcome> => {
  const client = options.client ?? epicClient;
  let purchase: QuickPurchaseResult;
  try {
    purchase = await handle.withTokenRetry((token) => client.quickPurchase(token, accountId, game, options.signal));
  } catch (error) {
    return purchaseErrorOutcome(error);
  }

  const rawStatus = purchase.quickPurchaseStatus.trim();
  const status = rawStatus.toUpperCase();
  const detail = purchase.reasonCode ? `${rawStatus} (${purchase.reasonCode})` : rawStatus;
  if (!ACCEPTED_PURCHASE_STATUSES.has(status)) {
    const knownDetail = PURCHASE_REJECTION_DETAILS[status];
    if (knownDetail) {
      return { outcome: 'rejected', orderId: purchase.orderId, detail: purchaseStatusDetail(knownDetail, purchase) };
    }

    const base = detail || 'purchase rejected';
    return {
      outcome: 'rejected',
      orderId: purchase.orderId,
      detail: purchase.errorMessage ? `${base}; ${purchase.errorMessage}` : base
    };
  }

  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const poll = await pollOwnership(handle, client, accountId, { ...game, catalogItemIds }, options.signal, pollIntervalMs);
  if (poll.owned) {
    return { outcome: 'claimed', orderId: purchase.orderId, detail };
  }

  return {
    outcome: 'unconfirmed',
    orderId: purchase.orderId,
    detail: poll.error ? `${detail}; entitlement poll failed (${poll.error})` : detail
  };
};
