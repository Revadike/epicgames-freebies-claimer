import type { KeyObject } from 'node:crypto';
import { createPrivateKey, createPublicKey, generateKeyPair, hash, randomBytes, sign } from 'node:crypto';
import { promisify } from 'node:util';
import { errorMessage, HttpError, httpError } from '../errors.ts';
import { request, requestJson } from '../http.ts';
import type { AccountProfile, AccountSession, ExchangeResponse, LoginOptions, LoginResult, TokenResponse } from '../types.ts';
import { readAltCallback, startLoopback } from './callback.ts';
import { ACCOUNT_BASE, ALT_REDIRECT_URI, API_UA, CLIENT_ID, CLIENT_SECRET, EXCHANGE_URL, LOGIN_TIMEOUT_MS, SCOPES, TOKEN_TIMEOUT_MS, TOKEN_URL } from './constants.ts';

const AUTH_ERROR_MARKERS = ['invalid_grant', 'invalid_refresh_token', 'invalid_token', 'token_not_found', 'token_revoked', 'access_denied'];
const basicAuth = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
const generateKeyPairAsync = promisify(generateKeyPair);

/**
 * Error indicating the stored refresh token or authorization is no longer valid.
 */
export class AuthExpiredError extends Error {
  constructor(message = 'Epic authorization expired or revoked') {
    super(message);
    this.name = 'AuthExpiredError';
  }
}

/**
 * Return true when an error indicates the stored authorization has expired or was revoked.
 * HTTP 403 alone is not treated as an expired authorization.
 *
 * @param error - Error thrown by an Epic API call or token refresh.
 * @returns Whether the stored authorization should be refreshed.
 */
export const isAuthExpired = (error: unknown): boolean => {
  if (error instanceof AuthExpiredError) {
    return true;
  }

  if (!(error instanceof HttpError)) {
    return false;
  }

  if (error.status === 401) {
    return true;
  }

  const text = `${error.code ?? ''} ${error.message}`.toLowerCase();
  return AUTH_ERROR_MARKERS.some((marker) => text.includes(marker));
};

/**
 * Create an ES256 DPoP proof JWT for one HTTP request.
 *
 * @param privateKey - P-256 private key as a PEM string or KeyObject.
 * @param method - HTTP method bound to the proof.
 * @param rawUrl - Request URL; query and fragment are stripped for `htu`.
 * @param nonce - Optional server-provided DPoP nonce.
 * @returns Compact JWT formatted as a `dpop+jwt` proof.
 */
export const createDpopProof = (privateKey: string | KeyObject, method: string, rawUrl: string, nonce?: string): string => {
  const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
  const jwk = createPublicKey(key).export({ format: 'jwk' }) as { kty?: string; crv?: string; x?: string; y?: string };
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new Error('DPoP key must be an EC P-256 key');
  }

  const target = new URL(rawUrl);
  target.search = '';
  target.hash = '';
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } };
  const claims = {
    htm: method.toUpperCase(),
    htu: target.toString(),
    jti: randomBytes(16).toString('base64url'),
    iat: Math.floor(Date.now() / 1000),
    ...(nonce ? { nonce } : {})
  };
  const input = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
};

interface TokenGrant { accessToken: string; refreshToken: string; accountId: string; displayName: string; expiresAt: string; refreshExpiresAt: string }
interface TokenResult { grant: TokenGrant; nonce: string }

const resolveExpiry = (value: string | undefined, ttl: number | string | undefined, now: number, fallbackSeconds = 0): string => {
  if (value) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  const seconds = ttl === undefined || ttl === '' ? fallbackSeconds : Number(ttl);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(now + seconds * 1000).toISOString() : '';
};

const parseTokenResponse = (text: string): TokenResponse | undefined => {
  try {
    return JSON.parse(text) as TokenResponse;
  } catch {
    return undefined;
  }
};

