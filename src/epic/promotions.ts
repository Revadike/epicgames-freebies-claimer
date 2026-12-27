import type { FreeGame, Mapping, PriceRule, PromoGroup, StoreOffer, StoreResponse } from '../types.ts';

const firstString = (value: string | string[] | null | undefined): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? value.find((entry) => typeof entry === 'string' && entry.trim()) ?? '' : '';

/**
 * Normalize a store slug to its first path segment, stripping `/home`, slashes, and `p/`.
 *
 * @param value Raw slug, slug array, or empty value from an Epic offer.
 * @returns Normalized slug, or an empty string for unusable values.
 */
export const normalizeSlug = (value: string | string[] | null | undefined): string => {
  const raw = firstString(value).trim();
  if (!raw || raw === '[]' || raw === 'null' || raw === 'undefined') {
    return '';
  }

  return raw
    .replace(/\/home\/?$/, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/^p\//i, '')
    .split('/')[0] ?? '';
};

const priceOf = (offer: StoreOffer): Pick<FreeGame, 'originalPrice' | 'discountPrice' | 'currencyCode'> => {
  const total = offer.price?.totalPrice;
  return { originalPrice: total?.originalPrice ?? 0, discountPrice: total?.discountPrice ?? 0, currencyCode: total?.currencyCode ?? '' };
};

const mappingSlug = (mappings: Mapping[] | null | undefined, pageType: string): string =>
  (mappings ?? [])
    .filter((mapping) => mapping?.pageType?.toLowerCase() === pageType)
    .map((mapping) => normalizeSlug(mapping.pageSlug))
    .find(Boolean) ?? '';

// Offer-specific mappings win over namespace-wide ones; productHome is the store page.
const offerSlug = (offer: StoreOffer): string =>
  mappingSlug(offer.offerMappings, 'producthome') ||
  mappingSlug(offer.catalogNs?.mappings, 'producthome') ||
  mappingSlug(offer.offerMappings, 'offer') ||
  mappingSlug(offer.catalogNs?.mappings, 'offer') ||
  normalizeSlug(offer.productSlug) ||
  normalizeSlug(offer.urlSlug);

// Placeholder entries carry structural server markers; titles change per sale and locale.
const EPIC_DEV_TEST_SELLER_ID = 'o-ufmrk5furrrxgsp5tdngefzt5rxdcn';
const PLACEHOLDER_EFFECTIVE_HORIZON_MS = 5 * 365 * 24 * 60 * 60 * 1000;
const isPlaceholder = (offer: StoreOffer, nowMs: number): boolean => {
  const sellerName = firstString(offer.seller?.name).toLowerCase();
  const effectiveDate = Date.parse(firstString(offer.effectiveDate));
  return (
    firstString(offer.offerType).toUpperCase() === 'OTHERS' ||
    offer.isCodeRedemptionOnly === true ||
    sellerName.includes('epic dev test account') ||
    firstString(offer.seller?.id).toLowerCase() === EPIC_DEV_TEST_SELLER_ID ||
    (!Number.isNaN(effectiveDate) && effectiveDate - nowMs > PLACEHOLDER_EFFECTIVE_HORIZON_MS) ||
    (offer.categories ?? []).some((category) => category?.path?.toLowerCase().includes('freegames/vaulted') ?? false)
  );
};

interface PromoWindow { start: number; end: number; discountType: string; discountPercentage: number }

const ruleWindow = (rule: PriceRule): PromoWindow => ({
  start: Date.parse(rule.startDate ?? ''),
  end: Date.parse(rule.endDate ?? ''),
  discountType: (rule.discountSetting?.discountType ?? '').toUpperCase(),
  discountPercentage: rule.discountSetting?.discountPercentage ?? 0
});

const isFreeDiscount = (discountType: string | undefined, discountPercentage: number | undefined): boolean => {
  const type = (discountType ?? '').toUpperCase();
  return (discountPercentage ?? 0) === 0 && (!type || type === 'PERCENTAGE');
};

const isFreeWindow = (window: PromoWindow): boolean => isFreeDiscount(window.discountType, window.discountPercentage);

const windowsOf = (groups?: PromoGroup[] | null): PromoWindow[] =>
  (groups ?? [])
    .flatMap((group) => (group?.promotionalOffers ?? []).filter(Boolean))
    .map(ruleWindow);

const selectActiveWindow = (groups: PromoGroup[] | null | undefined, nowMs: number): PromoWindow | undefined =>
  windowsOf(groups).find((window) => isFreeWindow(window) && window.start <= nowMs && nowMs < window.end);

const selectUpcomingWindow = (groups: PromoGroup[] | null | undefined, nowMs: number): PromoWindow | undefined =>
  windowsOf(groups)
    .filter((window) => isFreeWindow(window) && window.start > nowMs)
    .reduce<PromoWindow | undefined>((next, window) => (!next || window.start < next.start ? window : next), undefined);

const feedGame = (offer: StoreOffer, window: PromoWindow, slug: string, unresolved: boolean): FreeGame => ({
  title: offer.title ?? '',
  namespace: offer.namespace ?? '',
  offerId: offer.id ?? '',
  slug,
  offerType: offer.offerType ?? '',
  isCodeRedemptionOnly: offer.isCodeRedemptionOnly === true,
  ...priceOf(offer),
  start: new Date(window.start).toISOString(),
  end: Number.isNaN(window.end) ? '' : new Date(window.end).toISOString(),
  source: 'feed',
  catalogItemIds: [],
  unresolved
});

/**
 * Parse the static free games feed into active and upcoming games.
 *
 * @param payload Store feed response containing `Catalog.searchStore.elements`.
 * @param now Current time used to select promotion windows.
 */
export const parseFeed = (payload: StoreResponse, now: Date): { active: FreeGame[]; upcoming: FreeGame[] } => {
  const elements = payload?.data?.Catalog?.searchStore?.elements;
  if (!Array.isArray(elements)) {
    throw new Error('Unexpected store response: missing Catalog.searchStore.elements array');
  }

  const nowMs = now.getTime();
  const active: FreeGame[] = [];
  const upcoming: FreeGame[] = [];
  for (const offer of elements) {
    const slug = offerSlug(offer);
    // Placeholders stay unresolved until mergeGames matches a revealed sales offer with the same slug.
    const placeholder = isPlaceholder(offer, nowMs);
    const activeWindow = selectActiveWindow(offer.promotions?.promotionalOffers, nowMs);
    if (activeWindow) {
      active.push(feedGame(offer, activeWindow, slug, placeholder));
      continue;
    }

    const upcomingWindow = selectUpcomingWindow(offer.promotions?.upcomingPromotionalOffers, nowMs);
    if (upcomingWindow) {
      upcoming.push(feedGame(offer, upcomingWindow, slug, placeholder));
    }
  }

  return { active, upcoming };
};

interface SalesWindow { startMs: number; endMs: number }

const selectSalesWindow = (offer: StoreOffer, nowMs: number): { start: string; end: string } | null => {
  const rules = (offer.price?.lineOffers ?? []).flatMap((lineOffer) => lineOffer?.appliedRules ?? []);
  // Ruleless offers are judged by the later catalog price guard; rules with a real free end date win.
  if (rules.length === 0) {
    return { start: new Date(nowMs).toISOString(), end: '' };
  }

  const [best] = rules
    .filter((rule) => isFreeDiscount(rule?.discountSetting?.discountType, rule?.discountSetting?.discountPercentage))
    .map<SalesWindow | undefined>((rule) => {
      const endMs = Date.parse(firstString(rule?.endDate));
      if (Number.isNaN(endMs)) {
        return undefined;
      }

      const startMs = Date.parse(firstString(rule?.startDate));
      return { startMs: Number.isNaN(startMs) ? nowMs : startMs, endMs };
    })
    .filter((window): window is SalesWindow => window !== undefined && window.endMs > nowMs)
    .sort((a, b) => a.endMs - b.endMs);
  return best ? { start: new Date(best.startMs).toISOString(), end: new Date(best.endMs).toISOString() } : null;
};

// OTHERS wraps placeholders; DLC/ADD_ON need an owned base game and fail prerequisites_not_satisfied.
// Unknown future offer types still pass through.
/**
 * Parse GraphQL store sale offers into free games.
 *
 * @param elements Store offers from the GraphQL `searchStore` query.
 * @param now Current time used to filter expired rules and choose windows.
 */
export const parseSales = (elements: StoreOffer[], now: Date): FreeGame[] => {
  const nowMs = now.getTime();
  const games: FreeGame[] = [];
  for (const offer of elements) {
    const offerType = (offer.offerType ?? '').toUpperCase();
    const { originalPrice, discountPrice, currencyCode } = priceOf(offer);
    const total = offer.price?.totalPrice;
    const slug = offerSlug(offer);
    const isCandidate =
      offerType !== '' &&
      offerType !== 'OTHERS' &&
      offerType !== 'DLC' &&
      offerType !== 'ADD_ON' &&
      offer.isCodeRedemptionOnly !== true &&
      discountPrice === 0 &&
      originalPrice > 0 &&
      (total?.discount === undefined || total.discount === originalPrice) &&
      (total?.voucherDiscount ?? 0) <= 0 &&
      slug !== '' &&
      !/-(?:android|ios)-/.test(slug.toLowerCase());
    if (!isCandidate) {
      continue;
    }

    const window = selectSalesWindow(offer, nowMs);
    if (!window) {
      continue;
    }

    const { title = '', namespace = '', id: offerId = '' } = offer;
    games.push({
      title,
      namespace,
      offerId,
      slug,
      offerType,
      isCodeRedemptionOnly: false,
      originalPrice,
      discountPrice,
      currencyCode,
      start: window.start,
      end: window.end,
      source: 'sales',
      catalogItemIds: [],
      unresolved: false
    });
  }

  return games;
};

const dedupeGames = (games: FreeGame[]): FreeGame[] => {
  const seen = new Set<string>();
  return games.filter((game) => {
    const offer = game.namespace && game.offerId ? `${game.namespace}/${game.offerId}`.toLowerCase() : '';
    const keys = [
      game.slug && `slug:${game.slug.toLowerCase()}`,
      offer && `offer:${offer}`,
      game.title.trim() && `title:${game.title.trim().toLowerCase()}`
    ].filter((key): key is string => Boolean(key));
    if (keys.some((key) => seen.has(key))) {
      return false;
    }

    keys.forEach((key) => seen.add(key));
    return true;
  });
};

const mergeGame = (feed: FreeGame, sales: FreeGame): FreeGame => ({
  ...sales,
  title: feed.unresolved ? sales.title : feed.title || sales.title,
  slug: feed.slug || sales.slug,
  start: feed.unresolved ? sales.start || feed.start : feed.start || sales.start,
  end: sales.end || feed.end,
  unresolved: false
});

const offerKeyOf = (game: FreeGame): string =>
  game.namespace && game.offerId ? `${game.namespace}/${game.offerId}`.toLowerCase() : '';

/**
 * Merge static feed games with GraphQL sales games.
 * Feed entries match sales by namespace/offer id then slug; placeholders are replaced and unmatched sales appended.
 *
 * @param feedActive Active games parsed from the static feed.
 * @param feedUpcoming Upcoming games parsed from the static feed.
 * @param sales Free games parsed from the GraphQL sales query.
 */
export const mergeGames = (feedActive: FreeGame[], feedUpcoming: FreeGame[], sales: FreeGame[]): { active: FreeGame[]; upcoming: FreeGame[] } => {
  const salesBySlug = new Map<string, FreeGame>();
  const salesByOffer = new Map<string, FreeGame>();
  for (const game of sales) {
    const offerKey = offerKeyOf(game);
    if (offerKey && !salesByOffer.has(offerKey)) {
      salesByOffer.set(offerKey, game);
    }

    if (game.slug && !salesBySlug.has(game.slug.toLowerCase())) {
      salesBySlug.set(game.slug.toLowerCase(), game);
    }
  }

  const usedSales = new Set<FreeGame>();
  const active = feedActive.map((game) => {
    const offerKey = offerKeyOf(game);
    const match =
      (offerKey ? salesByOffer.get(offerKey) : undefined) ??
      (game.slug ? salesBySlug.get(game.slug.toLowerCase()) : undefined);
    if (!match) {
      return game;
    }

    usedSales.add(match);
    return mergeGame(game, match);
  });
  for (const game of sales) {
    if (!usedSales.has(game)) {
      active.push(game);
    }
  }

  return { active: dedupeGames(active), upcoming: dedupeGames(feedUpcoming) };
};
