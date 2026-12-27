import { errorMessage, httpError } from '../errors.ts';
import { DEFAULT_RETRY_DELAYS, request, requestJson } from '../http.ts';
import type { CatalogOffersResponse, DiscoverOptions, Discovery, Entitlement, EpicClient, FreeGame, GraphQlResponse, OfferPrice, OfferPriceData, QuickPurchaseResponse, QuickPurchaseResult, SalesData, StoreOffer, StoreResponse } from '../types.ts';
import { API_UA, CATALOG_BASE, ENTITLEMENT_BASE, ENTITLEMENT_PAGE_SIZE, FREE_GAMES_URL, MAX_SALES_PAGES, PURCHASE_BASE, PURCHASE_TIMEOUT_MS, SALES_PAGE_SIZE, STORE_GRAPHQL_URL, STORE_UA } from './constants.ts';
import { mergeGames, parseFeed, parseSales } from './promotions.ts';
import { CATALOG_OFFER_QUERY, SEARCH_STORE_QUERY } from './queries.ts';

const graphql = async <T>(operationName: string, query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
  const response = await requestJson<GraphQlResponse<T>>(STORE_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'User-Agent': STORE_UA
    },
    body: JSON.stringify({ operationName, query, variables }),
    retryDelays: DEFAULT_RETRY_DELAYS,
    signal
  });
  if (Array.isArray(response.errors) && response.errors.length > 0) {
    const detail =
      response.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join('; ') || 'unknown GraphQL error';
    throw new Error(`Store GraphQL error: ${detail}`);
  }

  if (!response.data) {
    throw new Error(`Store GraphQL response missing data (${operationName})`);
  }

  return response.data;
};

const fetchFeed = async (country: string, locale: string, now: Date, signal?: AbortSignal): Promise<{ active: FreeGame[]; upcoming: FreeGame[] }> => {
  const url = new URL(FREE_GAMES_URL);
  url.searchParams.set('locale', locale);
  url.searchParams.set('country', country);
  url.searchParams.set('allowCountries', country);
  const payload = await requestJson<StoreResponse>(url.toString(), {
    headers: { 'Accept': 'application/json', 'User-Agent': STORE_UA },
    timeoutMs: 15_000,
    signal
  });
  return parseFeed(payload, now);
};

const fetchSales = async (country: string, locale: string, now: Date, signal?: AbortSignal): Promise<FreeGame[]> => {
  const elements: StoreOffer[] = [];
  for (let page = 0; page < MAX_SALES_PAGES; page += 1) {
    const data = await graphql<SalesData>('searchStoreQuery', SEARCH_STORE_QUERY, { start: page * SALES_PAGE_SIZE, country, locale, allowCountries: country }, signal);
    const searchStore = data.Catalog?.searchStore;
    const pageElements = searchStore?.elements;
    if (!Array.isArray(pageElements)) {
      throw new Error('Unexpected store response: missing Catalog.searchStore.elements array');
    }

    elements.push(...pageElements);
    const total = searchStore?.paging?.total ?? 0;
    if (pageElements.length < SALES_PAGE_SIZE || (total > 0 && elements.length >= total)) {
      break;
    }
  }

  return parseSales(elements, now);
};

/**
 * Fetch the static free games feed and GraphQL store sales list, then merge the results.
 * Fails only when both sources fail; partial failures are reported in {@link Discovery.errors}.
 *
 * @param options Store country, locale, and shutdown signal.
 * @returns Active and upcoming free games plus any source errors.
 */
const discoverFreeGames = async (options: DiscoverOptions): Promise<Discovery> => {
  const { country, locale, signal } = options;
  const now = new Date();
  const [feedResult, salesResult] = await Promise.allSettled([
    fetchFeed(country, locale, now, signal),
    fetchSales(country, locale, now, signal)
  ]);
  const errors: string[] = [];
  const feed = feedResult.status === 'fulfilled' ? feedResult.value : { active: [], upcoming: [] };
  if (feedResult.status === 'rejected') {
    errors.push(`Free games feed failed: ${errorMessage(feedResult.reason)}`);
  }

  const sales = salesResult.status === 'fulfilled' ? salesResult.value : [];
  if (salesResult.status === 'rejected') {
    errors.push(`Store sales query failed: ${errorMessage(salesResult.reason)}`);
  }

  if (feedResult.status === 'rejected' && salesResult.status === 'rejected') {
    throw new Error(`Free games discovery failed: ${errors.join('; ')}`);
  }

  return { ...mergeGames(feed.active, feed.upcoming, sales), errors };
};

/**
 * Look up catalog item ids for an offer through the catalog bulk offers endpoint.
 *
 * @param accessToken Bearer access token.
 * @param namespace Offer namespace.
 * @param offerId Offer id.
 * @param country Store country code.
 * @param locale Store locale.
 * @param signal Optional shutdown signal.
 * @returns Unique catalog item ids in the offer namespace.
 */