const isSuccessfulToken = (status: number, data: TokenResponse | undefined): data is TokenResponse & { access_token: string } => {
  if (status < 200 || status >= 300) {
    return false;
  }

  const hasError = data?.error || data?.errorCode || data?.errorMessage || data?.error_description;
  return !hasError && Boolean(data?.access_token);
};

const tokenGrant = (data: TokenResponse & { access_token: string }, now: number): TokenGrant => ({
  accessToken: data.access_token,
  refreshToken: data.refresh_token ?? '',
  accountId: data.account_id ?? '',
  displayName: data.displayName || data.display_name || '',
  expiresAt: resolveExpiry(data.expires_at, data.expires_in, now, 3600),
  refreshExpiresAt: resolveExpiry(data.refresh_expires_at, data.refresh_expires_in ?? data.refresh_expires, now)
});

const tokenRequest = async (params: Record<string, string>, privateKey: KeyObject, dpopNonce = ''): Promise<TokenResult> => {
  const body = new URLSearchParams(params).toString();
  let nonce = dpopNonce;
  for (let attempt = 0; ; attempt += 1) {
    const response = await request(TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'User-Agent': API_UA,
        'DPoP': createDpopProof(privateKey, 'POST', TOKEN_URL, nonce || undefined),
        'Authorization': `Basic ${basicAuth}`
      },
      body,
      retryDelays: [],
      timeoutMs: TOKEN_TIMEOUT_MS
    });
    const header = response.headers['dpop-nonce'];
    const nextNonce = Array.isArray(header) ? header[0] : header;
    const latestNonce = nextNonce || nonce;
    const data = parseTokenResponse(response.text);
    if (isSuccessfulToken(response.status, data)) {
      return { grant: tokenGrant(data, Date.now()), nonce: latestNonce };
    }

    const code = data?.errorCode || data?.error || '';
    if (attempt === 0 && (code === 'use_dpop_nonce' || code === 'invalid_dpop_proof' || nextNonce)) {
      nonce = nextNonce ?? '';
      continue;
    }

    throw httpError(response, 'Token request');
  }
};

