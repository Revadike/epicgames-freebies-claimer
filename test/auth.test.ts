import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { HttpError } from '../src/http.ts';
import { ALT_REDIRECT_URI, CLIENT_ID, REDIRECT_PATH, SCOPES } from '../src/epic/constants.ts';
import { AuthExpiredError, createDpopProof, ensureFresh, isAuthExpired, login, refresh } from '../src/epic/auth.ts';
import { parseCallbackUrl, readAltCallback, startLoopback } from '../src/epic/callback.ts';
import type { AccountSession } from '../src/types.ts';

const makeSession = (overrides: Partial<AccountSession> = {}): AccountSession => ({
  email: 'player@example.test',
  displayName: 'Player',
  country: 'US',
  locale: 'en-US',
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  refreshExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  dpopPrivateKey: 'not-a-real-key',
  ...overrides
});

describe('isAuthExpired', () => {
  it('treats AuthExpiredError and HTTP 401 as expired', () => {
    assert.equal(isAuthExpired(new AuthExpiredError()), true);
    assert.equal(isAuthExpired(new HttpError('unauthorized', 401)), true);
  });

  it('does not treat HTTP 403, plain errors, or non-errors as expired', () => {
    assert.equal(isAuthExpired(new HttpError('forbidden', 403)), false);
    assert.equal(isAuthExpired(new Error('token_revoked')), false);
    assert.equal(isAuthExpired('invalid_grant'), false);
  });

  it('matches auth error markers in the code or message case-insensitively', () => {
    const markers = ['invalid_grant', 'invalid_refresh_token', 'invalid_token', 'token_not_found', 'token_revoked', 'access_denied'];
    for (const marker of markers) {
      assert.equal(isAuthExpired(new HttpError(`failed: ${marker}`, 400)), true);
    }

    assert.equal(isAuthExpired(new HttpError('failed', 400, 'Invalid_Grant')), true);
  });
});

