import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { mergeGames, normalizeSlug, parseFeed, parseSales } from '../src/epic/promotions.ts';
import type { FreeGame, StoreOffer, StoreResponse } from '../src/types.ts';

const loadFixture = async <T>(name: string): Promise<T> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8')) as T;

const fixtureNames = ['feed-2020.json', 'feed-2021.json', 'feed-mystery.json', 'feed-slugs.json', 'feed.json', 'sales.json'];
const fixtures = Object.fromEntries(
  await Promise.all(fixtureNames.map(async (name) => [name, await loadFixture<StoreResponse>(name)] as const))
) as Record<string, StoreResponse>;

const fixture = (name: string): StoreResponse => {
  const value = fixtures[name];
  assert.ok(value, `missing fixture ${name}`);
  return value;
};

const offersOf = (name: string): StoreOffer[] => fixture(name).data?.Catalog?.searchStore?.elements ?? [];

const makeGame = (overrides: Partial<FreeGame> = {}): FreeGame => ({
  title: 'Game',
  namespace: 'ns',
  offerId: 'offer',
  slug: 'game',
  offerType: 'BASE_GAME',
  isCodeRedemptionOnly: false,
  originalPrice: 1999,
  discountPrice: 0,
  currencyCode: 'USD',
  start: '2026-12-17T00:00:00.000Z',
  end: '2026-12-24T00:00:00.000Z',
  source: 'feed',
  catalogItemIds: [],
  ...overrides
});

describe('normalizeSlug', () => {
  it('strips /home, slashes, and p/ prefixes and keeps the first segment', () => {
    assert.equal(normalizeSlug('p/foo/home'), 'foo');
    assert.equal(normalizeSlug('/foo/'), 'foo');
    assert.equal(normalizeSlug('foo/home/'), 'foo');
    assert.equal(normalizeSlug('a/b/c'), 'a');
    assert.equal(normalizeSlug(['', 'second/slug']), 'second');
  });

  it('rejects placeholders and empty values', () => {
    assert.equal(normalizeSlug(''), '');
    assert.equal(normalizeSlug('   '), '');
    assert.equal(normalizeSlug('[]'), '');
    assert.equal(normalizeSlug('null'), '');
    assert.equal(normalizeSlug('undefined'), '');
    assert.equal(normalizeSlug(null), '');
    assert.equal(normalizeSlug(undefined), '');
    assert.equal(normalizeSlug([]), '');
  });
});