const fetchProfile = (accessToken: string, accountId: string): Promise<AccountProfile> =>
  requestJson<AccountProfile>(`${ACCOUNT_BASE}/account/api/public/account/${encodeURIComponent(accountId)}`, { headers: { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json', 'User-Agent': API_UA } });

const exchangeCode = async (easAccessToken: string): Promise<string> => {
  const exchange = await requestJson<ExchangeResponse>(`${EXCHANGE_URL}?consumingClientId=${encodeURIComponent(CLIENT_ID)}`, {
    headers: { 'Authorization': `Bearer ${easAccessToken}`, 'Accept': 'application/json', 'User-Agent': API_UA }
  });
  if (exchange.consumingClientId && exchange.consumingClientId !== CLIENT_ID) {
    throw new Error('Exchange response was issued for a different client');
  }

  if (!exchange.code) {
    throw new Error('Exchange endpoint response is missing a code');
  }

  return exchange.code;
};

const buildSession = (
  grant: TokenGrant,
  easDisplayName: string,
  profile: AccountProfile | undefined,
  locale: string,
  dpopPrivateKey: string
): AccountSession => {
  const preferred = profile?.preferredLanguage ?? '';
  return {
    email: profile?.email ?? '',
    displayName: profile?.displayName || grant.displayName || easDisplayName,
    country: profile?.country ?? '',
    locale: preferred.includes('-') ? preferred : locale,
    accessToken: grant.accessToken,
    refreshToken: grant.refreshToken,
    expiresAt: grant.expiresAt,
    refreshExpiresAt: grant.refreshExpiresAt,
    dpopPrivateKey
  };
};

/**
 * Run the SISU PKCE login flow and return a new EG1 account session.
 * The authorize URL is only printed; no browser is opened automatically.
 *
 * @param options - Login configuration such as alternative login, locale, and timeout.
 * @returns The Epic account id and new session.
 */
export const login = async (options: LoginOptions = {}): Promise<LoginResult> => {
  const {
    altLogin = false,
    locale = 'en-US',
    print = (message: string) => console.info(message),
    stdin = process.stdin,
    timeoutMs = LOGIN_TIMEOUT_MS
  } = options;
  const state = randomBytes(24).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const challenge = hash('sha256', verifier, 'base64url');
  const { privateKey: pem } = await generateKeyPairAsync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const privateKey = createPrivateKey(pem);
  const listener = altLogin ? undefined : await startLoopback(state, timeoutMs);
  const redirectUri = listener?.redirectUri ?? ALT_REDIRECT_URI;
  const authorizeUrl = new URL('https://www.epicgames.com/id/login');
  authorizeUrl.searchParams.set('client_id', CLIENT_ID);
  authorizeUrl.searchParams.set('response_type', 'code');
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  authorizeUrl.searchParams.set('scopes', SCOPES);
  authorizeUrl.searchParams.set('code_challenge', challenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  authorizeUrl.searchParams.set('state', state);
  authorizeUrl.searchParams.set('lang', locale);
  authorizeUrl.searchParams.set('prompt', 'select_account');
  print('Open this URL in your browser to sign in to Epic Games:');
  print(authorizeUrl.toString());
  print(altLogin ? 'After signing in, paste the full callback URL from your browser address bar:' : 'Waiting for authorization...');
  const code = listener
    ? await listener.wait.finally(() => listener.close())
    : await readAltCallback(stdin, redirectUri, state, print, timeoutMs);

  const eas = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, token_type: 'eas' }, privateKey);
  const exchange = await exchangeCode(eas.grant.accessToken);
  const { grant } = await tokenRequest({ grant_type: 'exchange_code', exchange_code: exchange, token_type: 'eg1' }, privateKey, eas.nonce);
  if (eas.grant.accountId && grant.accountId && eas.grant.accountId !== grant.accountId) {
    throw new Error('EAS and EG1 account ids do not match');
  }

  if (!grant.accountId || !grant.refreshToken) {
    throw new Error('EG1 token response is missing required fields');
  }

  const profile = await fetchProfile(grant.accessToken, grant.accountId).catch(() => undefined);
  return {
    accountId: grant.accountId,
    session: buildSession(grant, eas.grant.displayName, profile, locale, pem)
  };
};

/**
 * Rotate the EG1 refresh token and return an updated session preserving profile and DPoP key.
 *
 * @param session - Existing stored account session.
 * @returns Updated session with rotated tokens.
 * @throws {AuthExpiredError} When the refresh token is empty, expired, or revoked.
 */
export const refresh = async (session: AccountSession): Promise<AccountSession> => {
  if (!session.refreshToken) {
    throw new AuthExpiredError('Refresh token is empty');
  }

  const privateKey = createPrivateKey(session.dpopPrivateKey);
  let grant: TokenGrant;
  try {
    ({ grant } = await tokenRequest(
      { grant_type: 'refresh_token', refresh_token: session.refreshToken, token_type: 'eg1' },
      privateKey
    ));
  } catch (error) {
    if (isAuthExpired(error)) {
      throw new AuthExpiredError(errorMessage(error));
    }

    throw error;
  }

  return {
    ...session,
    accessToken: grant.accessToken,
    refreshToken: grant.refreshToken || session.refreshToken,
    expiresAt: grant.expiresAt,
    refreshExpiresAt: grant.refreshExpiresAt || session.refreshExpiresAt
  };
};

/**
 * Refresh the session when its access token is missing or expires within the margin.
 *
 * @param session - Current account session.
 * @param marginMs - Refresh margin before access token expiry in milliseconds.
 * @returns The same session when still fresh, otherwise a refreshed session.
 */
export const ensureFresh = async (session: AccountSession, marginMs = 5 * 60 * 1000): Promise<AccountSession> => {
  const expiresAt = Date.parse(session.expiresAt);
  if (session.accessToken && !Number.isNaN(expiresAt) && expiresAt - marginMs > Date.now()) {
    return session;
  }

  return refresh(session);
};
