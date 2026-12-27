import { setTimeout } from 'node:timers/promises';
import type { SessionHandle } from './accounts.ts';
import { epicClient, findOwned } from './epic/api.ts';
import { isAuthExpired } from './epic/auth.ts';
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from './epic/constants.ts';
import { errorMessage } from './errors.ts';
import type { Entitlement, EpicClient, FreeGame, QuickPurchaseResult } from './types.ts';

const ACCEPTED_PURCHASE_STATUSES = new Set(['SUCCESS', 'REACHED_PURCHASE_LIMIT']);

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

/**
 * Purchase a free game and poll entitlements to confirm ownership.
 * Auth-expired errors propagate; other purchase errors return an `error` outcome.
 *
 * @param handle - Account session handle with token retry.
 * @param accountId - Epic account id making the purchase.
 * @param game - Free game offer to purchase.
 * @param catalogItemIds - Catalog item ids resolved for the offer.
 * @param options - Optional Epic client override and shutdown signal.
 * @returns The purchase and confirmation outcome.
 */
export const purchaseGame = async (
  handle: SessionHandle,
  accountId: string,
  game: FreeGame,
  catalogItemIds: string[],
  options: { client?: EpicClient | undefined; signal?: AbortSignal | undefined } = {}
): Promise<PurchaseOutcome> => {
  const client = options.client ?? epicClient;
  let purchase: QuickPurchaseResult;
  try {
    purchase = await handle.withTokenRetry((token) => client.quickPurchase(token, accountId, game, options.signal));
  } catch (error) {
    if (isAuthExpired(error)) {
      throw error;
    }

    return { outcome: 'error', orderId: '', detail: errorMessage(error) };
  }

  const rawStatus = purchase.quickPurchaseStatus.trim();
  const status = rawStatus.toUpperCase();
  const detail = purchase.reasonCode ? `${rawStatus} (${purchase.reasonCode})` : rawStatus;
  if (!ACCEPTED_PURCHASE_STATUSES.has(status)) {
    return { outcome: 'rejected', orderId: purchase.orderId, detail: detail || 'purchase rejected' };
  }

  const ownedGame = { ...game, catalogItemIds };
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await setTimeout(POLL_INTERVAL_MS, undefined, options.signal ? { signal: options.signal } : undefined);
    }

    const entitlements = await handle.withTokenRetry((token) => client.fetchEntitlements(token, accountId, options.signal));
    if (findOwned(entitlements, ownedGame)) {
      return { outcome: 'claimed', orderId: purchase.orderId, detail };
    }
  }

  return { outcome: 'unconfirmed', orderId: purchase.orderId, detail };
};
