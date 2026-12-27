import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { mergeGames, normalizeSlug, parseFeed, parseSales } from '../src/epic/promotions.ts';
import { makeGame } from './helpers.ts';
import type { StoreOffer, StoreResponse } from '../src/types.ts';

const NOW = new Date('2026-12-27T18:00:00.000Z');

const loadFixture = async <T>(name: string): Promise<T> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8')) as T;

const fixtureNames = ['feed.json', 'sales.json'] as const;
const fixtures = Object.fromEntries(
  await Promise.all(fixtureNames.map(async (name) => [name, await loadFixture<StoreResponse>(name)] as const))
) as Record<(typeof fixtureNames)[number], StoreResponse>;

const offersOf = (name: (typeof fixtureNames)[number]): StoreOffer[] =>
  fixtures[name].data?.Catalog?.searchStore?.elements ?? [];

describe('normalizeSlug', () => {
  it('normalizes usable slugs and rejects placeholders', () => {
    assert.equal(normalizeSlug('p/foo/home'), 'foo');
    assert.equal(normalizeSlug('/foo/'), 'foo');
    assert.equal(normalizeSlug(['', 'second/slug']), 'second');
    for (const value of ['', '   ', '[]', 'null', 'undefined', null, undefined, []]) {
      assert.equal(normalizeSlug(value), '');
    }
  });
});