describe('createDpopProof', () => {
  it('creates a signed ES256 JWT with expected header, claims, and stripped htu query', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const proof = createDpopProof(privateKey, 'post', 'https://example.test/account/api?x=1#frag', 'server-nonce');
    const parts = proof.split('.');
    assert.equal(parts.length, 3);
    const [headerPart, payloadPart, signaturePart] = parts;
    assert.ok(headerPart && payloadPart && signaturePart);

    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as {
      typ: string;
      alg: string;
      jwk: Record<string, string>;
    };
    assert.equal(header.typ, 'dpop+jwt');
    assert.equal(header.alg, 'ES256');
    assert.equal(header.jwk.kty, 'EC');
    assert.equal(header.jwk.crv, 'P-256');
    assert.ok(header.jwk.x);
    assert.ok(header.jwk.y);
    assert.equal(header.jwk.d, undefined);

    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as {
      htm: string;
      htu: string;
      jti: string;
      iat: number;
      nonce?: string;
    };
    assert.equal(payload.htm, 'POST');
    assert.equal(payload.htu, 'https://example.test/account/api');
    assert.match(payload.jti, /^[A-Za-z0-9_-]+$/);
    assert.ok(Math.abs(payload.iat - Math.floor(Date.now() / 1000)) <= 2);
    assert.equal(payload.nonce, 'server-nonce');

    const valid = verify(
      'sha256',
      Buffer.from(`${headerPart}.${payloadPart}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signaturePart, 'base64url')
    );
    assert.equal(valid, true);
  });

  it('accepts PEM keys, omits an absent nonce, and generates unique jti values', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const first = createDpopProof(pem, 'get', 'https://example.test/path?q=1');
    const second = createDpopProof(pem, 'get', 'https://example.test/path?q=1');
    const payloads = [first, second].map((proof) => {
      const payloadPart = proof.split('.')[1];
      assert.ok(payloadPart);
      return JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as { jti: string; nonce?: string; htu: string };
    });
    assert.equal(payloads[0]?.nonce, undefined);
    assert.equal(payloads[0]?.htu, 'https://example.test/path');
    assert.notEqual(payloads[0]?.jti, payloads[1]?.jti);
  });

  it('rejects non P-256 keys', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    assert.throws(() => createDpopProof(privateKey, 'GET', 'https://example.test/'), /EC P-256/);
  });
});

describe('parseCallbackUrl', () => {
  const state = 'expected-state';
  const validUrl = `http://127.0.0.1:34112${REDIRECT_PATH}?code=test-code&state=${state}`;

  it('parses valid callback URLs with surrounding quotes and loopback aliases', () => {
    assert.deepEqual(parseCallbackUrl(`"${validUrl}"`, state), { code: 'test-code', state, error: '' });
    assert.deepEqual(parseCallbackUrl(` 'http://localhost:34112${REDIRECT_PATH}?code=test-code&state=${state}' `, state), {
      code: 'test-code',
      state,
      error: ''
    });
    assert.deepEqual(parseCallbackUrl(validUrl, state, `http://127.0.0.1:34112${REDIRECT_PATH}`), {
      code: 'test-code',
      state,
      error: ''
    });
  });

  it('returns authorization errors with descriptions', () => {
    assert.deepEqual(
      parseCallbackUrl(`http://127.0.0.1${REDIRECT_PATH}?error=access_denied&error_description=User%20denied`, state),
      { code: '', state: '', error: 'access_denied: User denied' }
    );
    assert.deepEqual(parseCallbackUrl(`http://127.0.0.1${REDIRECT_PATH}?error=access_denied`, state), {
      code: '',
      state: '',
      error: 'access_denied'
    });
  });

  it('rejects empty, malformed, and non-http URLs', () => {
    assert.throws(() => parseCallbackUrl('   ', state), /No callback URL/);
    assert.throws(() => parseCallbackUrl('not a url', state), /not a valid URL/);
    assert.throws(() => parseCallbackUrl(`ftp://127.0.0.1${REDIRECT_PATH}?code=x&state=${state}`, state), /must start with http/);
  });

  it('rejects non-loopback hosts, wrong paths, and mismatched ports', () => {
    assert.throws(() => parseCallbackUrl(`http://example.com${REDIRECT_PATH}?code=x&state=${state}`, state), /loopback/);
    assert.throws(() => parseCallbackUrl(`http://127.0.0.1:34112/wrong?code=x&state=${state}`, state), /path must be \/launcher\/authorized/);
    assert.throws(
      () => parseCallbackUrl(`http://127.0.0.1:4000${REDIRECT_PATH}?code=x&state=${state}`, state, `http://127.0.0.1:34112${REDIRECT_PATH}`),
      /must use port 34112/
    );
  });

  it('rejects missing or mismatched state and missing code', () => {
    assert.throws(() => parseCallbackUrl(`http://127.0.0.1:34112${REDIRECT_PATH}?code=x`, state), /missing the state/);
    assert.throws(() => parseCallbackUrl(`http://127.0.0.1:34112${REDIRECT_PATH}?code=x&state=other`, state), /state does not match/);
    assert.throws(() => parseCallbackUrl(`http://127.0.0.1:34112${REDIRECT_PATH}?state=${state}`, state), /missing the code/);
  });
});

describe('startLoopback', () => {
  it('receives a valid callback and resolves the authorization code', async () => {
    const listener = await startLoopback('expected', 5000);
    try {
      const response = await fetch(`${listener.redirectUri}?code=test-code&state=expected`);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Authorization complete/);
      assert.equal(await listener.wait, 'test-code');
    } finally {
      listener.close();
    }
  });

  it('returns 400 and rejects on state mismatch, missing code, or authorization errors', async () => {
    const mismatch = await startLoopback('expected', 5000);
    try {
      const rejected = assert.rejects(mismatch.wait, /OAuth state mismatch/);
      const response = await fetch(`${mismatch.redirectUri}?code=test-code&state=wrong`);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /Authorization failed/);
      await rejected;
    } finally {
      mismatch.close();
    }

    const missing = await startLoopback('expected', 5000);
    try {
      const rejected = assert.rejects(missing.wait, /missing an authorization code/);
      const response = await fetch(`${missing.redirectUri}?state=expected`);
      assert.equal(response.status, 400);
      await rejected;
    } finally {
      missing.close();
    }

    const denied = await startLoopback('expected', 5000);
    try {
      const rejected = assert.rejects(denied.wait, /Authorization failed: access_denied: Denied/);
      const response = await fetch(`${denied.redirectUri}?error=access_denied&error_description=Denied&state=expected`);
      assert.equal(response.status, 400);
      await rejected;
    } finally {
      denied.close();
    }
  });

  it('returns 404 for other paths and keeps listening until a valid callback arrives', async () => {
    const listener = await startLoopback('expected', 5000);
    try {
      const origin = new URL(listener.redirectUri).origin;
      const notFound = await fetch(`${origin}/other`);
      assert.equal(notFound.status, 404);
      assert.equal(await notFound.text(), 'Not found');
      const valid = await fetch(`${listener.redirectUri}?code=ok&state=expected`);
      assert.equal(valid.status, 200);
      assert.equal(await listener.wait, 'ok');
    } finally {
      listener.close();
    }
  });

  it('times out when no callback arrives', async () => {
    const listener = await startLoopback('expected', 25);
    try {
      await assert.rejects(listener.wait, /Timed out waiting for authorization/);
    } finally {
      listener.close();
    }
  });
});

describe('readAltCallback', () => {
  const redirectUri = `http://127.0.0.1:34112${REDIRECT_PATH}`;

  it('resolves a pasted callback URL and prints confirmation', async () => {
    const stdin = new PassThrough();
    const output: string[] = [];
    const promise = readAltCallback(stdin, redirectUri, 'state', (message) => output.push(message), 1000);
    stdin.write(`"${redirectUri}?code=alt-code&state=state"\n`);
    stdin.end();
    assert.equal(await promise, 'alt-code');
    assert.deepEqual(output, ['Authorization callback received.']);
  });

  it('re-prompts on an invalid line and then accepts a valid URL', async () => {
    const stdin = new PassThrough();
    const output: string[] = [];
    const promise = readAltCallback(stdin, redirectUri, 'state', (message) => output.push(message), 1000);
    stdin.write('not-a-url\n');
    stdin.write(`${redirectUri}?code=alt-code&state=state\n`);
    stdin.end();
    assert.equal(await promise, 'alt-code');
    assert.match(output[0] ?? '', /not a valid URL.*Paste the full callback URL/);
    assert.equal(output[1], 'Authorization callback received.');
  });

  it('rejects authorization errors, closed input, and timeouts', async () => {
    const erroredStdin = new PassThrough();
    const errored = readAltCallback(erroredStdin, redirectUri, 'state', () => {}, 1000);
    erroredStdin.write(`${redirectUri}?error=access_denied&state=state\n`);
    erroredStdin.end();
    await assert.rejects(errored, /Authorization failed: access_denied/);

    await assert.rejects(
      readAltCallback(Readable.from([]), redirectUri, 'state', () => {}, 1000),
      /Input closed before a callback URL was provided/
    );

    const idle = new PassThrough();
    const timed = readAltCallback(idle, redirectUri, 'state', () => {}, 25);
    await assert.rejects(timed, /Timed out waiting for authorization/);
    idle.destroy();
  });
});

describe('refresh and ensureFresh', () => {
  it('rejects an empty refresh token as expired without a network call', async () => {
    await assert.rejects(
      refresh(makeSession({ refreshToken: '' })),
      (error: unknown) => error instanceof AuthExpiredError && /Refresh token is empty/.test(error.message)
    );
  });

  it('rejects an invalid DPoP private key before calling the token endpoint', async () => {
    await assert.rejects(
      refresh(makeSession({ dpopPrivateKey: 'invalid-key' })),
      (error: unknown) => !(error instanceof AuthExpiredError)
    );
  });

  it('returns a fresh session unchanged and refreshes an expiring one', async () => {
    const fresh = makeSession({ expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() });
    assert.equal(await ensureFresh(fresh), fresh);

    const expiring = makeSession({
      expiresAt: new Date(Date.now() + 60 * 1000).toISOString(),
      refreshToken: ''
    });
    await assert.rejects(ensureFresh(expiring), (error: unknown) => error instanceof AuthExpiredError);
    const missing = makeSession({ accessToken: '', refreshToken: '' });
    await assert.rejects(ensureFresh(missing), (error: unknown) => error instanceof AuthExpiredError);
  });
});

describe('login', () => {
  it('prints the authorize URL and rejects closed manual input without network calls', async () => {
    const messages: string[] = [];
    await assert.rejects(
      login({
        altLogin: true,
        stdin: Readable.from([]),
        print: (message) => messages.push(message),
        timeoutMs: 1000
      }),
      /Input closed before a callback URL was provided/
    );

    const authorize = messages.find((message) => message.startsWith('https://www.epicgames.com/id/login'));
    assert.ok(authorize);
    const url = new URL(authorize);
    assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('redirect_uri'), ALT_REDIRECT_URI);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('code_challenge'));
    assert.equal(url.searchParams.get('scopes'), SCOPES);
    assert.equal(url.searchParams.get('lang'), 'en-US');
    assert.equal(url.searchParams.get('prompt'), 'select_account');
    assert.ok(url.searchParams.get('state'));
    assert.ok(messages.includes('After signing in, paste the full callback URL from your browser address bar:'));
  });
});
