import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { SessionHandle } from '../src/accounts.ts';
import { evaluateGame, purchaseGame } from '../src/checks.ts';
import { runAccount } from '../src/claim.ts';
import { AuthExpiredError } from '../src/epic/auth.ts';
import { inspect } from '../src/inspect.ts';
import type { Accounts, Entitlement, EpicClient, OfferPrice } from '../src/types.ts';
import { makeConfig, makeGame, makeLogger, makeSession, useTempDataDir } from './helpers.ts';

const ACCOUNT_ID = 'acct-123456';
const LABEL = 'Player (***123456)';

const makeHandle = (overrides: Partial<SessionHandle> = {}): SessionHandle => ({
  label: LABEL,
  country: 'US',
  locale: 'en-US',
  ensureFresh: async () => false,
  refresh: async () => false,
  withTokenRetry: async (action) => action('access-token'),
  ...overrides
});

const makeEntitlement = (overrides: Partial<Entitlement> = {}): Entitlement => ({
  id: 'ent-1',
  namespace: 'weekly-ns',
  catalogItemId: 'cat-1',
  status: 'ACTIVE',
  entitlementName: 'Game',
  ...overrides
});

const basePrice: OfferPrice = {
  id: 'weekly-offer',
  title: 'Game',
  offerType: 'BASE_GAME',
  isCodeRedemptionOnly: false,
  originalPrice: 1999,
  discountPrice: 0,
  currencyCode: 'USD'
};

const makeClient = (overrides: Partial<EpicClient> = {}): EpicClient => ({
  discoverFreeGames: async () => ({ active: [], upcoming: [], errors: [] }),
  fetchCatalogItems: async () => ['cat-1'],
  verifyOfferPrice: async () => basePrice,
  fetchEntitlements: async () => [],
  quickPurchase: async () => ({ quickPurchaseStatus: 'SUCCESS', reasonCode: '', orderId: 'order-1' }),
  ...overrides
});

const makeAccounts = (): Accounts => ({ [ACCOUNT_ID]: makeSession() });

describe('game evaluation', () => {
  it('resolves ownership through catalog item ids without mutating the game', async () => {
    const game = makeGame();
    const check = await evaluateGame(makeHandle(), [makeEntitlement()], game, 'US', 'en-US', { client: makeClient() });
    assert.deepEqual(check, {
      catalogError: '',
      catalogItemIds: ['cat-1'],
      owned: true,
      codeOnly: false,
      priceRejection: null
    });
    assert.deepEqual(game.catalogItemIds, []);

    const inactive = await evaluateGame(
      makeHandle(),
      [makeEntitlement({ status: 'INACTIVE' })],
      game,
      'US',
      'en-US',
      { client: makeClient() }
    );
    assert.equal(inactive.owned, false);

    const codeOnly = await evaluateGame(makeHandle(), [], makeGame({ isCodeRedemptionOnly: true }), 'US', 'en-US', {
      client: makeClient()
    });
    assert.equal(codeOnly.codeOnly, true);
  });

  it('rejects non-free offers through the price guard', async () => {
    const cases: { name: string; price: Partial<OfferPrice>; expected: string }[] = [
      { name: 'non-zero discount price', price: { discountPrice: 100 }, expected: '100 USD (BASE_GAME)' },
      { name: 'code redemption only', price: { isCodeRedemptionOnly: true }, expected: '0 USD (BASE_GAME)' },
      { name: 'others offer type', price: { offerType: 'OTHERS' }, expected: '0 USD (OTHERS)' }
    ];
    for (const entry of cases) {
      const client = makeClient({ verifyOfferPrice: async () => ({ ...basePrice, ...entry.price }) });
      const check = await evaluateGame(makeHandle(), [], makeGame(), 'US', 'en-US', { client });
      assert.equal(check.priceRejection, entry.expected, entry.name);
    }
  });

  it('records catalog failures and empty catalog item lists', async () => {
    const failing = makeClient({
      fetchCatalogItems: async () => {
        throw new Error('catalog down');
      }
    });
    const failedCheck = await evaluateGame(makeHandle(), [], makeGame(), 'US', 'en-US', { client: failing });
    assert.deepEqual(failedCheck, {
      catalogError: 'catalog down',
      catalogItemIds: [],
      owned: false,
      codeOnly: false,
      priceRejection: null
    });

    const empty = makeClient({ fetchCatalogItems: async () => [] });
    const emptyCheck = await evaluateGame(makeHandle(), [], makeGame(), 'US', 'en-US', { client: empty });
    assert.equal(emptyCheck.catalogError, 'no catalog items');
    assert.deepEqual(emptyCheck.catalogItemIds, []);
  });

  it('propagates auth-expired errors from catalog lookups', async () => {
    const expired = makeClient({
      fetchCatalogItems: async () => {
        throw new AuthExpiredError('expired');
      }
    });
    await assert.rejects(
      evaluateGame(makeHandle(), [], makeGame(), 'US', 'en-US', { client: expired }),
      (error: unknown) => error instanceof AuthExpiredError && error.message === 'expired'
    );
  });
});