describe('parseFeed', () => {
  it('parses the current giveaway and active/upcoming windows', () => {
    const feed = parseFeed(fixtures['feed.json'], NOW);
    assert.deepEqual(feed.active.map((game) => [game.title, game.slug, game.unresolved]), [
      ['Monument Valley 3', 'monument-valley-3-e8f642', true],
      ['Weekly Freebie', 'weekly-freebie', false],
      ['Multi Group Freebie', 'multi-group-slug', false]
    ]);
    assert.deepEqual(feed.upcoming.map((game) => [game.title, game.slug, game.unresolved]), [
      ['Mystery Game 13 - Holiday Sale 2026', 'holidaysale-mysterygame13-2026', true],
      ['Next Week Freebie', 'next-week-freebie', false]
    ]);

    const monument = feed.active[0];
    assert.ok(monument);
    assert.equal(monument.start, '2026-12-27T16:00:00.000Z');
    assert.equal(monument.end, '2026-12-28T16:00:00.000Z');
    assert.equal(monument.offerType, 'OTHERS');
    assert.equal(monument.isCodeRedemptionOnly, true);
    assert.equal(monument.source, 'feed');
    assert.deepEqual(monument.catalogItemIds, []);

    const multi = feed.active[2];
    assert.ok(multi);
    assert.equal(multi.start, '2026-12-27T00:00:00.000Z');
    assert.equal(multi.end, '2027-01-03T00:00:00.000Z');
    assert.equal(multi.originalPrice, 999);
    assert.equal(multi.currencyCode, 'USD');

    const mystery = feed.upcoming[0];
    assert.ok(mystery);
    assert.equal(mystery.start, '2026-12-28T16:00:00.000Z');
    assert.equal(mystery.end, '2026-12-29T16:00:00.000Z');
  });

  it('throws when the feed payload is missing elements', () => {
    assert.throws(() => parseFeed({ data: { Catalog: { searchStore: {} } } } as unknown as StoreResponse, NOW), /missing Catalog\.searchStore\.elements array/);
    assert.throws(() => parseFeed({} as unknown as StoreResponse, NOW), /missing Catalog\.searchStore\.elements array/);
  });

  it('flags placeholders by structural markers regardless of title or locale', () => {
    const baseOffer = (overrides: Partial<StoreOffer> = {}): StoreOffer => ({
      id: 'offer',
      namespace: 'ns',
      title: 'Modern Titled Game',
      offerType: 'BASE_GAME',
      isCodeRedemptionOnly: false,
      productSlug: 'modern-game/home',
      effectiveDate: '2026-12-27T00:00:00.000Z',
      price: { totalPrice: { originalPrice: 1499, discountPrice: 0, currencyCode: 'USD' } },
      promotions: {
        promotionalOffers: [
          {
            promotionalOffers: [
              {
                startDate: '2026-12-27T00:00:00.000Z',
                endDate: '2027-01-03T00:00:00.000Z',
                discountSetting: { discountType: 'PERCENTAGE', discountPercentage: 0 }
              }
            ]
          }
        ]
      },
      ...overrides
    } as StoreOffer);

    const realGames = [
      baseOffer({ id: 'real-1', title: 'Mystery Game' }),
      baseOffer({ id: 'real-2', title: '神秘游戏', productSlug: 'mystery/home' }),
      baseOffer({ id: 'real-3', title: 'Free Game 14 - Holiday Sale 2030' })
    ];
    const feed = parseFeed({ data: { Catalog: { searchStore: { elements: realGames } } } }, NOW);
    assert.deepEqual(feed.active.map((game) => [game.title, game.unresolved]), [
      ['Mystery Game', false],
      ['神秘游戏', false],
      ['Free Game 14 - Holiday Sale 2030', false]
    ]);

    const farFuture = new Date(NOW.getTime() + 10 * 365 * 24 * 60 * 60 * 1000).toISOString();
    const nearFuture = new Date(NOW.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const placeholders = [
      baseOffer({ id: 'p1', title: 'Free Game 14', offerType: 'OTHERS' }),
      baseOffer({ id: 'p2', title: 'Free Game 15', isCodeRedemptionOnly: true }),
      baseOffer({ id: 'p3', title: 'Free Game 16', seller: { id: 'other', name: 'Epic Dev Test Account' } }),
      baseOffer({ id: 'p4', title: 'Free Game 17', seller: { id: 'o-ufmrk5furrrxgsp5tdngefzt5rxdcn', name: 'Other' } }),
      baseOffer({ id: 'p5', title: 'Free Game 18', effectiveDate: farFuture }),
      baseOffer({ id: 'p6', title: 'Free Game 19', categories: [{ path: 'freegames/vaulted' }] })
    ];
    const mixed = parseFeed(
      { data: { Catalog: { searchStore: { elements: [...placeholders, baseOffer({ id: 'real-near', title: 'Near Future Game', effectiveDate: nearFuture })] } } } },
      NOW
    );
    assert.deepEqual(mixed.active.map((game) => [game.offerId, game.unresolved]), [
      ['p1', true],
      ['p2', true],
      ['p3', true],
      ['p4', true],
      ['p5', true],
      ['p6', true],
      ['real-near', false]
    ]);
  });
});

describe('parseSales', () => {
  it('parses current free sales offers and filters invalid offers', () => {
    const games = parseSales(offersOf('sales.json'), NOW);
    assert.deepEqual(games.map((game) => game.title), [
      'Monument Valley 3',
      'Weekly Freebie',
      'Free Bundle',
      'Timeless Freebie',
      'Enddate Only Freebie'
    ]);

    const monument = games[0];
    assert.ok(monument);
    assert.equal(monument.source, 'sales');
    assert.equal(monument.slug, 'monument-valley-3-e8f642');
    assert.equal(monument.start, '2026-12-27T16:00:00.000Z');
    assert.equal(monument.end, '2026-12-28T16:00:00.000Z');
    assert.equal(monument.originalPrice, 1499);
    assert.equal(monument.discountPrice, 0);
    assert.equal(monument.currencyCode, 'USD');
    assert.equal(monument.isCodeRedemptionOnly, false);
    assert.deepEqual(monument.catalogItemIds, []);

    const bundle = games[2];
    assert.ok(bundle);
    assert.equal(bundle.offerType, 'BUNDLE');
    assert.equal(bundle.end, '2026-12-30T00:00:00.000Z');
    const timeless = games[3];
    assert.ok(timeless);
    assert.equal(timeless.start, NOW.toISOString());
    assert.equal(timeless.end, '');
    assert.equal(games[4]?.start, NOW.toISOString());
    assert.equal(games[4]?.end, '2026-12-30T00:00:00.000Z');
  });

  it('requires a full discount without vouchers', () => {
    const makeOffer = (totalPrice: Record<string, unknown>, appliedRules: unknown[] | undefined) => ({
      id: 'offer',
      namespace: 'ns',
      title: 'Discount Game',
      offerType: 'BASE_GAME',
      productSlug: 'discount-game/home',
      price: {
        totalPrice: { originalPrice: 999, discountPrice: 0, currencyCode: 'USD', ...totalPrice },
        lineOffers: [{ appliedRules: appliedRules ?? [] }]
      }
    }) as StoreOffer;
    const freeRule = [{ startDate: '2026-12-27T00:00:00.000Z', endDate: '2026-12-30T00:00:00.000Z', discountSetting: { discountType: 'PERCENTAGE', discountPercentage: 0 } }];

    assert.equal(parseSales([makeOffer({ discount: 999, voucherDiscount: 0 }, freeRule)], NOW).length, 1);
    assert.deepEqual(parseSales([makeOffer({ discount: 500, voucherDiscount: 0 }, freeRule)], NOW), []);
    assert.deepEqual(parseSales([makeOffer({ discount: 999, voucherDiscount: 100 }, freeRule)], NOW), []);

    const ruleless = parseSales([makeOffer({ discount: 999, voucherDiscount: 0 }, undefined)], NOW);
    assert.equal(ruleless.length, 1);
    assert.equal(ruleless[0]?.start, NOW.toISOString());
    assert.equal(ruleless[0]?.end, '');
  });

  it('accepts future offer types while skipping DLC, ADD_ON, and OTHERS wrappers', () => {
    const rule = [{ startDate: '2026-12-27T00:00:00.000Z', endDate: '2026-12-30T00:00:00.000Z', discountSetting: { discountType: 'PERCENTAGE', discountPercentage: 0 } }];
    const makeOffer = (offerType: string, id = offerType.toLowerCase()) => ({
      id,
      namespace: 'ns',
      title: `${offerType} Offer`,
      offerType,
      productSlug: `${id}/home`,
      price: {
        totalPrice: { originalPrice: 999, discountPrice: 0, discount: 999, voucherDiscount: 0, currencyCode: 'USD' },
        lineOffers: [{ appliedRules: rule }]
      }
    }) as StoreOffer;

    const games = parseSales(
      [makeOffer('DLC'), makeOffer('ADD_ON'), makeOffer('OTHERS'), makeOffer('FUTURE_TYPE', 'future-type'), makeOffer('BUNDLE')],
      NOW
    );
    assert.deepEqual(games.map((game) => game.offerType), ['FUTURE_TYPE', 'BUNDLE']);
  });

  it('prefers offer-specific productHome mappings over namespace offers', () => {
    const offer = {
      id: 'offer',
      namespace: 'ns',
      title: 'Mapping Game',
      offerType: 'BASE_GAME',
      catalogNs: {
        mappings: [
          { pageSlug: 'mapping-game-android', pageType: 'offer' },
          { pageSlug: 'mapping-game-main', pageType: 'productHome' }
        ]
      },
      offerMappings: [{ pageSlug: 'mapping-game-main', pageType: 'productHome' }],
      price: {
        totalPrice: { originalPrice: 999, discountPrice: 0, currencyCode: 'USD' },
        lineOffers: [{ appliedRules: [{ startDate: '2026-12-27T00:00:00.000Z', endDate: '2026-12-30T00:00:00.000Z', discountSetting: { discountType: 'PERCENTAGE', discountPercentage: 0 } }] }]
      }
    } as StoreOffer;
    const games = parseSales([offer], NOW);
    assert.equal(games.length, 1);
    assert.equal(games[0]?.slug, 'mapping-game-main');
  });

  it('prefers the earliest free window and drops expired offers', () => {
    const offer = {
      id: 'offer',
      namespace: 'ns',
      title: 'Window Game',
      offerType: 'BASE_GAME',
      productSlug: 'window-game/home',
      price: {
        totalPrice: { originalPrice: 999, discountPrice: 0, currencyCode: 'USD' },
        lineOffers: [
          {
            appliedRules: [
              { startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-10T00:00:00.000Z', discountSetting: { discountPercentage: 0 } },
              { startDate: '2026-12-27T00:00:00.000Z', endDate: '2026-12-28T00:00:00.000Z', discountSetting: { discountPercentage: 50 } },
              { startDate: '2026-12-27T00:00:00.000Z', endDate: '2026-12-30T00:00:00.000Z', discountSetting: { discountPercentage: 0 } },
              { startDate: '2026-12-27T00:00:00.000Z', endDate: '2026-12-29T00:00:00.000Z', discountSetting: { discountPercentage: 0 } }
            ]
          }
        ]
      }
    } as StoreOffer;
    const games = parseSales([offer], NOW);
    assert.equal(games.length, 1);
    assert.equal(games[0]?.start, '2026-12-27T00:00:00.000Z');
    assert.equal(games[0]?.end, '2026-12-29T00:00:00.000Z');

    const expired = {
      ...offer,
      id: 'expired',
      productSlug: 'expired/home',
      price: {
        totalPrice: { originalPrice: 999, discountPrice: 0, currencyCode: 'USD' },
        lineOffers: [
          {
            appliedRules: [
              { startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-10T00:00:00.000Z', discountSetting: { discountPercentage: 0 } }
            ]
          }
        ]
      }
    } as StoreOffer;
    assert.deepEqual(parseSales([expired], NOW), []);
  });

  it('ignores non-free discount types', () => {
    const flatDiscount = {
      id: 'flat-offer',
      namespace: 'sales-ns',
      title: 'Flat Discount',
      offerType: 'BASE_GAME',
      productSlug: 'flat-offer/home',
      price: {
        totalPrice: { originalPrice: 999, discountPrice: 0, currencyCode: 'USD' },
        lineOffers: [
          {
            appliedRules: [
              {
                startDate: '2026-12-27T00:00:00.000Z',
                endDate: '2026-12-30T00:00:00.000Z',
                discountSetting: { discountType: 'FLAT', discountPercentage: 0 }
              }
            ]
          }
        ]
      }
    } as StoreOffer;
    assert.deepEqual(parseSales([flatDiscount], NOW), []);
  });
});

describe('mergeGames', () => {
  it('resolves today\'s giveaway and appends unmatched sales', () => {
    const feed = parseFeed(fixtures['feed.json'], NOW);
    const sales = parseSales(offersOf('sales.json'), NOW);
    const merged = mergeGames(feed.active, feed.upcoming, sales);
    assert.deepEqual(merged.active.map((game) => game.title), [
      'Monument Valley 3',
      'Weekly Freebie',
      'Multi Group Freebie',
      'Free Bundle',
      'Timeless Freebie',
      'Enddate Only Freebie'
    ]);
    assert.deepEqual(merged.upcoming.map((game) => [game.title, game.unresolved]), [
      ['Mystery Game 13 - Holiday Sale 2026', true],
      ['Next Week Freebie', false]
    ]);

    const monument = merged.active[0];
    assert.ok(monument);
    assert.equal(monument.slug, 'monument-valley-3-e8f642');
    assert.equal(monument.source, 'sales');
    assert.equal(monument.originalPrice, 1499);
    assert.equal(monument.start, '2026-12-27T16:00:00.000Z');
    assert.equal(monument.end, '2026-12-28T16:00:00.000Z');
    assert.equal(monument.unresolved, false);
  });

  it('keeps feed precedence, unresolved placeholders, and deduplicates games', () => {
    const feedGame = makeGame({
      title: 'Feed Title',
      slug: 'same-slug',
      namespace: 'feed-ns',
      offerId: 'feed-offer',
      start: '2026-12-27T00:00:00.000Z',
      end: '2027-01-03T00:00:00.000Z'
    });
    const saleGame = makeGame({
      title: 'Sales Title',
      slug: 'same-slug',
      namespace: 'sales-ns',
      offerId: 'sales-offer',
      source: 'sales',
      start: '2026-12-26T00:00:00.000Z',
      end: '2026-12-30T00:00:00.000Z'
    });
    const { active } = mergeGames([feedGame], [], [saleGame]);
    assert.equal(active.length, 1);
    assert.equal(active[0]?.title, 'Feed Title');
    assert.equal(active[0]?.source, 'sales');
    assert.equal(active[0]?.namespace, 'sales-ns');
    assert.equal(active[0]?.start, '2026-12-27T00:00:00.000Z');
    assert.equal(active[0]?.end, '2026-12-30T00:00:00.000Z');
    assert.equal(active[0]?.unresolved, false);

    const sameOffer = mergeGames(
      [feedGame],
      [],
      [makeGame({ title: 'Other Title', slug: 'other-slug', namespace: 'feed-ns', offerId: 'feed-offer', source: 'sales' })]
    );
    assert.equal(sameOffer.active.length, 1);

    const upcoming = mergeGames(
      [],
      [makeGame({ title: 'Future', slug: 'future' }), makeGame({ title: 'Future', slug: 'future-other' })],
      []
    );
    assert.equal(upcoming.upcoming.length, 1);

    const placeholder = makeGame({ title: 'Mystery', slug: '', namespace: 'placeholder-ns', offerId: 'placeholder-offer', unresolved: true });
    const extra = makeGame({ title: 'Extra', slug: 'extra', namespace: 'extra-ns', offerId: 'extra-offer', source: 'sales' });
    const unmatched = mergeGames([placeholder], [], [extra]);
    assert.deepEqual(unmatched.active.map((game) => [game.title, Boolean(game.unresolved)]), [
      ['Mystery', true],
      ['Extra', false]
    ]);
  });

  it('matches feed and sales offers by namespace and offer id before slug', () => {
    const feedGame = makeGame({
      title: 'Feed Title',
      slug: 'feed-slug',
      namespace: 'same-ns',
      offerId: 'same-offer',
      unresolved: true
    });
    const saleGame = makeGame({
      title: 'Sales Title',
      slug: 'sales-slug',
      namespace: 'same-ns',
      offerId: 'same-offer',
      source: 'sales',
      catalogItemIds: []
    });
    const { active } = mergeGames([feedGame], [], [saleGame]);
    assert.equal(active.length, 1);
    assert.equal(active[0]?.title, 'Sales Title');
    assert.equal(active[0]?.slug, 'feed-slug');
    assert.equal(active[0]?.unresolved, false);
  });
});
