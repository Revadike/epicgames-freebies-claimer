import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { SessionHandle } from '../src/accounts.ts';
import { evaluateGame, purchaseGame } from '../src/checks.ts';
import { runAccount, runAccounts } from '../src/claim.ts';
import { AuthExpiredError } from '../src/epic/auth.ts';
import { HttpError } from '../src/errors.ts';
import { inspect } from '../src/inspect.ts';
import type { Accounts, Entitlement, EpicClient, OfferPrice, QuickPurchaseResult } from '../src/types.ts';
import { makeConfig, makeGame, makeLogger, makeSession, useTempDataDir } from './helpers.ts';

const ACCOUNT_ID = 'acct-123456';
const LABEL = 'Player (***123456)';

const makeHandle = (overrides: Partial<SessionHandle> = {}): SessionHandle => ({
  label: LABEL,
  country: 'US',
  locale: 'en-US',
  ensureFresh: async () => {},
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

const purchaseResult = (overrides: Partial<QuickPurchaseResult> = {}): QuickPurchaseResult => ({
  quickPurchaseStatus: 'SUCCESS',
  reasonCode: '',
  orderId: 'order-1',
  errorMessage: '',
  ...overrides
});

const makeClient = (overrides: Partial<EpicClient> = {}): EpicClient => ({
  discoverFreeGames: async () => ({ active: [], upcoming: [], errors: [] }),
  fetchCatalogItems: async () => ['cat-1'],
  verifyOfferPrice: async () => basePrice,
  fetchEntitlements: async () => [],
  ensureStoreEula: async () => false,
  quickPurchase: async () => purchaseResult(),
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

  it('records catalog failures and rejects offers with no catalog items', async () => {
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
      quickPurchase: async () => purchaseResult({ quickPurchaseStatus: 'SUCCESS', orderId: 'order-1' }),
      fetchEntitlements: async () => [makeEntitlement()]
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: success }), {
      outcome: 'claimed',
      orderId: 'order-1',
      detail: 'SUCCESS'
    });

    const limit = makeClient({
      quickPurchase: async () => purchaseResult({ quickPurchaseStatus: 'REACHED_PURCHASE_LIMIT', orderId: 'order-2' }),
      fetchEntitlements: async () => [makeEntitlement()]
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: limit }), {
      outcome: 'claimed',
      orderId: 'order-2',
      detail: 'REACHED_PURCHASE_LIMIT'
    });
  });

  it('keeps polling when entitlement lookups fail transiently', async () => {
    let polls = 0;
    const client = makeClient({
      quickPurchase: async () => purchaseResult(),
      fetchEntitlements: async () => {
        polls += 1;
        if (polls <= 2) {
          throw new Error('entitlements unavailable');
        }

        return [makeEntitlement()];
      }
    });
    assert.deepEqual(
      await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client, pollIntervalMs: 0 }),
      { outcome: 'claimed', orderId: 'order-1', detail: 'SUCCESS' }
    );
    assert.equal(polls, 3);

    const alwaysFailing = makeClient({
      quickPurchase: async () => purchaseResult(),
      fetchEntitlements: async () => {
        throw new Error('entitlements down');
      }
    });
    assert.deepEqual(
      await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: alwaysFailing, pollIntervalMs: 0 }),
      {
        outcome: 'unconfirmed',
        orderId: 'order-1',
        detail: 'SUCCESS; entitlement poll failed (entitlements down)'
      }
    );
  });

  it('confirms claims when the entitlement matches the offer id with different catalog item ids', async () => {
    const client = makeClient({
      quickPurchase: async () => purchaseResult(),
      fetchEntitlements: async () => [makeEntitlement({ catalogItemId: 'weekly-offer' })]
    });
    assert.deepEqual(
      await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client, pollIntervalMs: 0 }),
      { outcome: 'claimed', orderId: 'order-1', detail: 'SUCCESS' }
    );
  });

  it('reports unconfirmed when the entitlement never appears', async () => {
    let polls = 0;
    const client = makeClient({
      quickPurchase: async () => purchaseResult(),
      fetchEntitlements: async () => {
        polls += 1;
        return [];
      }
    });
    assert.deepEqual(
      await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client, pollIntervalMs: 0 }),
      { outcome: 'unconfirmed', orderId: 'order-1', detail: 'SUCCESS' }
    );
    assert.equal(polls, 8);
  });

  it('reports checkout and rejected statuses without EULA lookups', async () => {
    const checkout = makeClient({
      quickPurchase: async () => purchaseResult({ quickPurchaseStatus: 'CHECKOUT', orderId: '' })
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: checkout }), {
      outcome: 'rejected',
      orderId: '',
      detail: 'CHECKOUT: checkout required'
    });

    const rejected = makeClient({
      quickPurchase: async () => purchaseResult({ quickPurchaseStatus: 'REJECTED', reasonCode: 'EULA_REQUIRED', orderId: '' })
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: rejected }), {
      outcome: 'rejected',
      orderId: '',
      detail: 'REJECTED; reason: EULA_REQUIRED'
    });
  });

  it('reports HTTP 429 rate limits with the retry delay', async () => {
    const limited = makeClient({
      quickPurchase: async () => {
        throw new HttpError('quickPurchase: Request failed (HTTP 429)', 429, '', '', { 'retry-after': '120' });
      }
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: limited }), {
      outcome: 'rejected',
      orderId: '',
      detail: 'rate limited (HTTP 429); retry in 120s'
    });
  });

  it('reports rejected statuses and unexpected purchase failures', async () => {
    const rejected = makeClient({
      quickPurchase: async () => purchaseResult({ quickPurchaseStatus: 'FAILED', reasonCode: 'NOT_ELIGIBLE', orderId: 'order-3' })
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: rejected }), {
      outcome: 'rejected',
      orderId: 'order-3',
      detail: 'FAILED (NOT_ELIGIBLE)'
    });

    const captchaFailed = makeClient({
      quickPurchase: async () => purchaseResult({
        quickPurchaseStatus: 'CAPTCHA_VERIFY_FAILED',
        reasonCode: 'CAPTCHA',
        orderId: '',
        errorMessage: 'captcha rejected'
      })
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: captchaFailed }), {
      outcome: 'rejected',
      orderId: '',
      detail: 'CAPTCHA_VERIFY_FAILED: captcha verification failed; reason: CAPTCHA; captcha rejected'
    });

    const failed = makeClient({
      quickPurchase: async () => {
        throw new Error('purchase failed');
      }
    });
    assert.deepEqual(await purchaseGame(makeHandle(), ACCOUNT_ID, makeGame(), ['cat-1'], { client: failed }), {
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
        return purchaseResult();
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
      `Found 1 active freebie(s) for ${LABEL}`,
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
        return purchaseResult();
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
        return purchaseResult();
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
    assert.deepEqual(logger.infos, [`Found 0 active freebie(s) for ${LABEL}`]);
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

  it('checks the store EULA once per account only when purchasing', async () => {
    const games = [
      makeGame({ title: 'Game 1', offerId: 'offer-1', slug: 'game-1' }),
      makeGame({ title: 'Game 2', offerId: 'offer-2', slug: 'game-2' })
    ];
    const owned = new Set<string>();
    let eulaCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: games, upcoming: [], errors: [] }),
      fetchCatalogItems: async (_token, _namespace, offerId) => [`cat-${offerId}`],
      fetchEntitlements: async (_token, accountId) => (owned.has(accountId) ? [makeEntitlement({ catalogItemId: 'offer-1' }), makeEntitlement({ id: 'ent-2', catalogItemId: 'offer-2' })] : []),
      ensureStoreEula: async () => {
        eulaCalls += 1;
        return true;
      },
      quickPurchase: async (_token, accountId) => {
        owned.add(accountId);
        return purchaseResult();
      }
    });
    const logger = makeLogger();
    const result = await runAccount(makeAccounts(), ACCOUNT_ID, makeConfig({ acceptEulas: true }), logger, { client });
    assert.deepEqual(result.claimed, ['Game 1', 'Game 2']);
    assert.equal(eulaCalls, 1);
    assert.equal(logger.infos.filter((line) => line.endsWith(': Store EULA accepted')).length, 1);
  });

  it('does not log EULA acceptance when nothing is pending', async () => {
    const game = makeGame();
    let purchased = false;
    let eulaCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [game], upcoming: [], errors: [] }),
      fetchEntitlements: async () => (purchased ? [makeEntitlement()] : []),
      ensureStoreEula: async () => {
        eulaCalls += 1;
        return false;
      },
      quickPurchase: async () => {
        purchased = true;
        return purchaseResult();
      }
    });
    const logger = makeLogger();
    const result = await runAccount(makeAccounts(), ACCOUNT_ID, makeConfig({ acceptEulas: true }), logger, { client });
    assert.deepEqual(result.claimed, ['Game']);
    assert.equal(eulaCalls, 1);
    assert.equal(logger.infos.some((line) => line.includes('Store EULA accepted')), false);
  });

  it('skips the store EULA check by default', async () => {
    const game = makeGame();
    let purchased = false;
    let eulaCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [game], upcoming: [], errors: [] }),
      fetchEntitlements: async () => (purchased ? [makeEntitlement()] : []),
      ensureStoreEula: async () => {
        eulaCalls += 1;
        return true;
      },
      quickPurchase: async () => {
        purchased = true;
        return purchaseResult();
      }
    });
    const logger = makeLogger();
    const result = await runAccount(makeAccounts(), ACCOUNT_ID, makeConfig(), logger, { client });
    assert.deepEqual(result.claimed, ['Game']);
    assert.equal(eulaCalls, 0);
  });

  it('warns and continues claiming when the store EULA check fails', async () => {
    const game = makeGame();
    let purchased = false;
    const accounts = makeAccounts();
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [game], upcoming: [], errors: [] }),
      fetchEntitlements: async () => (purchased ? [makeEntitlement()] : []),
      ensureStoreEula: async () => {
        throw new Error('eula service down');
      },
      quickPurchase: async () => {
        purchased = true;
        return purchaseResult();
      }
    });
    const logger = makeLogger();
    const result = await runAccount(accounts, ACCOUNT_ID, makeConfig({ acceptEulas: true }), logger, { client });
    assert.deepEqual(result.claimed, ['Game']);
    assert.deepEqual(result.failed, []);
    assert.ok(logger.warns.includes(`${LABEL}: Failed to check store EULA (eula service down)`));
  });

  it('reports auth expiry from the store EULA check', async () => {
    const accounts: Accounts = { [ACCOUNT_ID]: makeSession({ refreshToken: '' }) };
    let purchaseCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [makeGame()], upcoming: [], errors: [] }),
      fetchEntitlements: async () => [],
      ensureStoreEula: async () => {
        throw new AuthExpiredError('expired');
      },
      quickPurchase: async () => {
        purchaseCalls += 1;
        return purchaseResult();
      }
    });
    const logger = makeLogger();
    const result = await runAccount(accounts, ACCOUNT_ID, makeConfig({ acceptEulas: true }), logger, { client });
    assert.equal(result.authExpired, true);
    assert.equal(result.error, 'Refresh token is empty');
    assert.deepEqual(result.claimed, []);
    assert.equal(purchaseCalls, 0);
    assert.deepEqual(result.notifications, [`${LABEL} login expired; run --login`]);
  });

  it('runs each selected account through discovery and the store EULA check', async () => {
    const accounts: Accounts = {
      [ACCOUNT_ID]: makeSession({ displayName: 'First' }),
      'acct-654321': makeSession({ displayName: 'Second' })
    };
    const owned = new Set<string>();
    let discoveryCalls = 0;
    let eulaCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => {
        discoveryCalls += 1;
        return { active: [makeGame()], upcoming: [], errors: [] };
      },
      fetchEntitlements: async (_token, accountId) => (owned.has(accountId) ? [makeEntitlement()] : []),
      ensureStoreEula: async () => {
        eulaCalls += 1;
        return true;
      },
      quickPurchase: async (_token, accountId) => {
        owned.add(accountId);
        return purchaseResult();
      }
    });
    const logger = makeLogger();
    const results = await runAccounts(accounts, makeConfig({ acceptEulas: true }), logger, { client });
    assert.equal(results.length, 2);
    assert.equal(discoveryCalls, 2);
    assert.equal(eulaCalls, 2);
    assert.ok(results.every((result) => result.claimed.length === 1));
  });

  it('recognizes already-owned games by offer id without purchasing or checking the EULA', async () => {
    let purchaseCalls = 0;
    let eulaCalls = 0;
    const client = makeClient({
      discoverFreeGames: async () => ({ active: [makeGame()], upcoming: [], errors: [] }),
      fetchCatalogItems: async () => ['cat-1'],
      fetchEntitlements: async () => [makeEntitlement({ catalogItemId: 'weekly-offer' })],
      ensureStoreEula: async () => {
        eulaCalls += 1;
        return true;
      },
      quickPurchase: async () => {
        purchaseCalls += 1;
        return purchaseResult();
      }
    });
    const logger = makeLogger();
    const result = await runAccount(makeAccounts(), ACCOUNT_ID, makeConfig(), logger, { client });
    assert.deepEqual(result.alreadyOwned, ['Game']);
    assert.equal(purchaseCalls, 0);
    assert.equal(eulaCalls, 0);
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
    const result = await inspect(makeAccounts(), logger, { client });
    assert.deepEqual(result, { authExpired: false, failed: false });
    assert.deepEqual(logger.infos, [
      'Found 1 active and 1 upcoming freebie(s) (US/en-US)',
      'Active: Game [game] 2026-12-27T16:00:00.000Z -> 2026-12-28T16:00:00.000Z (BASE_GAME weekly-ns/weekly-offer)',
      'Upcoming: Next Game [next-game] 2026-12-27T16:00:00.000Z -> 2026-12-28T16:00:00.000Z (BASE_GAME)',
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
    const result = await inspect({}, logger, { client });
    assert.deepEqual(result, { authExpired: false, failed: false });
    assert.equal(entitlementCalls, 0);
    assert.deepEqual(logger.infos, [
      'Found 1 active and 0 upcoming freebie(s) (US/en-US)',
      'Active: Game [game] 2026-12-27T16:00:00.000Z -> 2026-12-28T16:00:00.000Z (BASE_GAME weekly-ns/weekly-offer)',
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
    const result = await inspect(makeAccounts(), logger, { client });
    assert.deepEqual(result, { authExpired: false, failed: true });
    assert.deepEqual(logger.errors, ['Discovery failed for US/en-US: network down']);
  });
});