describe('game purchase', () => {
  it('confirms claimed purchases from accepted statuses', async () => {
    const success = makeClient({
      quickPurchase: async () => ({ quickPurchaseStatus: 'SUCCESS', reasonCode: '', orderId: 'order-1' }),
      fetchEntitlements: async () => [makeEntitlement()]
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: success }), {
      outcome: 'claimed',
      orderId: 'order-1',
      detail: 'SUCCESS'
    });

    const limit = makeClient({
      quickPurchase: async () => ({ quickPurchaseStatus: 'REACHED_PURCHASE_LIMIT', reasonCode: '', orderId: 'order-2' }),
      fetchEntitlements: async () => [makeEntitlement()]
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: limit }), {
      outcome: 'claimed',
      orderId: 'order-2',
      detail: 'REACHED_PURCHASE_LIMIT'
    });
  });

  it('reports rejected statuses with reason details', async () => {
    const client = makeClient({
      quickPurchase: async () => ({ quickPurchaseStatus: 'FAILED', reasonCode: 'NOT_ELIGIBLE', orderId: 'order-3' })
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client }), {
      outcome: 'rejected',
      orderId: 'order-3',
      detail: 'FAILED (NOT_ELIGIBLE)'
    });
  });

  it('turns unexpected purchase failures into error outcomes', async () => {
    const client = makeClient({
      quickPurchase: async () => {
        throw new Error('purchase failed');
      }
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client }), {
      outcome: 'error',
      orderId: '',
      detail: 'purchase failed'
    });
  });

  it('propagates auth-expired purchase errors', async () => {
    const client = makeClient({
      quickPurchase: async () => {
        throw new AuthExpiredError('expired');
      }
    });
    await assert.rejects(
      purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client }),
      (error: unknown) => error instanceof AuthExpiredError && error.message === 'expired'
    );
  });
});

describe('account claim runs', () => {
  const temp = useTempDataDir('efc-claim-');

  it('claims a free game and notifies', async () => {
    const game = makeGame();
    let purchased = false;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [game], upcoming: [], errors: [] }),
      quickPurchase: async () => {
        purchased = true;
        return { quickPurchaseStatus: 'SUCCESS', reasonCode: '', orderId: 'order-1' };
      },
      fetchEntitlements: async () => (purchased ? [makeEntitlement()] : [])
    });
    const logger = makeLogger();
    const result = await runAccount(makeAccounts(), ACCOUNT_ID, makeConfig(), logger, { client });
    assert.deepEqual(result.claimed, ['Game']);
    assert.deepEqual(result.alreadyOwned, []);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.authExpired, false);
    assert.deepEqual(result.notifications, [`${LABEL} claimed 1 freebies: Game`]);
    assert.deepEqual(logger.infos, [
      `Found 1 unclaimed freebie(s) for ${LABEL}`,
      `${LABEL}: Successfully claimed Game (order-1)`
    ]);
    await assert.rejects(access(join(temp.path, 'accounts.json')), { code: 'ENOENT' });
  });

  it('skips games that are already owned', async () => {
    let purchaseCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [makeGame()], upcoming: [], errors: [] }),
      fetchEntitlements: async () => [makeEntitlement()],
      quickPurchase: async () => {
        purchaseCalls += 1;
        return { quickPurchaseStatus: 'SUCCESS', reasonCode: '', orderId: 'order-1' };
      }
    });
    const logger = makeLogger();
    const result = await runAccount(makeAccounts(), ACCOUNT_ID, makeConfig(), logger, { client });
    assert.deepEqual(result.alreadyOwned, ['Game']);
    assert.deepEqual(result.claimed, []);
    assert.equal(purchaseCalls, 0);
    assert.ok(logger.infos.includes(`${LABEL}: Game was already claimed for this account`));
  });

  it('skips unresolved placeholders and rejects non-free prices without purchasing', async () => {
    const placeholder = makeGame({ title: 'Placeholder', offerId: 'placeholder-offer', unresolved: true });
    const paid = makeGame({ title: 'Paid Game', offerId: 'paid-offer' });
    let catalogCalls = 0;
    let purchaseCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [placeholder, paid], upcoming: [], errors: [] }),
      fetchCatalogItems: async () => {
        catalogCalls += 1;
        return ['cat-1'];
      },
      verifyOfferPrice: async () => ({
        ...basePrice,
        id: 'paid-offer',
        title: 'Paid Game',
        discountPrice: 100
      }),
      quickPurchase: async () => {
        purchaseCalls += 1;
        return { quickPurchaseStatus: 'SUCCESS', reasonCode: '', orderId: 'order-1' };
      }
    });
    const logger = makeLogger();
    const result = await runAccount(makeAccounts(), ACCOUNT_ID, makeConfig(), logger, { client });
    assert.deepEqual(result.skipped, ['Placeholder']);
    assert.deepEqual(result.failed, ['Paid Game: price guard rejected']);
    assert.deepEqual(result.claimed, []);
    assert.equal(catalogCalls, 1);
    assert.equal(purchaseCalls, 0);
    assert.deepEqual(logger.warns, [
      `${LABEL}: Placeholder is an unresolved placeholder; skipping`,
      `${LABEL}: Failed to claim Paid Game (100 USD (BASE_GAME))`
    ]);
    assert.deepEqual(result.notifications, [`${LABEL} failed to claim 1: Paid Game: price guard rejected`]);
  });

  it('notifies when no freebies are active and skips account lookups', async () => {
    let entitlementCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [], upcoming: [], errors: [] }),
      fetchEntitlements: async () => {
        entitlementCalls += 1;
        return [];
      }
    });
    const logger = makeLogger();
    const result = await runAccount(
      makeAccounts(),
      ACCOUNT_ID,
      makeConfig({ notifyIfNoUnclaimedFreebies: true }),
      logger,
      { client }
    );
    assert.deepEqual(result.notifications, [`${LABEL} has no unclaimed freebies`]);
    assert.equal(entitlementCalls, 0);
    assert.deepEqual(logger.infos, [`Found 0 unclaimed freebie(s) for ${LABEL}`]);
  });

  it('reports auth expiry from discovery with a re-login warning', async () => {
    const client = makeClient({
      discoverFreeGames: async () => {
        throw new AuthExpiredError('expired');
      }
    });
    const logger = makeLogger();
    const result = await runAccount(makeAccounts(), ACCOUNT_ID, makeConfig(), logger, { client });
    assert.equal(result.authExpired, true);
    assert.equal(result.error, 'expired');
    assert.deepEqual(result.notifications, [`${LABEL} login expired; run --login`]);
    assert.deepEqual(logger.warns, [`Failed to login as ${LABEL} (login expired; run --login)`]);
  });
});

