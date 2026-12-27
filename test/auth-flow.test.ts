import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { HttpError } from '../src/errors.ts';
import { AuthExpiredError, createAuth } from '../src/epic/auth.ts';
import { ALT_REDIRECT_URI, CLIENT_ID, CLIENT_SECRET } from '../src/epic/constants.ts';
import { makeSession, startServer } from './helpers.ts';

const DPOP_KEY = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const sendJson = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
};

const tokenBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  access_token: 'new-access',
  refresh_token: 'new-refresh',
  account_id: 'account-123',
  expires_in: 3600,
  ...overrides
});

const decodeBasic = (header: string | undefined): string =>
  Buffer.from((header ?? '').replace(/^Basic\s+/i, ''), 'base64').toString('utf8');

const dpopNonceOf = (header: string | undefined): string | undefined => {
  const payload = (header ?? '').split('.')[1];
  if (!payload) {
    return undefined;
  }

  return (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { nonce?: string }).nonce;
};

const endpointsFor = (base: string, retryDelays: number[] = []) => ({
  tokenUrl: `${base}/account/api/oauth/token`,
  exchangeUrl: `${base}/account/api/oauth/exchange`,
  accountBase: base,
  retryDelays
});

describe('auth flow with local endpoints', () => {
  it('runs the full login chain with matching Basic auth and profile fetch', async () => {
    const server = await startServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'POST' && url.pathname === '/account/api/oauth/token') {
        const params = new URLSearchParams(request.body);
        if (params.get('grant_type') === 'authorization_code') {
          sendJson(response, 200, {
            access_token: 'eas-access',
            refresh_token: 'eas-refresh',
            account_id: 'account-123',
            displayName: 'EAS Player',
            expires_in: 3600
          }, { 'DPoP-Nonce': 'login-nonce' });
          return;
        }

        sendJson(response, 200, {
          access_token: 'eg1-access',
          refresh_token: 'eg1-refresh',
          account_id: 'account-123',
          expires_in: 3600
        });
        return;
      }

      if (url.pathname === '/account/api/oauth/exchange') {
        sendJson(response, 200, { code: 'exchange-code', consumingClientId: url.searchParams.get('consumingClientId') });
        return;
      }

      if (url.pathname === '/account/api/public/account/account-123') {
        sendJson(response, 200, {
          displayName: 'Player',
          email: 'player@example.test',
          country: 'US',
          preferredLanguage: 'en-US'
        });
        return;
      }

      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end('{}');
    });

    try {
      const auth = createAuth(endpointsFor(server.url));
      const stdin = new PassThrough();
      const messages: string[] = [];
      const result = await auth.login({
        altLogin: true,
        stdin,
        timeoutMs: 2000,
        print: (message) => {
          messages.push(message);
          if (!message.startsWith('https://www.epicgames.com/id/login')) {
            return;
          }

          const authorize = new URL(message);
          const redirect = authorize.searchParams.get('redirect_uri') ?? '';
          const state = authorize.searchParams.get('state') ?? '';
          stdin.write(`${redirect}?code=login-code&state=${state}\n`);
        }
      });

      assert.equal(result.accountId, 'account-123');
      assert.equal(result.session.accessToken, 'eg1-access');
      assert.equal(result.session.refreshToken, 'eg1-refresh');
      assert.equal(result.session.email, 'player@example.test');
      assert.equal(result.session.displayName, 'Player');
      assert.equal(result.session.country, 'US');
      assert.equal(result.session.locale, 'en-US');
      assert.match(result.session.dpopPrivateKey, /BEGIN PRIVATE KEY/);
      assert.deepEqual(Object.keys(result.session).sort(), [
        'accessToken',
        'country',
        'displayName',
        'dpopPrivateKey',
        'email',
        'expiresAt',
        'locale',
        'refreshToken'
      ]);

      const expectedBasic = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`;
      const tokenRequests = server.requests.filter((request) => request.url === '/account/api/oauth/token');
      assert.equal(tokenRequests.length, 2);
      const [easRequest, eg1Request] = tokenRequests;
      assert.ok(easRequest && eg1Request);
      assert.equal(easRequest.headers.authorization, expectedBasic);
      assert.equal(eg1Request.headers.authorization, expectedBasic);
      assert.equal(easRequest.headers['x-epic-device-id'], undefined);
      assert.equal(dpopNonceOf(easRequest.headers.dpop as string | undefined), undefined);
      assert.equal(dpopNonceOf(eg1Request.headers.dpop as string | undefined), 'login-nonce');

      const easParams = new URLSearchParams(easRequest.body);
      assert.equal(easParams.get('grant_type'), 'authorization_code');
      assert.equal(easParams.get('token_type'), 'eas');
      assert.equal(easParams.get('code'), 'login-code');
      assert.equal(easParams.get('redirect_uri'), ALT_REDIRECT_URI);
      assert.ok(easParams.get('code_verifier'));
      const eg1Params = new URLSearchParams(eg1Request.body);
      assert.equal(eg1Params.get('grant_type'), 'exchange_code');
      assert.equal(eg1Params.get('token_type'), 'eg1');
      assert.equal(eg1Params.get('exchange_code'), 'exchange-code');

      const exchangeRequest = server.requests.find((request) => request.url.startsWith('/account/api/oauth/exchange'));
      assert.ok(exchangeRequest);
      assert.equal(new URL(exchangeRequest.url, 'http://127.0.0.1').searchParams.get('consumingClientId'), CLIENT_ID);
      assert.equal(exchangeRequest.headers.authorization, 'Bearer eas-access');
      const profileRequest = server.requests.find((request) => request.url === '/account/api/public/account/account-123');
      assert.ok(profileRequest);
      assert.equal(profileRequest.headers.authorization, 'Bearer eg1-access');
    } finally {
      await server.close();
    }
  });

  it('retries once with a DPoP nonce and does not reuse it across token requests', async () => {
    const plan = [
      { status: 400, body: { errorCode: 'use_dpop_nonce' }, headers: { 'DPoP-Nonce': 'nonce-1' } },
      { status: 200, body: tokenBody(), headers: { 'DPoP-Nonce': 'nonce-2' } },
      { status: 400, body: { error: 'invalid_dpop_proof' }, headers: {} },
      { status: 200, body: tokenBody(), headers: {} },
      { status: 200, body: tokenBody(), headers: {} }
    ];
    const server = await startServer((_request, response) => {
      const next = plan.shift();
      assert.ok(next);
      sendJson(response, next.status, next.body, next.headers);
    });

    try {
      const auth = createAuth(endpointsFor(server.url));
      const session = makeSession({ dpopPrivateKey: DPOP_KEY });
      const first = await auth.refresh(session);
      const second = await auth.refresh(first);
      await auth.refresh(second);

      assert.equal(server.requests.length, 5);
      assert.deepEqual(
        server.requests.map((request) => dpopNonceOf(request.headers.dpop as string | undefined)),
        [undefined, 'nonce-1', undefined, undefined, undefined]
      );
      assert.equal(server.requests.every((request) => request.headers['x-epic-device-id'] === undefined), true);
    } finally {
      await server.close();
    }
  });

  it('retries token 429 responses honoring Retry-After and retries 5xx responses', async () => {
    let calls = 0;
    const server = await startServer((_request, response) => {
      calls += 1;
      if (calls === 1) {
        sendJson(response, 429, { error: 'rate_limited' }, { 'Retry-After': '0' });
        return;
      }

      if (calls === 2) {
        sendJson(response, 503, { error: 'unavailable' });
        return;
      }

      sendJson(response, 200, tokenBody());
    });

    try {
      const auth = createAuth(endpointsFor(server.url, [10_000, 5]));
      const started = Date.now();
      const result = await auth.refresh(makeSession({ dpopPrivateKey: DPOP_KEY }));
      assert.equal(result.accessToken, 'new-access');
      assert.equal(server.requests.length, 3);
      assert.ok(Date.now() - started < 2000, 'Retry-After should override the configured delay');
    } finally {
      await server.close();
    }
  });

  it('retries a token request after a network failure', async () => {
    let calls = 0;
    const server = await startServer((_request, response) => {
      calls += 1;
      if (calls === 1) {
        response.destroy();
        return;
      }

      sendJson(response, 200, tokenBody());
    });

    try {
      const auth = createAuth(endpointsFor(server.url, [5, 5]));
      const result = await auth.refresh(makeSession({ dpopPrivateKey: DPOP_KEY }));
      assert.equal(result.accessToken, 'new-access');
      assert.equal(server.requests.length, 2);
    } finally {
      await server.close();
    }
  });

  it('does not retry token 4xx errors and maps invalid_grant to AuthExpiredError', async () => {
    const server = await startServer((_request, response) => {
      sendJson(response, 400, { error: 'invalid_grant', error_description: 'Refresh token is invalid' });
    });

    try {
      const auth = createAuth(endpointsFor(server.url, [0, 0]));
      await assert.rejects(
        auth.refresh(makeSession({ dpopPrivateKey: DPOP_KEY })),
        (error: unknown) => error instanceof AuthExpiredError && /Refresh token is invalid/.test(error.message)
      );
      assert.equal(server.requests.length, 1);
      assert.equal(decodeBasic(server.requests[0]?.headers.authorization), `${CLIENT_ID}:${CLIENT_SECRET}`);
    } finally {
      await server.close();
    }
  });

  it('fails fast on HTML challenge and non-JSON token responses without retrying', async () => {
    const challenge = await startServer((_request, response) => {
      response.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><body>Just a moment...</body></html>');
    });

    try {
      const auth = createAuth(endpointsFor(challenge.url, [5, 5]));
      await assert.rejects(
        auth.refresh(makeSession({ dpopPrivateKey: DPOP_KEY })),
        (error: unknown) => error instanceof HttpError && /anti-bot or proxy challenge/.test(error.message)
      );
      assert.equal(challenge.requests.length, 1);
    } finally {
      await challenge.close();
    }

    const nonJson = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end('upstream proxy blocked request');
    });

    try {
      const auth = createAuth(endpointsFor(nonJson.url, [5, 5]));
      await assert.rejects(
        auth.refresh(makeSession({ dpopPrivateKey: DPOP_KEY })),
        (error: unknown) => error instanceof HttpError && /proxy, firewall, or anti-bot/.test(error.message)
      );
      assert.equal(nonJson.requests.length, 1);
    } finally {
      await nonJson.close();
    }
  });

  it('refreshes with the primary SISU client and preserves session fields', async () => {
    const server = await startServer((_request, response) => {
      sendJson(response, 200, tokenBody({ access_token: 'current-access', refresh_token: '' }));
    });

    try {
      const auth = createAuth(endpointsFor(server.url));
      const result = await auth.refresh(makeSession({ dpopPrivateKey: DPOP_KEY, displayName: 'Keep Me' }));
      assert.equal(result.accessToken, 'current-access');
      assert.equal(result.refreshToken, 'refresh-token');
      assert.equal(result.displayName, 'Keep Me');
      assert.equal(result.country, 'US');
      assert.deepEqual(server.requests.map((request) => decodeBasic(request.headers.authorization)), [
        `${CLIENT_ID}:${CLIENT_SECRET}`
      ]);
    } finally {
      await server.close();
    }
  });

  it('ensureFresh returns fresh sessions unchanged and refreshes expiring ones through the factory', async () => {
    const server = await startServer((_request, response) => {
      sendJson(response, 200, tokenBody({ access_token: 'refreshed-access' }));
    });

    try {
      const auth = createAuth(endpointsFor(server.url));
      const fresh = makeSession({
        dpopPrivateKey: DPOP_KEY,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString()
      });
      assert.equal(await auth.ensureFresh(fresh), fresh);
      assert.equal(server.requests.length, 0);

      const expiring = makeSession({
        dpopPrivateKey: DPOP_KEY,
        expiresAt: new Date(Date.now() + 60 * 1000).toISOString()
      });
      const refreshed = await auth.ensureFresh(expiring);
      assert.equal(refreshed.accessToken, 'refreshed-access');
      assert.equal(refreshed.refreshToken, 'new-refresh');
      assert.equal(refreshed.displayName, expiring.displayName);
      assert.equal(server.requests.length, 1);
    } finally {
      await server.close();
    }
  });
});
