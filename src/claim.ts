import { setTimeout } from 'node:timers/promises';
import { accountLabel, createSessionHandle, maskAccountId, selectAccounts } from './accounts.ts';
import type { SessionHandle } from './accounts.ts';
import { discoverFreeGames, fetchCatalogItems, fetchEntitlements, findOwned, quickPurchase, verifyOfferPrice } from './epic/api.ts';
import { ensureFresh, isAuthExpired } from './epic/auth.ts';
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from './epic/constants.ts';
import { errorMessage } from './logger.ts';
import type { Logger } from './logger.ts';
import { buildNotifications } from './notify.ts';
import type { Accounts, AccountResult, Config, Entitlement, FreeGame, QuickPurchaseResult } from './types.ts';

/**
 * Ownership, catalog, code-only, and price-guard state for one free game.
 */
interface GameCheck {
  catalogError: string;
  owned: boolean;
  codeOnly: boolean;
  priceRejection: string | null;
}

/**
 * Verify the store price passes the zero-price guard.
 *
 * @param game - Free game offer to check.
 * @param country - Store country code.
 * @returns A rejection detail when the price guard fails, otherwise `null`.
 */
const checkPrice = async (game: FreeGame, country: string): Promise<string | null> => {
  try {
    const price = await verifyOfferPrice(game.namespace, game.offerId, country);
    if (price.discountPrice !== 0 || price.offerType === 'OTHERS' || price.isCodeRedemptionOnly) {
      return `${price.discountPrice} ${price.currencyCode} (${price.offerType})`;
    }
  } catch (error) {
    return errorMessage(error) || 'price check failed';
  }

  return null;
};

/**
 * Resolve catalog items and evaluate ownership, code-only status, and price for a game.
 *
 * @param handle - Account session handle with token retry.
 * @param entitlements - Entitlements already fetched for the account.
 * @param game - Free game offer to check.
 * @param country - Store country code.
 * @param locale - Store locale.
 * @returns The combined check result.
 */
export const checkGame = async (
  handle: SessionHandle,
  entitlements: Entitlement[],
  game: FreeGame,
  country: string,
  locale: string
): Promise<GameCheck> => {
  let catalogItemIds: string[] = [];
  let catalogError = '';
  try {
    catalogItemIds = await handle.withTokenRetry((token) =>
      fetchCatalogItems(token, game.namespace, game.offerId, country, locale)
    );
  } catch (error) {
    if (isAuthExpired(error)) {
      throw error;
    }

    catalogError = errorMessage(error);
  }

  // Without catalog item ids ownership cannot be confirmed after purchase.
  game.catalogItemIds = catalogItemIds;
  if (catalogItemIds.length === 0 && !catalogError) {
    catalogError = 'no catalog items';
  }

  return {
    catalogError,
    owned: Boolean(findOwned(entitlements, game)),
    codeOnly: game.isCodeRedemptionOnly,
    priceRejection: await checkPrice(game, country)
  };
};

/**
 * Structured result of attempting to purchase and confirm one free game.
 */
interface PurchaseOutcome {
  outcome: 'claimed' | 'unconfirmed' | 'rejected' | 'error';
  orderId: string;
  detail: string;
}

/**
 * Purchase a free game and poll entitlements to confirm ownership.
 *
 * Auth-expired errors propagate for the caller to handle; other purchase errors are
 * returned as `error` outcomes. This function does not log.
 *
 * @param handle - Account session handle with token retry.
 * @param accountId - Epic account id making the purchase.
 * @param game - Free game offer to purchase.
 * @returns The purchase and confirmation outcome.
 */
const purchaseGame = async (handle: SessionHandle, accountId: string, game: FreeGame): Promise<PurchaseOutcome> => {
  let purchase: QuickPurchaseResult;
  try {
    purchase = await handle.withTokenRetry((token) => quickPurchase(token, accountId, game));
  } catch (error) {
    if (isAuthExpired(error)) {
      throw error;
    }

    return { outcome: 'error', orderId: '', detail: errorMessage(error) };
  }

  const rawStatus = purchase.quickPurchaseStatus.trim();
  const status = rawStatus.toUpperCase();
  const detail = purchase.reasonCode ? `${rawStatus} (${purchase.reasonCode})` : rawStatus;
  if (status !== 'SUCCESS' && status !== 'REACHED_PURCHASE_LIMIT') {
    return { outcome: 'rejected', orderId: purchase.orderId, detail: detail || 'purchase rejected' };
  }

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await setTimeout(POLL_INTERVAL_MS);
    }

    const entitlements = await handle.withTokenRetry((token) => fetchEntitlements(token, accountId));
    if (findOwned(entitlements, game)) {
      return { outcome: 'claimed', orderId: purchase.orderId, detail };
    }
  }

  return { outcome: 'unconfirmed', orderId: purchase.orderId, detail };
};