describe('parseFeed', () => {
  it('parses active and upcoming windows from the 2020 feed', () => {
    const { active, upcoming } = parseFeed(fixture('feed-2020.json'), new Date('2020-09-01T00:00:00.000Z'));
    assert.deepEqual(active.map((game) => [game.title, game.slug]), [
      ['Shadowrun Collection', 'shadowrun-collection'],
      ['HITMAN', 'hitman']
    ]);
    assert.deepEqual(upcoming.map((game) => [game.title, game.slug]), [['Into The Breach', 'into-the-breach']]);
    const hitman = active[1];
    assert.ok(hitman);
    assert.equal(hitman.start, '2020-08-27T15:00:00.000Z');
    assert.equal(hitman.end, '2020-09-03T15:00:00.000Z');
    assert.equal(hitman.originalPrice, 5999);
    assert.equal(hitman.discountPrice, 0);
    assert.equal(hitman.currencyCode, 'USD');
    assert.equal(hitman.source, 'feed');
    assert.equal(hitman.unresolved, false);
    assert.deepEqual(hitman.catalogItemIds, []);
    const intoTheBreach = upcoming[0];
    assert.ok(intoTheBreach);
    assert.equal(intoTheBreach.start, '2020-09-03T15:00:00.000Z');
    assert.equal(intoTheBreach.end, '2020-09-10T15:00:00.000Z');
  });

  it('filters paid promotions and flags an upcoming mystery wrapper', () => {
    const { active, upcoming } = parseFeed(fixture('feed-2021.json'), new Date('2021-12-09T17:00:00.000Z'));
    assert.deepEqual(active.map((game) => [game.title, game.slug]), [
      ['Godfall Challenger Edition', 'godfall'],
      ['Prison Architect', 'prison-architect']
    ]);
    const godfall = active[0];
    assert.ok(godfall);
    assert.equal(godfall.start, '2021-12-09T16:00:00.000Z');
    assert.equal(godfall.end, '2021-12-16T16:00:00.000Z');
    assert.deepEqual(upcoming.map((game) => [game.title, game.slug, game.unresolved]), [['Mystery Game', '16mysterygame', true]]);
    const mystery = upcoming[0];
    assert.ok(mystery);
    assert.equal(mystery.offerType, 'OTHERS');
    assert.equal(mystery.isCodeRedemptionOnly, true);
  });

  it('flags mystery placeholders while keeping their real slug', () => {
    const feed = parseFeed(fixture('feed-mystery.json'), new Date('2024-05-24T00:00:00.000Z'));
    assert.deepEqual(feed.active.map((game) => [game.title, game.slug, game.unresolved]), [
      ['Farming Simulator 22', 'farming-simulator-22', true]
    ]);
    assert.deepEqual(feed.upcoming.map((game) => [game.title, game.slug, game.unresolved]), [
      ['Mystery Game 3', 'mystery-game-03', true]
    ]);
  });

  it('resolves slugs through catalogNs and offerMappings productHome mappings', () => {
    const slugs = parseFeed(fixture('feed-slugs.json'), new Date('2026-01-10T00:00:00.000Z'));
    assert.deepEqual(slugs.active.map((game) => [game.title, game.slug, game.unresolved]), [
      ['Bloons TD 6', 'bloons-td-6-bf95a0', false]
    ]);
    const cardpocalypse = parseFeed(fixture('feed-slugs.json'), new Date('2026-08-21T00:00:00.000Z'));
    assert.deepEqual(cardpocalypse.active.map((game) => [game.title, game.slug]), [['Cardpocalypse Standard Edition', 'cardpocalypse']]);

    const feed = parseFeed(fixture('feed.json'), new Date('2026-12-18T00:00:00.000Z'));
    const active = new Map(feed.active.map((game) => [game.title, game]));
    assert.equal(active.get('Multi Group Freebie')?.slug, 'multi-group-slug');
    assert.deepEqual(feed.upcoming.map((game) => [game.title, game.slug]), [['Next Week Freebie', 'next-week-freebie']]);
  });

  it('selects active/upcoming windows and excludes expired, discounted, and broken entries', () => {
    const feed = parseFeed(fixture('feed.json'), new Date('2026-12-18T00:00:00.000Z'));
    assert.deepEqual(feed.active.map((game) => [game.title, game.slug, game.unresolved]), [
      ['Mystery Game', 'winter-reveal-game', true],
      ['Mystery Game Unrevealed', '', true],
      ['Weekly Freebie', 'weekly-freebie', false],
      ['Multi Group Freebie', 'multi-group-slug', false]
    ]);
    assert.deepEqual(feed.upcoming.map((game) => game.title), ['Next Week Freebie']);
    const multi = feed.active.find((game) => game.title === 'Multi Group Freebie');
    assert.ok(multi);
    assert.equal(multi.start, '2026-12-16T00:00:00.000Z');
    assert.equal(multi.end, '2026-12-23T00:00:00.000Z');
  });

  it('throws when the feed payload is missing elements', () => {
    assert.throws(() => parseFeed({ data: { Catalog: { searchStore: {} } } } as unknown as StoreResponse, new Date()), /missing Catalog\.searchStore\.elements array/);
    assert.throws(() => parseFeed({} as unknown as StoreResponse, new Date()), /missing Catalog\.searchStore\.elements array/);
  });
});

