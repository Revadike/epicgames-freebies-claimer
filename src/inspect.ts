import { createSessionHandle, loginExpiredMessage, selectAccounts } from './accounts.ts';
import type { SessionHandle } from './accounts.ts';
import { evaluateGame } from './checks.ts';
import { isAuthExpired } from './epic/auth.ts';
import { epicClient } from './epic/client.ts';
import { errorMessage } from './errors.ts';
import type { Logger } from './logger.ts';
import type { Accounts, AccountSession, Config, Discovery, EpicClient, FreeGame, InspectResult } from './types.ts';

// Accounts sharing one store country and locale.
interface RegionGroup {
  country: string;
  locale: string;
  entries: [string, AccountSession][];
}

// Group selected accounts by effective store region; config region with no entries when none are selected.
const groupRegions = (accounts: Accounts, config: Config, selector?: string): Map<string, RegionGroup> => {
  const entries = selectAccounts(accounts, selector);
  if (entries.length === 0) {
    return new Map([['config', { country: config.country, locale: config.locale, entries: [] }]]);
  }

  const regions = new Map<string, RegionGroup>();
  for (const [accountId, session] of entries) {
    const country = session.country || config.country;
    const locale = session.locale || config.locale;
    const key = `${country}|${locale}`;
    const region = regions.get(key) ?? { country, locale, entries: [] };
    region.entries.push([accountId, session]);
    regions.set(key, region);
  }

  return regions;
};

const logDiscovery = (discovery: Discovery, region: RegionGroup, logger: Logger): void => {
  for (const message of discovery.errors) {
    logger.warn(message);
  }

  logger.info(`Found ${discovery.active.length} active and ${discovery.upcoming.length} upcoming freebie(s) (${region.country}/${region.locale})`);
  for (const game of discovery.active) {
    const status = game.unresolved ? 'unresolved placeholder' : `${game.offerType} ${game.namespace}/${game.offerId}`;
    logger.info(`Active: ${game.title} [${game.slug}] ${game.start} -> ${game.end} (${status})`);
  }

  for (const game of discovery.upcoming) {
    const status = game.unresolved ? 'unresolved placeholder' : game.offerType;
    logger.info(`Upcoming: ${game.title} [${game.slug}] ${game.start} -> ${game.end} (${status})`);
  }
};

const inspectAccount = async (
  handle: SessionHandle,
  accountId: string,
  client: EpicClient,
  games: FreeGame[],
  logger: Logger
): Promise<'ok' | 'expired' | 'failed'> => {
  const { label, country, locale } = handle;
  try {
    await handle.ensureFresh();
    const entitlements = await handle.withTokenRetry((token) => client.fetchEntitlements(token, accountId));
    for (const game of games) {
      if (game.unresolved) {
        logger.info(`${label}: ${game.title}: unresolved placeholder; skipping`);
        continue;
      }

      const check = await evaluateGame(handle, entitlements, game, country, locale, { client });
      if (check.catalogError) {
        logger.warn(`${label}: Failed to resolve catalog items for ${game.title} (${check.catalogError})`);
      }

      const ownership = check.owned ? 'owned' : 'not owned';
      const priceStatus = check.priceRejection ? `price guard rejected (${check.priceRejection})` : 'free (price guard ok)';
      logger.info(`${label}: ${game.title}: ${ownership}; ${priceStatus}`);
    }

    return 'ok';
  } catch (error) {
    if (isAuthExpired(error)) {
      logger.warn(loginExpiredMessage(label));
      return 'expired';
    }

    logger.error(`Failed to inspect ${label} (${errorMessage(error)})`);
    return 'failed';
  }
};

/**
 * Read-only inspection of discovery, ownership, and prices without purchases or notifications.
 *
 * @param accounts - Stored account map; empty for unauthenticated discovery.
 * @param config - Application configuration and fallback region.
 * @param logger - Logger for discovery and per-account status lines.
 * @param options - Optional account selector and Epic client override.
 * @returns Whether any account had expired auth or failed inspection.
 */
export const inspect = async (
  accounts: Accounts,
  config: Config,
  logger: Logger,
  options: { selector?: string | undefined; client?: EpicClient | undefined } = {}
): Promise<InspectResult> => {
  const client = options.client ?? epicClient;
  const regions = groupRegions(accounts, config, options.selector);
  const result: InspectResult = { authExpired: false, failed: false };
  for (const region of regions.values()) {
    let discovery: Discovery;
    try {
      discovery = await client.discoverFreeGames({ country: region.country, locale: region.locale });
    } catch (error) {
      result.failed = true;
      logger.error(`Discovery failed for ${region.country}/${region.locale}: ${errorMessage(error)}`);
      continue;
    }

    logDiscovery(discovery, region, logger);
    if (region.entries.length === 0) {
      logger.info('No accounts configured; showing unauthenticated discovery only');
      continue;
    }

    for (const [accountId, session] of region.entries) {
      const handle = createSessionHandle(accounts, accountId, session, config);
      const outcome = await inspectAccount(handle, accountId, client, discovery.active, logger);
      if (outcome === 'expired') {
        result.authExpired = true;
      } else if (outcome === 'failed') {
        result.failed = true;
      }
    }
  }

  return result;
};