/**
 * Run discovery, ownership and price checks, purchase, and verification for one account.
 *
 * @param accounts - Mutable account map with stored sessions.
 * @param accountId - Epic account id to run.
 * @param config - Application configuration and fallback region.
 * @param logger - Logger for progress and failure messages.
 * @param options - Set `dryRun` to stop before purchasing.
 * @returns The account result including notifications.
 */
export const runAccount = async (
  accounts: Accounts,
  accountId: string,
  config: Config,
  logger: Logger,
  options: { dryRun?: boolean | undefined } = {}
): Promise<AccountResult> => {
  const session = accounts[accountId];
  if (!session) {
    throw new Error(`Unknown account: ${maskAccountId(accountId)}`);
  }

  const label = accountLabel(accountId, session);
  const country = session.country || config.country;
  const locale = session.locale || config.locale;
  const result: AccountResult = {
    accountId,
    label,
    claimed: [],
    alreadyOwned: [],
    failed: [],
    skipped: [],
    notifications: [],
    authExpired: false
  };
  const handle = createSessionHandle(accounts, accountId, session);

  try {
    await handle.update(await ensureFresh(handle.current()));
    const discovery = await discoverFreeGames({ country, locale });
    for (const message of discovery.errors) {
      logger.warn(message);
    }

    const games = discovery.active;
    logger.info(`Found ${games.length} unclaimed freebie(s) for ${label}`);
    if (games.length === 0) {
      if (config.notifyIfNoUnclaimedFreebies) {
        result.notifications.push(`${label} has no unclaimed freebies`);
      }

      return result;
    }

    const entitlements = await handle.withTokenRetry((token) => fetchEntitlements(token, accountId));
    for (const game of games) {
      const { title } = game;
      const fail = (reason: string, logDetail: string, level: 'warn' | 'error' = 'warn'): void => {
        result.failed.push(`${title}: ${reason}`);
        logger[level](`${label}: Failed to claim ${title} (${logDetail})`);
      };
      if (game.unresolved) {
        result.skipped.push(title);
        logger.warn(`${label}: ${title} is an unresolved placeholder; skipping`);
        continue;
      }

      const check = await checkGame(handle, entitlements, game, country, locale);
      if (check.catalogError) {
        fail('could not resolve catalog item', check.catalogError);
        continue;
      }

      if (check.owned) {
        result.alreadyOwned.push(title);
        logger.info(`${label}: ${title} was already claimed for this account`);
        continue;
      }

      if (check.codeOnly) {
        fail('code redemption only', 'code redemption only');
        continue;
      }

      if (check.priceRejection) {
        fail('price guard rejected', check.priceRejection);
        continue;
      }

      if (options.dryRun) {
        logger.info(`${label}: would claim ${title}`);
        continue;
      }

      const purchase = await purchaseGame(handle, accountId, game);
      if (purchase.outcome === 'error') {
        fail(purchase.detail, purchase.detail, 'error');
        continue;
      }

      if (purchase.outcome === 'rejected') {
        fail(purchase.detail, purchase.detail);
        continue;
      }

      if (purchase.outcome === 'claimed') {
        result.claimed.push(title);
        logger.info(`${label}: Successfully claimed ${title}${purchase.orderId ? ` (${purchase.orderId})` : ''}`);
      } else {
        fail(`not confirmed owned${purchase.detail ? ` (${purchase.detail})` : ''}`, 'not confirmed owned');
      }
    }
  } catch (error) {
    if (isAuthExpired(error)) {
      result.authExpired = true;
      result.error = errorMessage(error);
      logger.warn(`Failed to login as ${label} (login expired; run --login)`);
    } else {
      result.error = errorMessage(error);
      logger.error(`Failed to process ${label} (${result.error})`);
    }
  }

  result.notifications.push(...buildNotifications(result, config, label));
  return result;
};

/**
 * Run the claim flow sequentially for the selected or all accounts.
 *
 * @param accounts - Mutable account map with stored sessions.
 * @param config - Application configuration.
 * @param logger - Logger for progress and failure messages.
 * @param options - Optional account selector and dry-run flag.
 * @returns One result per processed account.
 */
export const runAccounts = async (
  accounts: Accounts,
  config: Config,
  logger: Logger,
  options: { selector?: string | undefined; dryRun?: boolean | undefined } = {}
): Promise<AccountResult[]> => {
  const results: AccountResult[] = [];
  for (const [accountId] of selectAccounts(accounts, options.selector)) {
    results.push(await runAccount(accounts, accountId, config, logger, { dryRun: options.dryRun }));
  }

  return results;
};