const fetchCatalogItems = async (
  accessToken: string,
  namespace: string,
  offerId: string,
  country: string,
  locale: string,
  signal?: AbortSignal
): Promise<string[]> => {
  const url = `${CATALOG_BASE}/catalog/api/shared/namespace/${encodeURIComponent(namespace)}/bulk/offers?id=${encodeURIComponent(offerId)}&country=${encodeURIComponent(country)}&locale=${encodeURIComponent(locale)}`;
  const offers = await requestJson<CatalogOffersResponse>(url, {
    headers: { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json', 'User-Agent': API_UA },
    signal
  });
  const wantedId = offerId.toLowerCase();
  const offer = Object.entries(offers).find(([key, value]) => key.toLowerCase() === wantedId || value.id?.toLowerCase() === wantedId)?.[1];
  if (!offer) {
    throw new Error(`Catalog lookup returned no offer ${offerId}`);
  }

  const namespaceKey = namespace.toLowerCase();
  const unique = new Set<string>();
  for (const item of offer.items ?? []) {
    if (item?.id && (!item.namespace || item.namespace.toLowerCase() === namespaceKey)) {
      unique.add(item.id);
    }
  }

  if (unique.size === 0) {
    throw new Error(`Catalog offer ${offerId} has no catalog items`);
  }

  return [...unique];
};

/**
 * Verify the current store price for an offer with the GraphQL zero-price guard query.
 *
 * @param namespace Offer namespace.
 * @param offerId Offer id.
 * @param country Store country code.
 * @param signal Optional shutdown signal.
 * @returns Store price details for the offer.
 */
const verifyOfferPrice = async (namespace: string, offerId: string, country: string, signal?: AbortSignal): Promise<OfferPrice> => {
  const data = await graphql<OfferPriceData>('catalogOfferQuery', CATALOG_OFFER_QUERY, { namespace, id: offerId, country }, signal);
  const offer = data.Catalog?.catalogOffer;
  const totalPrice = offer?.price?.totalPrice;
  if (!offer || !totalPrice) {
    throw new Error(`Offer price query returned no price for ${namespace}/${offerId}`);
  }

  const { id = '', title = '', offerType = '', isCodeRedemptionOnly = false } = offer;
  const { originalPrice = 0, discountPrice = 0, currencyCode = '' } = totalPrice;
  return {
    id,
    title,
    offerType,
    isCodeRedemptionOnly,
    originalPrice,
    discountPrice,
    currencyCode
  };
};

/**
 * Fetch all entitlements for an account using start/count pagination.
 *
 * @param accessToken Bearer access token.
 * @param accountId Epic account id.
 * @param signal Optional shutdown signal.
 * @returns Every entitlement returned by the entitlement service.
 */
const fetchEntitlements = async (accessToken: string, accountId: string, signal?: AbortSignal): Promise<Entitlement[]> => {
  const entitlements: Entitlement[] = [];
  for (let start = 0; ; start += ENTITLEMENT_PAGE_SIZE) {
    const url = `${ENTITLEMENT_BASE}/entitlement/api/account/${encodeURIComponent(accountId)}/entitlements?start=${start}&count=${ENTITLEMENT_PAGE_SIZE}`;
    const page = await requestJson<Entitlement[]>(url, {
      headers: { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json', 'User-Agent': API_UA },
      signal
    });
    if (!Array.isArray(page)) {
      throw new Error('Unexpected entitlements response: expected an array');
    }

    entitlements.push(...page);
    if (page.length < ENTITLEMENT_PAGE_SIZE) {
      return entitlements;
    }
  }
};

/**
 * Find an active entitlement matching a game's namespace and offer or catalog item ids.
 *
 * @param entitlements Entitlements owned by the account.
 * @param game Free game offer to match.
 * @returns The matching active entitlement, or `undefined` when the game is not owned.
 */
export const findOwned = (entitlements: Entitlement[], game: FreeGame): Entitlement | undefined => {
  const ids = new Set([game.offerId, ...game.catalogItemIds].filter(Boolean).map((id) => id.toLowerCase()));
  return entitlements.find(
    (entitlement) =>
      entitlement.namespace.toLowerCase() === game.namespace.toLowerCase() &&
      entitlement.status.toUpperCase() === 'ACTIVE' &&
      ids.has(entitlement.catalogItemId.toLowerCase())
  );
};

const parseBody = (text: string): QuickPurchaseResponse => {
  try {
    return text.trim() ? JSON.parse(text) as QuickPurchaseResponse : {};
  } catch {
    return {};
  }
};

/**
 * Claim a free offer through the launcher purchase service `quickPurchase` endpoint.
 * The request is not retried and non-2xx responses throw via `httpError`.
 *
 * @param accessToken Bearer access token.
 * @param accountId Epic account id.
 * @param game Free game offer to purchase.
 * @param signal Optional shutdown signal.
 * @returns Purchase status and any order details returned by the service.
 */
const quickPurchase = async (accessToken: string, accountId: string, game: FreeGame, signal?: AbortSignal): Promise<QuickPurchaseResult> => {
  const url = `${PURCHASE_BASE}/api/identities/${encodeURIComponent(accountId)}/quickPurchase`;
  const response = await request(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'User-Agent': API_UA
    },
    body: JSON.stringify({
      salesChannel: process.platform === 'linux' ? 'Linux-Store-EGSLauncherV2' : 'Windows-Store-EGSLauncherV2',
      lineOffers: [{ offerId: game.offerId, quantity: 1, namespace: game.namespace }]
    }),
    timeoutMs: PURCHASE_TIMEOUT_MS,
    retryDelays: [],
    signal
  });
  if (response.status < 200 || response.status >= 300) {
    throw httpError(response, 'quickPurchase');
  }

  const data = parseBody(response.text);
  return {
    quickPurchaseStatus: data.quickPurchaseStatus ?? '',
    reasonCode: data.reasonCode ?? '',
    orderId: data.purchaseResponse?.orderId || data.orderId || ''
  };
};

// Default Epic HTTP client; tests inject a fake through the same interface.
export const epicClient: EpicClient = {
  discoverFreeGames,
  fetchCatalogItems,
  verifyOfferPrice,
  fetchEntitlements,
  quickPurchase
};