import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { HttpError } from '../src/errors.ts';
import { ALT_REDIRECT_URI, CLIENT_ID, REDIRECT_PATH, SCOPES } from '../src/epic/constants.ts';
import { AuthExpiredError, createDpopProof, ensureFresh, isAuthExpired, login, refresh } from '../src/epic/auth.ts';
import { parseCallbackUrl, readAltCallback, startLoopback } from '../src/epic/callback.ts';
import { makeSession } from './helpers.ts';

describe('isAuthExpired', () => {
  it('classifies expired auth errors and ignores other failures', () => {
    assert.equal(isAuthExpired(new AuthExpiredError()), true);
    assert.equal(isAuthExpired(new HttpError('unauthorized', 401)), true);
    assert.equal(isAuthExpired(new HttpError('forbidden', 403)), false);
    assert.equal(isAuthExpired(new Error('token_revoked')), false);
    assert.equal(isAuthExpired('invalid_grant'), false);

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

    const first = createDpopProof(privateKey, 'get', 'https://example.test/path?q=1');
    const second = createDpopProof(privateKey, 'get', 'https://example.test/path?q=1');
    const payloads = [first, second].map((proof) => {
      const proofPayload = proof.split('.')[1];
      assert.ok(proofPayload);
      return JSON.parse(Buffer.from(proofPayload, 'base64url').toString('utf8')) as { jti: string; nonce?: string; htu: string };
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
  const redirectUri = `http://127.0.0.1:34112${REDIRECT_PATH}`;
  const validUrl = `${redirectUri}?code=test-code&state=${state}`;
  const parse = (raw: string, expectedState = state, expectedRedirect = redirectUri) =>
    parseCallbackUrl(raw, expectedState, expectedRedirect);

  it('parses valid callbacks and authorization errors', () => {
    assert.deepEqual(parse(`"${validUrl}"`), { code: 'test-code', state, error: '' });
    assert.deepEqual(parse(` 'http://localhost:34112${REDIRECT_PATH}?code=test-code&state=${state}' `), {
      code: 'test-code',
      state,
      error: ''
    });
    assert.deepEqual(parse(validUrl), { code: 'test-code', state, error: '' });
    assert.deepEqual(
      parse(`http://127.0.0.1:34112${REDIRECT_PATH}?error=access_denied&error_description=User%20denied`),
      { code: '', state: '', error: 'access_denied: User denied' }
    );
    assert.deepEqual(parse(`http://127.0.0.1:34112${REDIRECT_PATH}?error=access_denied`), {
      code: '',
      state: '',
      error: 'access_denied'
    });
  });

  it('rejects malformed, non-loopback, wrong-path, and wrong-port URLs', () => {
    assert.throws(() => parse('   '), /No callback URL/);
    assert.throws(() => parse('not a url'), /not a valid URL/);
    assert.throws(() => parse(`ftp://127.0.0.1${REDIRECT_PATH}?code=x&state=${state}`), /must start with http/);
    assert.throws(() => parse(`http://example.com${REDIRECT_PATH}?code=x&state=${state}`), /loopback/);
    assert.throws(() => parse(`http://[::1]:34112${REDIRECT_PATH}?code=x&state=${state}`), /loopback/);
    assert.throws(() => parse(`http://127.0.0.1:34112/wrong?code=x&state=${state}`), /path must be \/launcher\/authorized/);
    assert.throws(() => parse(`http://127.0.0.1:4000${REDIRECT_PATH}?code=x&state=${state}`), /must use port 34112/);
    assert.throws(() => parse(`http://127.0.0.1${REDIRECT_PATH}?code=x&state=${state}`), /must use port 34112/);
  });

  it('rejects missing or mismatched state and missing code', () => {
    assert.throws(() => parse(`http://127.0.0.1:34112${REDIRECT_PATH}?code=x`), /missing the state/);
    assert.throws(() => parse(`http://127.0.0.1:34112${REDIRECT_PATH}?code=x&state=other`), /state does not match/);
    assert.throws(() => parse(`http://127.0.0.1:34112${REDIRECT_PATH}?state=${state}`), /missing the code/);
  });
});

describe('startLoopback', () => {
  it('receives a valid callback and ignores other paths', async () => {
    const listener = await startLoopback('expected', 5000);
    try {
      const origin = new URL(listener.redirectUri).origin;
      const notFound = await fetch(`${origin}/other`);
      assert.equal(notFound.status, 404);
      assert.equal(await notFound.text(), 'Not found');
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

  it('resolves pasted callbacks and re-prompts after invalid input', async () => {
    const stdin = new PassThrough();
    const output: string[] = [];
    const promise = readAltCallback(stdin, redirectUri, 'state', (message) => output.push(message), 1000);
    stdin.write(`"${redirectUri}?code=alt-code&state=state"\n`);
    stdin.end();
    assert.equal(await promise, 'alt-code');
    assert.deepEqual(output, ['Authorization callback received.']);

    const retryStdin = new PassThrough();
    const retryOutput: string[] = [];
    const retried = readAltCallback(retryStdin, redirectUri, 'state', (message) => retryOutput.push(message), 1000);
    retryStdin.write('not-a-url\n');
    retryStdin.write(`${redirectUri}?code=alt-code&state=state\n`);
    retryStdin.end();
    assert.equal(await retried, 'alt-code');
    assert.match(retryOutput[0] ?? '', /not a valid URL.*Paste the full callback URL/);
    assert.equal(retryOutput[1], 'Authorization callback received.');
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
  it('rejects empty refresh tokens and invalid DPoP keys without network calls', async () => {
    await assert.rejects(
      refresh(makeSession({ refreshToken: '' })),
      (error: unknown) => error instanceof AuthExpiredError && /Refresh token is empty/.test(error.message)
    );
    await assert.rejects(
      refresh(makeSession({ dpopPrivateKey: 'invalid-key' })),
      (error: unknown) => !(error instanceof AuthExpiredError)
    );
  });

  it('returns a fresh session unchanged and rejects an expiring one without a refresh token', async () => {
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