describe('parseSales', () => {
  it('parses free sales offers and filters offer types, prices, slugs, and expired rules', () => {
    const now = new Date('2026-12-18T00:00:00.000Z');
    const games = parseSales(offersOf('sales.json'), now);
    assert.deepEqual(games.map((game) => game.title), [
      'Weekly Freebie',
      'Free Bundle',
      'Timeless Freebie',
      'Enddate Only Freebie'
    ]);
    const weekly = games[0];
    assert.ok(weekly);
    assert.equal(weekly.source, 'sales');
    assert.equal(weekly.slug, 'weekly-freebie');
    assert.equal(weekly.start, '2026-12-17T00:00:00.000Z');
    assert.equal(weekly.end, '2026-12-24T00:00:00.000Z');
    assert.equal(weekly.originalPrice, 1999);
    assert.equal(weekly.discountPrice, 0);
    assert.equal(weekly.currencyCode, 'USD');
    assert.equal(weekly.isCodeRedemptionOnly, false);
    assert.deepEqual(weekly.catalogItemIds, []);
    const bundle = games[1];
    assert.ok(bundle);
    assert.equal(bundle.offerType, 'BUNDLE');
    assert.equal(bundle.end, '2026-12-30T00:00:00.000Z');
    const timeless = games[2];
    assert.ok(timeless);
    assert.equal(timeless.start, '2026-12-18T00:00:00.000Z');
    assert.equal(timeless.end, '');
    const enddate = games[3];
    assert.ok(enddate);
    assert.equal(enddate.start, '2026-12-18T00:00:00.000Z');
    assert.equal(enddate.end, '2026-12-30T00:00:00.000Z');
  });

  it('prefers a free rule and picks the earliest ending free window', () => {
    const now = new Date('2026-12-18T00:00:00.000Z');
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
              { startDate: '2026-12-17T00:00:00.000Z', endDate: '2026-12-30T00:00:00.000Z', discountSetting: { discountPercentage: 0 } },
              { startDate: '2026-12-17T00:00:00.000Z', endDate: '2026-12-20T00:00:00.000Z', discountSetting: { discountPercentage: 0 } }
            ]
          }
        ]
      }
    } as StoreOffer;
    const games = parseSales([offer], now);
    assert.equal(games.length, 1);
    assert.equal(games[0]?.start, '2026-12-17T00:00:00.000Z');
    assert.equal(games[0]?.end, '2026-12-20T00:00:00.000Z');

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
    assert.deepEqual(parseSales([expired], now), []);
  });
});

