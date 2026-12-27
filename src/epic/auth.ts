import type { KeyObject } from 'node:crypto';
import { createPrivateKey, createPublicKey, generateKeyPair, hash, randomBytes, sign } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { promisify } from 'node:util';
import { errorMessage, HttpError, httpError, isChallengeResponse } from '../errors.ts';
import { DEFAULT_RETRY_DELAYS, request, requestJson } from '../http.ts';
import type { AccountProfile, AccountSession, ExchangeResponse, LoginOptions, LoginResult, TokenResponse } from '../types.ts';
import { readAltCallback, startLoopback } from './callback.ts';
import { ACCOUNT_BASE, ALT_REDIRECT_URI, API_UA, CLIENT_ID, CLIENT_SECRET, EXCHANGE_URL, LOGIN_TIMEOUT_MS, SCOPES, TOKEN_TIMEOUT_MS, TOKEN_URL } from './constants.ts';

const AUTH_ERROR_MARKERS = ['invalid_grant', 'invalid_refresh_token', 'invalid_token', 'token_not_found', 'token_revoked', 'access_denied'];
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const basicAuth = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
const generateKeyPairAsync = promisify(generateKeyPair);

/**
 * Endpoints and retry policy used by an auth flow; tests override them with a local server.
 */
interface AuthEndpoints {
  tokenUrl: string;
  exchangeUrl: string;
  accountBase: string;
  retryDelays: number[];
}

const DEFAULT_ENDPOINTS: AuthEndpoints = {
  tokenUrl: TOKEN_URL,
  exchangeUrl: EXCHANGE_URL,
  accountBase: ACCOUNT_BASE,
  retryDelays: DEFAULT_RETRY_DELAYS
};

const dpopNonceFrom = (headers: IncomingHttpHeaders): string | undefined => {
  const header = headers['dpop-nonce'];
  return Array.isArray(header) ? header[0] : header;
};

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
 * @param privateKey - P-256 private key as a KeyObject.
 * @param method - HTTP method bound to the proof.
 * @param rawUrl - Request URL; query and fragment are stripped for `htu`.
 * @param nonce - Optional server-provided DPoP nonce.
 * @returns Compact JWT formatted as a `dpop+jwt` proof.
 */
export const createDpopProof = (privateKey: KeyObject, method: string, rawUrl: string, nonce?: string): string => {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' }) as { kty?: string; crv?: string; x?: string; y?: string };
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
  const signature = sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
};

interface TokenGrant { accessToken: string; refreshToken: string; accountId: string; displayName: string; expiresAt: string }
interface TokenResult { grant: TokenGrant; nonce: string }

const resolveExpiry = (value: string | undefined, ttl: number | string | undefined, now: number): string => {
  if (value) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  const seconds = ttl === undefined || ttl === '' ? 3600 : Number(ttl);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(now + seconds * 1000).toISOString() : '';
};

const parseTokenResponse = (text: string): TokenResponse | undefined => {
  try {
    return JSON.parse(text) as TokenResponse;
  } catch {
    return undefined;
  }
};

const isSuccessfulToken = (status: number, data: TokenResponse | undefined): data is TokenResponse & { access_token: string } =>
  status >= 200 && status < 300 &&
  Boolean(data?.access_token) &&
  !data?.error && !data?.errorCode && !data?.errorMessage && !data?.error_description;

const tokenGrant = (data: TokenResponse & { access_token: string }, now: number): TokenGrant => ({
  accessToken: data.access_token,
  refreshToken: data.refresh_token ?? '',
  accountId: data.account_id ?? '',
  displayName: data.displayName || data.display_name || '',
  expiresAt: resolveExpiry(data.expires_at, data.expires_in, now)
});

// DPoP nonce reuse is scoped to the login chain (EAS -> exchange_code); refresh starts nonce-less.
const tokenRequest = async (
  endpoints: AuthEndpoints,
  params: Record<string, string>,
  privateKey: KeyObject,
  dpopNonce = ''
): Promise<TokenResult> => {
  const body = new URLSearchParams(params).toString();
  let nonce = dpopNonce;
  for (let attempt = 0; ; attempt += 1) {
    const response = await request(endpoints.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'User-Agent': API_UA,
        'DPoP': createDpopProof(privateKey, 'POST', endpoints.tokenUrl, nonce || undefined),
        'Authorization': `Basic ${basicAuth}`
      },
      body,
      timeoutMs: TOKEN_TIMEOUT_MS,
      retryDelays: endpoints.retryDelays
    });
    const nextNonce = dpopNonceFrom(response.headers);
    const data = parseTokenResponse(response.text);
    if (isSuccessfulToken(response.status, data)) {
      return { grant: tokenGrant(data, Date.now()), nonce: nextNonce || nonce };
    }

    if (isChallengeResponse(response)) {
      throw httpError(response, 'Token request');
    }

    if (data === undefined) {
      throw new HttpError(
        `Token request failed (HTTP ${response.status}): unexpected non-JSON response; a proxy, firewall, or anti-bot challenge may be blocking Epic`,
        response.status,
        '',
        response.text,
        response.headers
      );
    }

    const code = (data.errorCode || data.error || '').toLowerCase();
    const canRetryDpop = code === 'use_dpop_nonce' || code === 'invalid_dpop_proof' || Boolean(nextNonce);
    if (attempt === 0 && canRetryDpop) {
      nonce = nextNonce ?? '';
      continue;
    }

    throw httpError(response, 'Token request');
  }
};

