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

const mappingSlug = (mappings?: Mapping[] | null): string =>
  (mappings ?? [])
    .filter((mapping) => mapping?.pageType?.toLowerCase() === 'producthome')
    .map((mapping) => normalizeSlug(mapping.pageSlug))
    .find(Boolean) ?? '';

const offerSlug = (offer: StoreOffer): string =>
  mappingSlug(offer.catalogNs?.mappings) ||
  mappingSlug(offer.offerMappings) ||
  normalizeSlug(offer.productSlug) ||
  normalizeSlug(offer.urlSlug);

const isPlaceholder = (offer: StoreOffer, slug: string): boolean => {
  const title = firstString(offer.title).toLowerCase();
  const sellerName = firstString(offer.seller?.name).toLowerCase();
  const effectiveDate = Date.parse(firstString(offer.effectiveDate));
  const text = `${title} ${firstString(offer.urlSlug).toLowerCase()} ${firstString(offer.productSlug).toLowerCase()} ${slug}`;
  const signals = [
    text.includes('mystery'),
    title.includes('神秘'),
    firstString(offer.offerType).toUpperCase() === 'OTHERS',
    offer.isCodeRedemptionOnly === true,
    sellerName.includes('epic dev test account'),
    firstString(offer.seller?.id).toLowerCase() === 'o-ufmrk5furrrxgsp5tdngefzt5rxdcn',
    !Number.isNaN(effectiveDate) && effectiveDate >= Date.UTC(2060, 0, 1),
    (offer.categories ?? []).some((category) => category?.path?.toLowerCase().includes('freegames/vaulted') ?? false)
  ];
  return signals.some(Boolean);
};

interface PromoWindow { start: number; end: number; discountType: string; discountPercentage: number }

const ruleWindow = (rule: PriceRule): PromoWindow => ({
  start: Date.parse(rule.startDate ?? ''),
  end: Date.parse(rule.endDate ?? ''),
  discountType: (rule.discountSetting?.discountType ?? '').toUpperCase(),
  discountPercentage: rule.discountSetting?.discountPercentage ?? 0
});

const isFreeWindow = (window: PromoWindow): boolean =>
  window.discountPercentage === 0 && (!window.discountType || window.discountType === 'PERCENTAGE');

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
    const placeholder = isPlaceholder(offer, slug);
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

interface SalesWindow { startMs: number; endMs: number; free: boolean }

const selectSalesWindow = (offer: StoreOffer, nowMs: number): { start: string; end: string } | null => {
  const rules = (offer.price?.lineOffers ?? []).flatMap((lineOffer) => lineOffer?.appliedRules ?? []);
  const windows = rules.flatMap<SalesWindow>((rule) => {
    const endMs = Date.parse(firstString(rule?.endDate));
    if (Number.isNaN(endMs)) {
      return [];
    }

    const startMs = Date.parse(firstString(rule?.startDate));
    return [
      {
        startMs: Number.isNaN(startMs) ? nowMs : startMs,
        endMs,
        free: (rule?.discountSetting?.discountPercentage ?? 0) === 0
      }
    ];
  });
  if (windows.length === 0) {
    return { start: new Date(nowMs).toISOString(), end: '' };
  }

  // Free windows win; ties go to the earliest ending window.
  const [best] = windows
    .filter((window) => window.endMs > nowMs)
    .sort((a, b) => Number(b.free) - Number(a.free) || a.endMs - b.endMs);
  return best ? { start: new Date(best.startMs).toISOString(), end: new Date(best.endMs).toISOString() } : null;
};

const SALE_OFFER_TYPES = new Set(['BASE_GAME', 'BUNDLE']);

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
    const slug = offerSlug(offer);
    const isCandidate =
      SALE_OFFER_TYPES.has(offerType) &&
      discountPrice === 0 &&
      originalPrice > 0 &&
      offer.isCodeRedemptionOnly !== true &&
      slug !== '' &&
      !/-(?:android|ios)-/.test(slug.toLowerCase());
    if (!isCandidate) {
      continue;
    }

    const window = selectSalesWindow(offer, nowMs);
    if (!window) {
      continue;
    }

    games.push({
      title: offer.title ?? '',
      namespace: offer.namespace ?? '',
      offerId: offer.id ?? '',
      slug,
      offerType: offer.offerType ?? '',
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

/**
 * Merge static feed games with GraphQL sales games.
 * Placeholder feed entries are replaced by matching sales offers; unmatched sales are appended.
 *
 * @param feedActive Active games parsed from the static feed.
 * @param feedUpcoming Upcoming games parsed from the static feed.
 * @param sales Free games parsed from the GraphQL sales query.
 */
export const mergeGames = (feedActive: FreeGame[], feedUpcoming: FreeGame[], sales: FreeGame[]): { active: FreeGame[]; upcoming: FreeGame[] } => {
  const salesBySlug = new Map<string, FreeGame>();
  for (const game of sales) {
    if (game.slug && !salesBySlug.has(game.slug.toLowerCase())) {
      salesBySlug.set(game.slug.toLowerCase(), game);
    }
  }

  const usedSales = new Set<FreeGame>();
  const active = feedActive.map((game) => {
    const match = game.slug ? salesBySlug.get(game.slug.toLowerCase()) : undefined;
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
