import { createSessionHandle, loginExpiredMessage, maskAccountId, selectAccounts } from './accounts.ts';
import type { SessionHandle } from './accounts.ts';
import { evaluateGame, purchaseGame } from './checks.ts';
import { isAuthExpired } from './epic/auth.ts';
import { epicClient } from './epic/client.ts';
import { errorMessage } from './errors.ts';
import type { Logger } from './logger.ts';
import { buildNotifications } from './notify.ts';
import type { Accounts, AccountResult, Config, Entitlement, EpicClient, FreeGame } from './types.ts';

interface ClaimContext {
  handle: SessionHandle;
  accountId: string;
  client: EpicClient;
  signal?: AbortSignal | undefined;
  logger: Logger;
  label: string;
  country: string;
  locale: string;
  result: AccountResult;
}

// Claim one free game: skip placeholders, evaluate the guard, then purchase and confirm.
const claimGame = async (context: ClaimContext, entitlements: Entitlement[], game: FreeGame): Promise<void> => {
  const { handle, accountId, client, signal, logger, label, country, locale, result } = context;
  const { title } = game;
  const fail = (reason: string, logDetail: string, level: 'warn' | 'error' = 'warn'): void => {
    result.failed.push(`${title}: ${reason}`);
    logger[level](`${label}: Failed to claim ${title} (${logDetail})`);
  };
  if (game.unresolved) {
    result.skipped.push(title);
    logger.warn(`${label}: ${title} is an unresolved placeholder; skipping`);
    return;
  }

  const check = await evaluateGame(handle, entitlements, game, country, locale, { client, signal });
  if (check.catalogError) {
    fail('could not resolve catalog item', check.catalogError);
    return;
  }

  if (check.owned) {
    result.alreadyOwned.push(title);
    logger.info(`${label}: ${title} was already claimed for this account`);
    return;
  }

  if (check.codeOnly) {
    fail('code redemption only', 'code redemption only');
    return;
  }

  if (check.priceRejection) {
    fail('price guard rejected', check.priceRejection);
    return;
  }

  const purchase = await purchaseGame(handle, accountId, game, check.catalogItemIds, { client, signal });
  if (purchase.outcome === 'error') {
    fail(purchase.detail, purchase.detail, 'error');
    return;
  }

  if (purchase.outcome === 'rejected') {
    fail(purchase.detail, purchase.detail);
    return;
  }

  if (purchase.outcome === 'claimed') {
    result.claimed.push(title);
    logger.info(`${label}: Successfully claimed ${title}${purchase.orderId ? ` (${purchase.orderId})` : ''}`);
    return;
  }

  fail(`not confirmed owned${purchase.detail ? ` (${purchase.detail})` : ''}`, 'not confirmed owned');
};

/**
 * Run discovery, ownership and price checks, purchase, and verification for one account.
 *
 * @param accounts - Mutable account map with stored sessions.
 * @param accountId - Epic account id to run.
 * @param config - Application configuration and fallback region.
 * @param logger - Logger for progress and failure messages.
 * @param options - Optional shutdown signal and Epic client override.
 * @returns The account result including notifications.
 */
export const runAccount = async (
  accounts: Accounts,
  accountId: string,
  config: Config,
  logger: Logger,
  options: { signal?: AbortSignal | undefined; client?: EpicClient | undefined } = {}
): Promise<AccountResult> => {
  const session = accounts[accountId];
  if (!session) {
    throw new Error(`Unknown account: ${maskAccountId(accountId)}`);
  }

  const handle = createSessionHandle(accounts, accountId, session, config);
  const { label, country, locale } = handle;
  const client = options.client ?? epicClient;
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
  const context: ClaimContext = { handle, accountId, client, signal: options.signal, logger, label, country, locale, result };

  try {
    await handle.ensureFresh();
    const discovery = await client.discoverFreeGames({ country, locale, signal: options.signal });
    for (const message of discovery.errors) {
      logger.warn(message);
    }

    const games = discovery.active;
    logger.info(`Found ${games.length} unclaimed freebie(s) for ${label}`);
    if (games.length > 0) {
      const entitlements = await handle.withTokenRetry((token) => client.fetchEntitlements(token, accountId, options.signal));
      for (const game of games) {
        await claimGame(context, entitlements, game);
      }
    }
  } catch (error) {
    if (!options.signal?.aborted) {
      if (isAuthExpired(error)) {
        result.authExpired = true;
        result.error = errorMessage(error);
        logger.warn(loginExpiredMessage(label));
      } else {
        result.error = errorMessage(error);
        logger.error(`Failed to process ${label} (${result.error})`);
      }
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
 * @param options - Optional account selector, shutdown signal, and Epic client override.
 * @returns One result per processed account.
 */
export const runAccounts = async (
  accounts: Accounts,
  config: Config,
  logger: Logger,
  options: { selector?: string | undefined; signal?: AbortSignal | undefined; client?: EpicClient | undefined } = {}
): Promise<AccountResult[]> => {
  const results: AccountResult[] = [];
  for (const [accountId] of selectAccounts(accounts, options.selector)) {
    results.push(await runAccount(accounts, accountId, config, logger, { signal: options.signal, client: options.client }));
  }

  return results;
};
