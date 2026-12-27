import { errorMessage, httpError } from '../errors.ts';
import { DEFAULT_RETRY_DELAYS, request, requestJson } from '../http.ts';
import type { CatalogOffersResponse, DiscoverOptions, Discovery, Entitlement, EpicClient, FreeGame, GraphQlResponse, OfferPrice, OfferPriceData, QuickPurchaseResponse, QuickPurchaseResult, SalesData, StoreOffer, StoreResponse } from '../types.ts';
import { API_UA, CATALOG_BASE, ENTITLEMENT_BASE, ENTITLEMENT_PAGE_SIZE, EULA_BASE, FREE_GAMES_URL, MAX_SALES_PAGES, PURCHASE_BASE, PURCHASE_TIMEOUT_MS, SALES_PAGE_SIZE, STORE_EULA_KEY, STORE_GRAPHQL_URL, STORE_UA } from './constants.ts';
import { mergeGames, parseFeed, parseSales } from './promotions.ts';
import { CATALOG_OFFER_QUERY, SEARCH_STORE_QUERY } from './queries.ts';

/**
 * Endpoints, user agents, and limits used by the Epic HTTP client; tests override them with a local server.
 */
interface EpicEndpoints {
  freeGamesUrl: string;
  storeGraphqlUrl: string;
  catalogBase: string;
  entitlementBase: string;
  purchaseBase: string;
  eulaBase: string;
  apiUserAgent: string;
  storeUserAgent: string;
  entitlementPageSize: number;
  retryDelays: number[];
}

const DEFAULT_ENDPOINTS: EpicEndpoints = {
  freeGamesUrl: FREE_GAMES_URL,
  storeGraphqlUrl: STORE_GRAPHQL_URL,
  catalogBase: CATALOG_BASE,
  entitlementBase: ENTITLEMENT_BASE,
  purchaseBase: PURCHASE_BASE,
  eulaBase: EULA_BASE,
  apiUserAgent: API_UA,
  storeUserAgent: STORE_UA,
  entitlementPageSize: ENTITLEMENT_PAGE_SIZE,
  retryDelays: DEFAULT_RETRY_DELAYS
};