describe('inspect', () => {
  useTempDataDir('efc-inspect-');

  it('logs discovery and per-account ownership status', async () => {
    const upcoming = makeGame({ title: 'Next Game', offerId: 'next-offer', slug: 'next-game' });
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [makeGame()], upcoming: [upcoming], errors: [] }),
      fetchEntitlements: async () => [makeEntitlement()]
    });
    const logger = makeLogger();
    const result = await inspect(makeAccounts(), makeConfig(), logger, { client });
    assert.deepEqual(result, { authExpired: false, failed: false });
    assert.deepEqual(logger.infos, [
      'Found 1 active and 1 upcoming freebie(s) (US/en-US)',
      'Active: Game [game] 2026-12-17T00:00:00.000Z -> 2026-12-24T00:00:00.000Z (BASE_GAME weekly-ns/weekly-offer)',
      'Upcoming: Next Game [next-game] 2026-12-17T00:00:00.000Z -> 2026-12-24T00:00:00.000Z (BASE_GAME)',
      `${LABEL}: Game: owned; free (price guard ok)`
    ]);
  });

  it('logs unauthenticated discovery only when no accounts are stored', async () => {
    let entitlementCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [makeGame()], upcoming: [], errors: [] }),
      fetchEntitlements: async () => {
        entitlementCalls += 1;
        return [];
      }
    });
    const logger = makeLogger();
    const result = await inspect({}, makeConfig(), logger, { client });
    assert.deepEqual(result, { authExpired: false, failed: false });
    assert.equal(entitlementCalls, 0);
    assert.deepEqual(logger.infos, [
      'Found 1 active and 0 upcoming freebie(s) (US/en-US)',
      'Active: Game [game] 2026-12-17T00:00:00.000Z -> 2026-12-24T00:00:00.000Z (BASE_GAME weekly-ns/weekly-offer)',
      'No accounts configured; showing unauthenticated discovery only'
    ]);
  });

  it('marks failed discovery', async () => {
    const client = makeClient({
      discoverFreeGames: async () => {
        throw new Error('network down');
      }
    });
    const logger = makeLogger();
    const result = await inspect(makeAccounts(), makeConfig(), logger, { client });
    assert.deepEqual(result, { authExpired: false, failed: true });
    assert.deepEqual(logger.errors, ['Discovery failed for US/en-US: network down']);
  });
});
