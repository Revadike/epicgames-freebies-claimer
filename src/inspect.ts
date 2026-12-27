import { accountLabel, createSessionHandle, selectAccounts } from './accounts.ts';
import { checkGame } from './claim.ts';
import { discoverFreeGames, fetchEntitlements } from './epic/api.ts';
import { ensureFresh, isAuthExpired } from './epic/auth.ts';
import { errorMessage } from './logger.ts';
import type { Logger } from './logger.ts';
import type { Accounts, AccountSession, Config, Discovery, InspectResult } from './types.ts';

// Accounts sharing one store country and locale.
interface RegionGroup {
  country: string;
  locale: string;
  entries: [string, AccountSession][];
}

// Group selected accounts by effective store region; config region with no entries when none are selected.
const groupRegions = (accounts: Accounts, config: Config, selector?: string): Map<string, RegionGroup> => {
  const entries = selectAccounts(accounts, selector);
  const regions = new Map<string, RegionGroup>();
  if (entries.length === 0) {
    regions.set('config', { country: config.country, locale: config.locale, entries: [] });
  } else {
    for (const [accountId, session] of entries) {
      const country = session.country || config.country;
      const locale = session.locale || config.locale;
      const key = `${country}|${locale}`;
      const region = regions.get(key) ?? { country, locale, entries: [] };
      region.entries.push([accountId, session]);
      regions.set(key, region);
    }
  }

  return regions;
};

/**
 * Read-only inspection of discovery, ownership, and prices without purchases or notifications.
 *
 * @param accounts - Stored account map; empty for unauthenticated discovery.
 * @param config - Application configuration and fallback region.
 * @param logger - Logger for discovery and per-account status lines.
 * @param selector - Optional account id, email, or display name.
 * @returns Whether any account had expired auth or failed inspection.
 */
export const inspect = async (accounts: Accounts, config: Config, logger: Logger, selector?: string): Promise<InspectResult> => {
  const regions = groupRegions(accounts, config, selector);
  const result: InspectResult = { authExpired: false, failed: false };
  for (const region of regions.values()) {
    let discovery: Discovery;
    try {
      discovery = await discoverFreeGames({ country: region.country, locale: region.locale });
    } catch (error) {
      result.failed = true;
      logger.error(`Discovery failed for ${region.country}/${region.locale}: ${errorMessage(error)}`);
      continue;
    }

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

    if (region.entries.length === 0) {
      logger.info('No accounts configured; showing unauthenticated discovery only');
      continue;
    }

    for (const [accountId, session] of region.entries) {
      const label = accountLabel(accountId, session);
      const handle = createSessionHandle(accounts, accountId, session);
      try {
        const fresh = await ensureFresh(handle.current());
        await handle.update(fresh);
        const country = fresh.country || config.country;
        const locale = fresh.locale || config.locale;
        const entitlements = await handle.withTokenRetry((token) => fetchEntitlements(token, accountId));
        for (const game of discovery.active) {
          if (game.unresolved) {
            logger.info(`${label}: ${game.title}: unresolved placeholder; skipping`);
            continue;
          }

          const check = await checkGame(handle, entitlements, game, country, locale);
          if (check.catalogError) {
            logger.warn(`${label}: Failed to resolve catalog items for ${game.title} (${check.catalogError})`);
          }

          const ownership = check.owned ? 'owned' : 'not owned';
          const priceStatus = check.priceRejection ? `price guard rejected (${check.priceRejection})` : 'free (price guard ok)';
          logger.info(`${label}: ${game.title}: ${ownership}; ${priceStatus}`);
        }
      } catch (error) {
        if (isAuthExpired(error)) {
          result.authExpired = true;
          logger.warn(`Failed to login as ${label} (login expired; run --login)`);
        } else {
          result.failed = true;
          logger.error(`Failed to inspect ${label} (${errorMessage(error)})`);
        }
      }
    }
  }

  return result;
};
