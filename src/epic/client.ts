import type { EpicClient } from '../types.ts';
import { discoverFreeGames, fetchCatalogItems, fetchEntitlements, quickPurchase, verifyOfferPrice } from './api.ts';

// Default Epic HTTP client; tests inject a fake through the same interface.
export const epicClient: EpicClient = {
  discoverFreeGames,
  fetchCatalogItems,
  verifyOfferPrice,
  fetchEntitlements,
  quickPurchase
};