// Store GraphQL returns a Cloudflare 403 to a browser UA/Origin/Referer; the launcher STORE_UA returns 200.
const graphql = async <T>(endpoints: EpicEndpoints, operationName: string, query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
  const response = await requestJson<GraphQlResponse<T>>(endpoints.storeGraphqlUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'User-Agent': endpoints.storeUserAgent
    },
    body: JSON.stringify({ operationName, query, variables }),
    retryDelays: endpoints.retryDelays,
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

// Launcher STORE_UA works for both the free games feed and store GraphQL.
const fetchFeed = async (endpoints: EpicEndpoints, country: string, locale: string, now: Date, signal?: AbortSignal): Promise<{ active: FreeGame[]; upcoming: FreeGame[] }> => {
  const url = new URL(endpoints.freeGamesUrl);
  url.searchParams.set('locale', locale);
  url.searchParams.set('country', country);
  url.searchParams.set('allowCountries', country);
  const payload = await requestJson<StoreResponse>(url.toString(), {
    headers: { 'Accept': 'application/json', 'User-Agent': endpoints.storeUserAgent },
    timeoutMs: 15_000,
    retryDelays: endpoints.retryDelays,
    signal
  });
  return parseFeed(payload, now);
};

// Alternative sources: store-content product pages and keyword searchStore resolution.
const fetchSales = async (endpoints: EpicEndpoints, country: string, locale: string, now: Date, signal?: AbortSignal): Promise<FreeGame[]> => {
  const elements: StoreOffer[] = [];
  for (let page = 0; page < MAX_SALES_PAGES; page += 1) {
    const data = await graphql<SalesData>(endpoints, 'searchStoreQuery', SEARCH_STORE_QUERY, { start: page * SALES_PAGE_SIZE, country, locale, allowCountries: country }, signal);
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
 * @param endpoints Endpoint overrides.
 * @param options Store country, locale, and shutdown signal.
 * @returns Active and upcoming free games plus any source errors.
 */
const discoverFreeGames = async (endpoints: EpicEndpoints, options: DiscoverOptions): Promise<Discovery> => {
  const { country, locale, signal } = options;
  const now = new Date();
  const [feedResult, salesResult] = await Promise.allSettled([
    fetchFeed(endpoints, country, locale, now, signal),
    fetchSales(endpoints, country, locale, now, signal)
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

// Alternative listing: GET {catalogBase}/catalog/api/shared/namespace/<ns>/offers?country&locale&returnItemDetails=false&count=999
/**
 * Look up catalog item ids for an offer through the catalog bulk offers endpoint.
 *
 * @param endpoints Endpoint overrides.
 * @param accessToken Bearer access token.
 * @param namespace Offer namespace.
 * @param offerId Offer id.
 * @param country Store country code.
 * @param locale Store locale.
 * @param signal Optional shutdown signal.
 * @returns Unique catalog item ids in the offer namespace.
 */
const fetchCatalogItems = async (
  endpoints: EpicEndpoints,
  accessToken: string,
  namespace: string,
  offerId: string,
  country: string,
  locale: string,
  signal?: AbortSignal
): Promise<string[]> => {
  const url = `${endpoints.catalogBase}/catalog/api/shared/namespace/${encodeURIComponent(namespace)}/bulk/offers?id=${encodeURIComponent(offerId)}&country=${encodeURIComponent(country)}&locale=${encodeURIComponent(locale)}`;
  const offers = await requestJson<CatalogOffersResponse>(url, {
    headers: { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json', 'User-Agent': endpoints.apiUserAgent },
    retryDelays: endpoints.retryDelays,
    signal
  });
  const wantedId = offerId.toLowerCase();
  const offer = Object.entries(offers).find(([key, value]) => key.toLowerCase() === wantedId || value.id?.toLowerCase() === wantedId)?.[1];
  if (!offer) {
    throw new Error(`Catalog lookup returned no offer ${offerId}`);
  }

  const unique = new Set<string>();
  for (const item of offer.items ?? []) {
    if (item?.id && (!item.namespace || item.namespace.toLowerCase() === namespace.toLowerCase())) {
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
 * @param endpoints Endpoint overrides.
 * @param namespace Offer namespace.
 * @param offerId Offer id.
 * @param country Store country code.
 * @param signal Optional shutdown signal.
 * @returns Store price details for the offer.
 */
const verifyOfferPrice = async (endpoints: EpicEndpoints, namespace: string, offerId: string, country: string, signal?: AbortSignal): Promise<OfferPrice> => {
  const data = await graphql<OfferPriceData>(endpoints, 'catalogOfferQuery', CATALOG_OFFER_QUERY, { namespace, id: offerId, country }, signal);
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
 * The launcher confirms ownership through the library service, but entitlements stay authoritative here.
 *
 * @param endpoints Endpoint overrides.
 * @param accessToken Bearer access token.
 * @param accountId Epic account id.
 * @param signal Optional shutdown signal.
 * @returns Every entitlement returned by the entitlement service.
 */
const fetchEntitlements = async (endpoints: EpicEndpoints, accessToken: string, accountId: string, signal?: AbortSignal): Promise<Entitlement[]> => {
  const entitlements: Entitlement[] = [];
  for (let start = 0; ; start += endpoints.entitlementPageSize) {
    const url = `${endpoints.entitlementBase}/entitlement/api/account/${encodeURIComponent(accountId)}/entitlements?start=${start}&count=${endpoints.entitlementPageSize}`;
    const page = await requestJson<Entitlement[]>(url, {
      headers: { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json', 'User-Agent': endpoints.apiUserAgent },
      retryDelays: endpoints.retryDelays,
      signal
    });
    if (!Array.isArray(page)) {
      throw new Error('Unexpected entitlements response: expected an array');
    }

    entitlements.push(...page);
    if (page.length < endpoints.entitlementPageSize) {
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
  // Observed weekly-freebie grants can be AUDIENCE or have active=false; do not filter on those fields.
  return entitlements.find((entitlement) =>
    typeof entitlement.namespace === 'string' &&
    entitlement.namespace.toLowerCase() === game.namespace.toLowerCase() &&
    typeof entitlement.status === 'string' &&
    entitlement.status.toUpperCase() === 'ACTIVE' &&
    typeof entitlement.catalogItemId === 'string' &&
    ids.has(entitlement.catalogItemId.toLowerCase()));
};

/**
 * Ensure a pending store EULA (`egstore`) is accepted.
 * Nothing pending (204/empty) returns `false`; accepting returns `true`; request failures throw.
 * The launcher gates installs/launches on pending agreements; catalog item `eulaIds` are the precise alternative.
 *
 * @param endpoints Endpoint overrides.
 * @param accessToken Bearer access token.
 * @param accountId Epic account id.
 * @param locale Store locale sent to the agreement endpoint.
 * @param signal Optional shutdown signal.
 * @returns `true` when a pending agreement was accepted, `false` when nothing was pending.
 */
const ensureStoreEula = async (endpoints: EpicEndpoints, accessToken: string, accountId: string, locale: string, signal?: AbortSignal): Promise<boolean> => {
  const key = STORE_EULA_KEY;
  const url = `${endpoints.eulaBase}/eulatracking/api/public/agreements/${key}/account/${encodeURIComponent(accountId)}?locale=${encodeURIComponent(locale)}`;
  // Fail fast: a best-effort EULA check should not delay claiming.
  const response = await request(url, {
    headers: { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json', 'User-Agent': endpoints.apiUserAgent },
    retryDelays: [],
    signal
  });
  if (response.status === 204 || (response.status >= 200 && response.status < 300 && !response.text.trim())) {
    return false;
  }

  if (response.status < 200 || response.status >= 300) {
    throw httpError(response, 'EULA lookup');
  }

  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(response.text) as { version?: unknown };
  } catch {
    throw new Error('EULA lookup returned invalid JSON');
  }

  if (typeof parsed.version !== 'number') {
    throw new Error('EULA lookup response missing agreement version');
  }

  const acceptUrl = `${endpoints.eulaBase}/eulatracking/api/public/agreements/${key}/version/${parsed.version}/account/${encodeURIComponent(accountId)}/accept?locale=${encodeURIComponent(locale)}`;
  const accepted = await request(acceptUrl, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json', 'User-Agent': endpoints.apiUserAgent },
    retryDelays: [],
    signal
  });
  if (accepted.status < 200 || accepted.status >= 300) {
    throw httpError(accepted, 'EULA accept');
  }

  return true;
};

/**
 * Claim a free offer through the launcher purchase service `quickPurchase` endpoint.
 * The request is not retried and non-2xx responses throw via `httpError`.
 *
 * @param endpoints Endpoint overrides.
 * @param accessToken Bearer access token.
 * @param accountId Epic account id.
 * @param game Free game offer to purchase.
 * @param signal Optional shutdown signal.
 * @returns Purchase status and order details.
 */
const quickPurchase = async (endpoints: EpicEndpoints, accessToken: string, accountId: string, game: FreeGame, signal?: AbortSignal): Promise<QuickPurchaseResult> => {
  const url = `${endpoints.purchaseBase}/api/identities/${encodeURIComponent(accountId)}/quickPurchase`;
  // Only salesChannel and lineOffers are accepted; the legacy checkout flow is not used.
  const response = await request(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'User-Agent': endpoints.apiUserAgent
    },
    body: JSON.stringify({
      // The macOS sales channel is undocumented; non-Linux launchers use the Windows channel.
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

  let data: QuickPurchaseResponse;
  try {
    data = JSON.parse(response.text) as QuickPurchaseResponse;
  } catch {
    data = {};
  }

  return {
    quickPurchaseStatus: data.quickPurchaseStatus ?? '',
    reasonCode: data.reasonCode ?? '',
    orderId: data.purchaseResponse?.orderId || data.orderId || '',
    errorMessage: data.errorMessage ?? data.message ?? ''
  };
};

/**
 * Create an Epic HTTP client bound to the given endpoints and limits.
 * Tests point overrides at a local server; defaults match production endpoints.
 *
 * @param overrides Endpoint, user-agent, or limit overrides.
 * @returns An {@link EpicClient} for discovery, catalog, entitlements, EULA acceptance, and purchases.
 */
export const createEpicClient = (overrides: Partial<EpicEndpoints> = {}): EpicClient => {
  const endpoints: EpicEndpoints = { ...DEFAULT_ENDPOINTS, ...overrides };
  return {
    discoverFreeGames: (options) => discoverFreeGames(endpoints, options),
    fetchCatalogItems: (accessToken, namespace, offerId, country, locale, signal) => fetchCatalogItems(endpoints, accessToken, namespace, offerId, country, locale, signal),
    verifyOfferPrice: (namespace, offerId, country, signal) => verifyOfferPrice(endpoints, namespace, offerId, country, signal),
    fetchEntitlements: (accessToken, accountId, signal) => fetchEntitlements(endpoints, accessToken, accountId, signal),
    ensureStoreEula: (accessToken, accountId, locale, signal) => ensureStoreEula(endpoints, accessToken, accountId, locale, signal),
    quickPurchase: (accessToken, accountId, game, signal) => quickPurchase(endpoints, accessToken, accountId, game, signal)
  };
};

// Default Epic HTTP client; tests inject a fake through the interface or a local-server client via createEpicClient.
export const epicClient: EpicClient = createEpicClient();