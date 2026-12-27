import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createEpicClient } from '../src/epic/api.ts';
import { HttpError } from '../src/errors.ts';
import type { Entitlement, StoreResponse } from '../src/types.ts';
import { makeGame, startServer } from './helpers.ts';

const loadFixture = async <T>(name: string): Promise<T> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8')) as T;

const feedFixture = await loadFixture<StoreResponse>('feed.json');
const salesFixture = await loadFixture<StoreResponse>('sales.json');

const sendJson = (response: ServerResponse, status: number, payload: unknown): void => {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(payload));
};

const endpointsFor = (url: string) => ({
  freeGamesUrl: `${url}/freeGamesPromotions`,
  storeGraphqlUrl: `${url}/graphql`,
  catalogBase: url,
  entitlementBase: url,
  purchaseBase: url,
  eulaBase: url,
  apiUserAgent: 'test-api-ua',
  storeUserAgent: 'test-store-ua',
  retryDelays: []
});

const makeEntitlement = (id: string): Entitlement => ({
  id,
  namespace: 'weekly-ns',
  catalogItemId: `cat-${id}`,
  status: 'ACTIVE',
  entitlementName: 'Weekly Freebie'
});

describe('discoverFreeGames', () => {
  it('merges feed and GraphQL sales offers', async () => {
    const server = await startServer((request, response) => {
      if (request.url.startsWith('/freeGamesPromotions')) {
        sendJson(response, 200, feedFixture);
        return;
      }

      if (request.method === 'POST' && request.url === '/graphql') {
        sendJson(response, 200, salesFixture);
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      const discovery = await client.discoverFreeGames({ country: 'US', locale: 'en-US' });
      assert.deepEqual(discovery.errors, []);
      assert.deepEqual(discovery.active.map((game) => game.title), [
        'Monument Valley 3',
        'Weekly Freebie',
        'Multi Group Freebie',
        'Free Bundle',
        'Timeless Freebie',
        'Enddate Only Freebie'
      ]);
      assert.deepEqual(discovery.upcoming.map((game) => game.title), [
        'Mystery Game 13 - Holiday Sale 2026',
        'Next Week Freebie'
      ]);

      const feedRequest = server.requests.find((request) => request.url.startsWith('/freeGamesPromotions'));
      assert.ok(feedRequest);
      assert.equal(feedRequest.headers['user-agent'], 'test-store-ua');
      assert.match(feedRequest.url, /country=US/);
      assert.match(feedRequest.url, /allowCountries=US/);
      assert.match(feedRequest.url, /locale=en-US/);

      const graphqlRequest = server.requests.find((request) => request.url === '/graphql');
      assert.ok(graphqlRequest);
      assert.equal(graphqlRequest.headers['user-agent'], 'test-store-ua');
      const graphqlBody = JSON.parse(graphqlRequest.body) as { operationName?: string; variables?: { start?: number; country?: string; locale?: string } };
      assert.equal(graphqlBody.operationName, 'searchStoreQuery');
      assert.deepEqual(graphqlBody.variables, { start: 0, country: 'US', locale: 'en-US', allowCountries: 'US' });
    } finally {
      await server.close();
    }
  });

  it('discovers arbitrary titles and future offer types without fixture assumptions', async () => {
    const feed = {
      data: {
        Catalog: {
          searchStore: {
            elements: [
              {
                id: 'feed-offer',
                namespace: 'feed-ns',
                title: 'Juego Gratis',
                offerType: 'BASE_GAME',
                isCodeRedemptionOnly: false,
                productSlug: 'juego-gratis/home',
                price: { totalPrice: { originalPrice: 999, discountPrice: 0, currencyCode: 'USD' } },
                promotions: {
                  promotionalOffers: [
                    {
                      promotionalOffers: [
                        {
                          startDate: '2026-12-27T00:00:00.000Z',
                          endDate: '2030-01-01T00:00:00.000Z',
                          discountSetting: { discountType: 'PERCENTAGE', discountPercentage: 0 }
                        }
                      ]
                    }
                  ]
                }
              }
            ]
          }
        }
      }
    };
    const sales = {
      data: {
        Catalog: {
          searchStore: {
            elements: [
              {
                id: 'sales-offer',
                namespace: 'sales-ns',
                title: 'Jeu Gratuit',
                offerType: 'FUTURE_TYPE',
                isCodeRedemptionOnly: false,
                productSlug: 'jeu-gratuit/home',
                price: {
                  totalPrice: { originalPrice: 1499, discountPrice: 0, discount: 1499, voucherDiscount: 0, currencyCode: 'USD' },
                  lineOffers: [
                    {
                      appliedRules: [
                        {
                          startDate: '2026-12-27T00:00:00.000Z',
                          endDate: '2030-01-01T00:00:00.000Z',
                          discountSetting: { discountType: 'PERCENTAGE', discountPercentage: 0 }
                        }
                      ]
                    }
                  ]
                }
              }
            ],
            paging: { count: 40, total: 1 }
          }
        }
      }
    };
    const server = await startServer((request, response) => {
      if (request.url.startsWith('/freeGamesPromotions')) {
        sendJson(response, 200, feed);
        return;
      }

      if (request.method === 'POST' && request.url === '/graphql') {
        sendJson(response, 200, sales);
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      const discovery = await client.discoverFreeGames({ country: 'ES', locale: 'es-ES' });
      assert.deepEqual(discovery.errors, []);
      assert.deepEqual(discovery.active.map((game) => [game.title, game.offerType, game.unresolved]), [
        ['Juego Gratis', 'BASE_GAME', false],
        ['Jeu Gratuit', 'FUTURE_TYPE', false]
      ]);
    } finally {
      await server.close();
    }
  });

  it('returns sales games and an error when the feed fails', async () => {
    const server = await startServer((request, response) => {
      if (request.url.startsWith('/freeGamesPromotions')) {
        sendJson(response, 500, { errorMessage: 'feed exploded' });
        return;
      }

      if (request.method === 'POST' && request.url === '/graphql') {
        sendJson(response, 200, salesFixture);
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      const discovery = await client.discoverFreeGames({ country: 'US', locale: 'en-US' });
      assert.equal(discovery.errors.length, 1);
      assert.match(discovery.errors[0] ?? '', /^Free games feed failed: Request failed \(HTTP 500\): feed exploded/);
      assert.ok(discovery.active.length > 0);
      assert.ok(discovery.active.every((game) => game.source === 'sales'));
      assert.equal(server.requests.some((request) => request.url.startsWith('/freeGamesPromotions')), true);
    } finally {
      await server.close();
    }
  });

  it('returns feed games and an error when the sales query fails', async () => {
    const server = await startServer((request, response) => {
      if (request.url.startsWith('/freeGamesPromotions')) {
        sendJson(response, 200, feedFixture);
        return;
      }

      if (request.method === 'POST' && request.url === '/graphql') {
        sendJson(response, 200, { errors: [{ message: 'sales query rejected' }] });
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      const discovery = await client.discoverFreeGames({ country: 'US', locale: 'en-US' });
      assert.equal(discovery.errors.length, 1);
      assert.match(discovery.errors[0] ?? '', /^Store sales query failed: Store GraphQL error: sales query rejected/);
      assert.deepEqual(discovery.active.map((game) => game.title), [
        'Monument Valley 3',
        'Weekly Freebie',
        'Multi Group Freebie'
      ]);
      assert.deepEqual(discovery.upcoming.map((game) => game.title), [
        'Mystery Game 13 - Holiday Sale 2026',
        'Next Week Freebie'
      ]);
    } finally {
      await server.close();
    }
  });

  it('rejects with a combined error when both sources fail', async () => {
    const server = await startServer((request, response) => {
      if (request.url.startsWith('/freeGamesPromotions')) {
        sendJson(response, 500, { errorMessage: 'feed down' });
        return;
      }

      if (request.method === 'POST' && request.url === '/graphql') {
        sendJson(response, 200, { errors: [{ message: 'sales down' }] });
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      await assert.rejects(
        client.discoverFreeGames({ country: 'US', locale: 'en-US' }),
        /Free games discovery failed: Free games feed failed: Request failed \(HTTP 500\): feed down; Store sales query failed: Store GraphQL error: sales down/
      );
    } finally {
      await server.close();
    }
  });
});

describe('verifyOfferPrice', () => {
  it('maps catalog offer price and redemption flags', async () => {
    const server = await startServer((request, response) => {
      if (request.method === 'POST' && request.url === '/graphql') {
        sendJson(response, 200, {
          data: {
            Catalog: {
              catalogOffer: {
                id: 'weekly-offer',
                title: 'Weekly Freebie',
                offerType: 'BASE_GAME',
                isCodeRedemptionOnly: false,
                price: { totalPrice: { originalPrice: 1999, discountPrice: 0, currencyCode: 'USD' } }
              }
            }
          }
        });
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      const price = await client.verifyOfferPrice('weekly-ns', 'weekly-offer', 'US');
      assert.deepEqual(price, {
        id: 'weekly-offer',
        title: 'Weekly Freebie',
        offerType: 'BASE_GAME',
        isCodeRedemptionOnly: false,
        originalPrice: 1999,
        discountPrice: 0,
        currencyCode: 'USD'
      });

      const graphqlRequest = server.requests[0];
      assert.ok(graphqlRequest);
      assert.equal(graphqlRequest.headers['user-agent'], 'test-store-ua');
      const body = JSON.parse(graphqlRequest.body) as { operationName?: string; variables?: Record<string, unknown> };
      assert.equal(body.operationName, 'catalogOfferQuery');
      assert.deepEqual(body.variables, { namespace: 'weekly-ns', id: 'weekly-offer', country: 'US' });
    } finally {
      await server.close();
    }
  });
});

describe('fetchCatalogItems', () => {
  it('returns namespace item ids from the bulk offers endpoint', async () => {
    const server = await startServer((request, response) => {
      if (request.url.startsWith('/catalog/api/shared/namespace/weekly-ns/bulk/offers')) {
        sendJson(response, 200, {
          'weekly-offer': {
            id: 'weekly-offer',
            items: [
              { id: 'cat-1', namespace: 'weekly-ns' },
              { id: 'cat-foreign', namespace: 'other-ns' },
              { id: 'cat-nsless' }
            ]
          }
        });
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      const ids = await client.fetchCatalogItems('token', 'weekly-ns', 'weekly-offer', 'US', 'en-US');
      assert.deepEqual(ids, ['cat-1', 'cat-nsless']);
      const bulkRequest = server.requests[0];
      assert.ok(bulkRequest);
      assert.equal(bulkRequest.headers.authorization, 'Bearer token');
      assert.equal(bulkRequest.headers['user-agent'], 'test-api-ua');
      assert.match(bulkRequest.url, /[?&]id=weekly-offer/);
      assert.match(bulkRequest.url, /country=US/);
      assert.match(bulkRequest.url, /locale=en-US/);
      assert.equal(server.requests.length, 1);
    } finally {
      await server.close();
    }
  });

  it('rejects when the bulk endpoint fails', async () => {
    const server = await startServer((request, response) => {
      if (request.url.startsWith('/catalog/api/shared/namespace/weekly-ns/bulk/offers')) {
        sendJson(response, 401, { errorMessage: 'primary unauthorized' });
        return;
      }

      sendJson(response, 404, { errorMessage: 'unexpected request' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      await assert.rejects(
        client.fetchCatalogItems('token', 'weekly-ns', 'weekly-offer', 'US', 'en-US'),
        (error: unknown) =>
          error instanceof HttpError && error.status === 401 && error.message.includes('primary unauthorized')
      );
      assert.equal(server.requests.length, 1);
    } finally {
      await server.close();
    }
  });
});

describe('fetchEntitlements', () => {
  it('returns a single page and sends auth and paging parameters', async () => {
    const server = await startServer((request, response) => {
      if (request.url.startsWith('/entitlement/api/account/acct-1/entitlements')) {
        sendJson(response, 200, [makeEntitlement('one')]);
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient({ ...endpointsFor(server.url), entitlementPageSize: 2 });
      const entitlements = await client.fetchEntitlements('token', 'acct-1');
      assert.deepEqual(entitlements.map((entitlement) => entitlement.id), ['one']);
      assert.equal(server.requests.length, 1);
      const request = server.requests[0];
      assert.ok(request);
      assert.equal(request.headers.authorization, 'Bearer token');
      assert.equal(request.headers['user-agent'], 'test-api-ua');
      assert.match(request.url, /start=0/);
      assert.match(request.url, /count=2/);
    } finally {
      await server.close();
    }
  });

  it('paginates until a short page is returned', async () => {
    const server = await startServer((request, response) => {
      if (request.url.startsWith('/entitlement/api/account/acct-1/entitlements')) {
        const url = new URL(request.url, 'http://localhost');
        const start = Number(url.searchParams.get('start'));
        if (start === 0) {
          sendJson(response, 200, [makeEntitlement('one'), makeEntitlement('two')]);
          return;
        }

        sendJson(response, 200, [makeEntitlement('three')]);
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient({ ...endpointsFor(server.url), entitlementPageSize: 2 });
      const entitlements = await client.fetchEntitlements('token', 'acct-1');
      assert.deepEqual(entitlements.map((entitlement) => entitlement.id), ['one', 'two', 'three']);
      const entitlementRequests = server.requests.filter((request) => request.url.startsWith('/entitlement/api/account/acct-1/entitlements'));
      assert.equal(entitlementRequests.length, 2);
      assert.match(entitlementRequests[0]?.url ?? '', /start=0/);
      assert.match(entitlementRequests[1]?.url ?? '', /start=2/);
    } finally {
      await server.close();
    }
  });
});

describe('ensureStoreEula', () => {
  it('returns false without accepting when nothing is pending', async () => {
    const server = await startServer((request, response) => {
      if (request.method === 'GET' && request.url.startsWith('/eulatracking/api/public/agreements/egstore/account/acct-1')) {
        response.writeHead(204);
        response.end();
        return;
      }

      sendJson(response, 404, { error: 'unexpected request' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      assert.equal(await client.ensureStoreEula('token', 'acct-1', 'en-US'), false);
      assert.equal(server.requests.length, 1);
      const lookup = server.requests[0];
      assert.ok(lookup);
      assert.equal(lookup.headers.authorization, 'Bearer token');
      assert.equal(lookup.headers['user-agent'], 'test-api-ua');
      assert.equal(lookup.url, '/eulatracking/api/public/agreements/egstore/account/acct-1?locale=en-US');
      assert.equal(server.requests.some((request) => request.method === 'POST'), false);
    } finally {
      await server.close();
    }
  });

  it('accepts a pending agreement and returns true on success', async () => {
    const server = await startServer((request, response) => {
      if (request.method === 'GET' && request.url.startsWith('/eulatracking/api/public/agreements/egstore/account/acct-1')) {
        sendJson(response, 200, { key: 'egstore', version: 3, title: 'Test EULA' });
        return;
      }

      if (request.method === 'POST' && request.url.startsWith('/eulatracking/api/public/agreements/egstore/version/3/account/acct-1/accept')) {
        response.writeHead(204);
        response.end();
        return;
      }

      sendJson(response, 404, { error: 'unexpected request' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      assert.equal(await client.ensureStoreEula('token', 'acct-1', 'en-US'), true);
      assert.equal(server.requests.length, 2);
      const lookup = server.requests.find((request) => request.method === 'GET');
      assert.ok(lookup);
      assert.match(lookup.url, /\?locale=en-US$/);

      const accept = server.requests.find((request) => request.method === 'POST');
      assert.ok(accept);
      assert.equal(accept.url, '/eulatracking/api/public/agreements/egstore/version/3/account/acct-1/accept?locale=en-US');
      assert.equal(accept.headers.authorization, 'Bearer token');
      assert.equal(accept.headers['user-agent'], 'test-api-ua');
      assert.equal(accept.body, '');
    } finally {
      await server.close();
    }
  });

  it('throws on lookup or accept failures', async () => {
    const server = await startServer((request, response) => {
      if (request.method === 'GET' && request.url.startsWith('/eulatracking/api/public/agreements/egstore/account/acct-404')) {
        sendJson(response, 404, { errorMessage: 'not found' });
        return;
      }

      if (request.method === 'GET' && request.url.startsWith('/eulatracking/api/public/agreements/egstore/account/acct-500')) {
        sendJson(response, 200, { version: 2 });
        return;
      }

      if (request.method === 'POST') {
        sendJson(response, 500, { errorMessage: 'accept failed' });
        return;
      }

      sendJson(response, 404, { error: 'unexpected request' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      await assert.rejects(
        client.ensureStoreEula('token', 'acct-404', 'en-US'),
        (error: unknown) => error instanceof HttpError && error.status === 404 && /EULA lookup/.test(error.message)
      );
      await assert.rejects(
        client.ensureStoreEula('token', 'acct-500', 'en-US'),
        (error: unknown) => error instanceof HttpError && error.status === 500 && /EULA accept/.test(error.message)
      );
      assert.equal(server.requests.filter((request) => request.method === 'GET').length, 2);
      assert.equal(server.requests.filter((request) => request.method === 'POST').length, 1);
    } finally {
      await server.close();
    }
  });

  it('throws on empty and malformed pending responses without accepting', async () => {
    const server = await startServer((request, response) => {
      if (request.url.includes('/account/acct-empty')) {
        response.writeHead(200);
        response.end();
        return;
      }

      if (request.url.includes('/account/acct-bad')) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end('not-json');
        return;
      }

      if (request.url.includes('/account/acct-noversion')) {
        sendJson(response, 200, { key: 'egstore' });
        return;
      }

      sendJson(response, 404, { error: 'unexpected request' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      assert.equal(await client.ensureStoreEula('token', 'acct-empty', 'en-US'), false);
      await assert.rejects(client.ensureStoreEula('token', 'acct-bad', 'en-US'), /invalid JSON/);
      await assert.rejects(client.ensureStoreEula('token', 'acct-noversion', 'en-US'), /missing agreement version/);
      assert.equal(server.requests.some((request) => request.method === 'POST'), false);
    } finally {
      await server.close();
    }
  });
});

describe('quickPurchase', () => {
  it('posts the purchase payload and maps success and error responses', async () => {
    let call = 0;
    const server = await startServer((request, response) => {
      if (request.method === 'POST' && request.url === '/api/identities/acct-1/quickPurchase') {
        call += 1;
        if (call === 1) {
          sendJson(response, 200, {
            quickPurchaseStatus: 'CHECKOUT',
            reasonCode: 'EULA',
            purchaseResponse: { orderId: 'order-1' },
            errorMessage: 'message-1'
          });
          return;
        }

        if (call === 2) {
          sendJson(response, 200, {
            quickPurchaseStatus: 'FAILED',
            orderId: 'order-2',
            message: 'fallback message'
          });
          return;
        }

        sendJson(response, 403, {
          errorCode: 'errors.com.epicgames.purchase.purchase.captcha.decline',
          errorMessage: 'captcha required'
        });
        return;
      }

      sendJson(response, 404, { error: 'not found' });
    });
    try {
      const client = createEpicClient(endpointsFor(server.url));
      const first = await client.quickPurchase('token', 'acct-1', makeGame());
      assert.deepEqual(first, {
        quickPurchaseStatus: 'CHECKOUT',
        reasonCode: 'EULA',
        orderId: 'order-1',
        errorMessage: 'message-1'
      });

      const firstRequest = server.requests[0];
      assert.ok(firstRequest);
      assert.equal(firstRequest.method, 'POST');
      assert.equal(firstRequest.url, '/api/identities/acct-1/quickPurchase');
      assert.equal(firstRequest.headers.authorization, 'Bearer token');
      assert.equal(firstRequest.headers['user-agent'], 'test-api-ua');
      assert.equal(firstRequest.headers['content-type'], 'application/json');
      const body = JSON.parse(firstRequest.body) as Record<string, unknown>;
      assert.deepEqual(Object.keys(body).sort(), ['lineOffers', 'salesChannel']);
      assert.equal(body.salesChannel, process.platform === 'linux' ? 'Linux-Store-EGSLauncherV2' : 'Windows-Store-EGSLauncherV2');
      assert.deepEqual(body.lineOffers, [{ offerId: 'weekly-offer', quantity: 1, namespace: 'weekly-ns' }]);
      assert.equal('entitlementSource' in body, false);

      const second = await client.quickPurchase('token', 'acct-1', makeGame());
      assert.deepEqual(second, {
        quickPurchaseStatus: 'FAILED',
        reasonCode: '',
        orderId: 'order-2',
        errorMessage: 'fallback message'
      });

      await assert.rejects(
        client.quickPurchase('token', 'acct-1', makeGame()),
        (error: unknown) =>
          error instanceof HttpError &&
          error.status === 403 &&
          error.code === 'errors.com.epicgames.purchase.purchase.captcha.decline' &&
          error.message.includes('captcha required')
      );
    } finally {
      await server.close();
    }
  });
});
