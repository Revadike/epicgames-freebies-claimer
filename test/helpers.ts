import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'node:test';
import type { Logger } from '../src/logger.ts';
import { DEFAULT_CONFIG, setDataDir } from '../src/storage.ts';
import type { AccountSession, Config, FreeGame } from '../src/types.ts';

interface RecordingLogger extends Logger {
  infos: string[];
  warns: string[];
  errors: string[];
}

export const makeLogger = (): RecordingLogger => {
  const infos: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  return {
    infos,
    warns,
    errors,
    info: (message) => infos.push(message),
    warn: (message) => warns.push(message),
    error: (message) => errors.push(message)
  };
};

export const makeSession = (overrides: Partial<AccountSession> = {}): AccountSession => ({
  email: 'player@example.test',
  displayName: 'Player',
  country: 'US',
  locale: 'en-US',
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  refreshExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  dpopPrivateKey: 'not-a-key',
  ...overrides
});

export const makeConfig = (overrides: Partial<Config> = {}): Config => ({ ...DEFAULT_CONFIG, ...overrides });

export const makeGame = (overrides: Partial<FreeGame> = {}): FreeGame => ({
  title: 'Game',
  namespace: 'weekly-ns',
  offerId: 'weekly-offer',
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

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

type ServerHandler = (request: CapturedRequest, response: ServerResponse) => void;

export const startServer = async (handler: ServerHandler) => {
  const requests: CapturedRequest[] = [];
  const server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const captured: CapturedRequest = {
        method: incoming.method ?? '',
        url: incoming.url ?? '',
        headers: incoming.headers,
        body: Buffer.concat(chunks).toString('utf8')
      };
      requests.push(captured);
      handler(captured, response);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local test server');
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
};

export const makeTempDir = (prefix: string): Promise<string> => mkdtemp(join(tmpdir(), prefix));

export const useTempDataDir = (prefix: string): { readonly path: string } => {
  const state = { path: '' };
  beforeEach(async () => {
    state.path = await makeTempDir(prefix);
    setDataDir(state.path);
  });
  afterEach(async () => {
    setDataDir(undefined);
    await rm(state.path, { recursive: true, force: true });
  });
  return state;
};