const exchangeCode = async (endpoints: AuthEndpoints, easAccessToken: string): Promise<string> => {
  const url = new URL(endpoints.exchangeUrl);
  url.searchParams.set('consumingClientId', CLIENT_ID);
  const exchange = await requestJson<ExchangeResponse>(url.toString(), {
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
    dpopPrivateKey
  };
};

const loginWith = async (endpoints: AuthEndpoints, options: LoginOptions = {}): Promise<LoginResult> => {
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
  // Account switching is done by the launcher with prompt=login plus https://www.epicgames.com/id/api/logout?logout_hint=<accountId>&redirect_uri=<authorize URL>.
  print('Open this URL in your browser to sign in to Epic Games:');
  print(authorizeUrl.toString());
  print(altLogin ? 'After signing in, paste the full callback URL from your browser address bar:' : 'Waiting for authorization...');
  const code = listener
    ? await listener.wait.finally(() => listener.close())
    : await readAltCallback(stdin, redirectUri, state, print, timeoutMs);

  // token_type=eas is the launcher browser flow; the EG1 token comes from exchanging its code.
  // Device-code flows exist for headless multi-account login but need a client with different permissions.
  // Exchange codes can be PKCE-bound (codeChallenge/codeChallengeMethod on /oauth/exchange plus code_verifier here); not enabled because the risk is unverified.
  const eas = await tokenRequest(
    endpoints,
    { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, token_type: 'eas' },
    privateKey
  );
  const exchange = await exchangeCode(endpoints, eas.grant.accessToken);
  const { grant } = await tokenRequest(
    endpoints,
    { grant_type: 'exchange_code', exchange_code: exchange, token_type: 'eg1' },
    privateKey,
    eas.nonce
  );
  if (eas.grant.accountId && grant.accountId && eas.grant.accountId !== grant.accountId) {
    throw new Error('EAS and EG1 account ids do not match');
  }

  if (!grant.accountId || !grant.refreshToken) {
    throw new Error('EG1 token response is missing required fields');
  }

  const profile = await requestJson<AccountProfile>(
    `${endpoints.accountBase}/account/api/public/account/${encodeURIComponent(grant.accountId)}`,
    { headers: { 'Authorization': `Bearer ${grant.accessToken}`, 'Accept': 'application/json', 'User-Agent': API_UA } }
  ).catch(() => undefined);
  return {
    accountId: grant.accountId,
    session: buildSession(grant, eas.grant.displayName, profile, locale, pem)
  };
};

const refreshWith = async (endpoints: AuthEndpoints, session: AccountSession): Promise<AccountSession> => {
  if (!session.refreshToken) {
    throw new AuthExpiredError('Refresh token is empty');
  }

  const privateKey = createPrivateKey(session.dpopPrivateKey);
  let grant: TokenGrant;
  try {
    ({ grant } = await tokenRequest(
      endpoints,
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
    expiresAt: grant.expiresAt
  };
};

const ensureFreshWith = async (endpoints: AuthEndpoints, session: AccountSession): Promise<AccountSession> => {
  const expiresAt = Date.parse(session.expiresAt);
  if (session.accessToken && !Number.isNaN(expiresAt) && expiresAt - REFRESH_MARGIN_MS > Date.now()) {
    return session;
  }

  return refreshWith(endpoints, session);
};

/**
 * Create an auth flow bound to the given endpoints and retry policy.
 *
 * @param overrides Endpoint or retry overrides; defaults target production endpoints.
 * @returns Login, refresh, and ensureFresh operations for one auth client instance.
 */
export const createAuth = (overrides: Partial<AuthEndpoints> = {}) => {
  const endpoints: AuthEndpoints = { ...DEFAULT_ENDPOINTS, ...overrides };
  return {
    login: (options: LoginOptions = {}) => loginWith(endpoints, options),
    refresh: (session: AccountSession) => refreshWith(endpoints, session),
    ensureFresh: (session: AccountSession) => ensureFreshWith(endpoints, session)
  };
};

const defaultAuth = createAuth();

/**
 * Run the SISU PKCE login flow and return a new EG1 account session.
 * The authorize URL is only printed; no browser is opened automatically.
 *
 * @param options - Login configuration such as alternative login, locale, and timeout.
 * @returns The Epic account id and new session.
 */
export const login = (options: LoginOptions = {}): Promise<LoginResult> => defaultAuth.login(options);

/**
 * Rotate the EG1 refresh token and return an updated session preserving profile and DPoP key.
 *
 * @param session - Existing stored account session.
 * @returns Updated session with rotated tokens.
 * @throws {AuthExpiredError} When the refresh token is empty or no longer valid.
 */
export const refresh = (session: AccountSession): Promise<AccountSession> => defaultAuth.refresh(session);

/**
 * Refresh the session when its access token is missing or expires within the margin.
 *
 * @param session - Current account session.
 * @returns The same session when still fresh, otherwise a refreshed session.
 */
export const ensureFresh = (session: AccountSession): Promise<AccountSession> => defaultAuth.ensureFresh(session);