describe('mergeGames', () => {
  it('merges feed and sales results, appends unmatched sales, and keeps upcoming feed entries', () => {
    const now = new Date('2026-12-18T00:00:00.000Z');
    const feed = parseFeed(fixture('feed.json'), now);
    const sales = parseSales(offersOf('sales.json'), now);
    const merged = mergeGames(feed.active, feed.upcoming, sales);
    assert.deepEqual(merged.active.map((game) => game.title), [
      'Mystery Game',
      'Mystery Game Unrevealed',
      'Weekly Freebie',
      'Multi Group Freebie',
      'Free Bundle',
      'Timeless Freebie',
      'Enddate Only Freebie'
    ]);
    assert.deepEqual(merged.upcoming.map((game) => game.title), ['Next Week Freebie']);
    const weekly = merged.active.find((game) => game.title === 'Weekly Freebie');
    assert.ok(weekly);
    assert.equal(weekly.slug, 'weekly-freebie');
    assert.equal(weekly.source, 'sales');
    assert.equal(weekly.start, '2026-12-17T00:00:00.000Z');
    assert.equal(weekly.end, '2026-12-24T00:00:00.000Z');
    assert.equal(weekly.unresolved, false);
    const unrevealed = merged.active.find((game) => game.title === 'Mystery Game Unrevealed');
    assert.ok(unrevealed);
    assert.equal(unrevealed.unresolved, true);
    assert.equal(unrevealed.slug, '');
  });

  it('replaces a placeholder feed game with the matching real sales offer', () => {
    const placeholder = makeGame({
      title: 'Mystery Game',
      slug: 'mystery-slug',
      namespace: 'placeholder-ns',
      offerId: 'placeholder-offer',
      start: '2026-12-17T00:00:00.000Z',
      end: '',
      unresolved: true
    });
    const real = makeGame({
      title: 'Real Game',
      slug: 'mystery-slug',
      namespace: 'real-ns',
      offerId: 'real-offer',
      source: 'sales',
      start: '2026-12-18T00:00:00.000Z',
      end: '2026-12-25T00:00:00.000Z'
    });
    const { active } = mergeGames([placeholder], [], [real]);
    assert.equal(active.length, 1);
    const game = active[0];
    assert.ok(game);
    assert.equal(game.title, 'Real Game');
    assert.equal(game.namespace, 'real-ns');
    assert.equal(game.offerId, 'real-offer');
    assert.equal(game.slug, 'mystery-slug');
    assert.equal(game.start, '2026-12-18T00:00:00.000Z');
    assert.equal(game.end, '2026-12-25T00:00:00.000Z');
    assert.equal(game.unresolved, false);
  });

  it('lets a resolved feed game take precedence over a matching sales offer', () => {
    const feedGame = makeGame({
      title: 'Feed Title',
      slug: 'same-slug',
      namespace: 'feed-ns',
      offerId: 'feed-offer',
      start: '2026-12-17T00:00:00.000Z',
      end: '2026-12-24T00:00:00.000Z'
    });
    const saleGame = makeGame({
      title: 'Sales Title',
      slug: 'same-slug',
      namespace: 'sales-ns',
      offerId: 'sales-offer',
      source: 'sales',
      start: '2026-12-16T00:00:00.000Z',
      end: '2026-12-30T00:00:00.000Z'
    });
    const { active } = mergeGames([feedGame], [], [saleGame]);
    assert.equal(active.length, 1);
    const game = active[0];
    assert.ok(game);
    assert.equal(game.title, 'Feed Title');
    assert.equal(game.slug, 'same-slug');
    assert.equal(game.source, 'sales');
    assert.equal(game.namespace, 'sales-ns');
    assert.equal(game.start, '2026-12-17T00:00:00.000Z');
    assert.equal(game.end, '2026-12-30T00:00:00.000Z');
    assert.equal(game.unresolved, false);
  });

  it('keeps unmatched unresolved placeholders flagged and appends unmatched sales', () => {
    const placeholder = makeGame({ title: 'Mystery', slug: '', namespace: 'placeholder-ns', offerId: 'placeholder-offer', unresolved: true });
    const extra = makeGame({ title: 'Extra', slug: 'extra', namespace: 'extra-ns', offerId: 'extra-offer', source: 'sales' });
    const { active } = mergeGames([placeholder], [], [extra]);
    assert.deepEqual(active.map((game) => [game.title, Boolean(game.unresolved)]), [
      ['Mystery', true],
      ['Extra', false]
    ]);
  });

  it('dedupes games by offerId across feed and sales and by slug/title within lists', () => {
    const feedGame = makeGame({ title: 'Feed Copy', slug: 'feed-slug', namespace: 'same-ns', offerId: 'same-offer' });
    const saleGame = makeGame({ title: 'Sales Copy', slug: 'sales-slug', namespace: 'same-ns', offerId: 'same-offer', source: 'sales' });
    const merged = mergeGames([feedGame], [], [saleGame]);
    assert.equal(merged.active.length, 1);
    assert.equal(merged.active[0]?.title, 'Feed Copy');

    const upcoming = mergeGames(
      [],
      [
        makeGame({ title: 'Future', slug: 'future' }),
        makeGame({ title: 'Future', slug: 'future-other' })
      ],
      []
    );
    assert.equal(upcoming.upcoming.length, 1);
    assert.deepEqual(mergeGames([], [], [feedGame]).active.map((game) => game.title), ['Feed Copy']);
  });
});
