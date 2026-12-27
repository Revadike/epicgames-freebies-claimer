import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Logger } from '../src/logger.ts';
import { DEFAULT_CONFIG } from '../src/storage.ts';
import type { Config } from '../src/types.ts';
import { checkForUpdate, compareSemver, isNewer, parseSemver } from '../src/update.ts';

interface RecordingLogger extends Logger {
  infos: string[];
  warns: string[];
  errors: string[];
}

const makeLogger = (): RecordingLogger => {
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

const makeConfig = (overrides: Partial<Config> = {}): Config => ({ ...DEFAULT_CONFIG, ...overrides });

const startServer = async (handler: (headers: IncomingHttpHeaders, response: ServerResponse) => void) => {
  const server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    incoming.on('end', () => handler(incoming.headers, response));
    incoming.resume();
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
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
};

const restoreEnv = (name: string, value: string | undefined): void => {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
};

describe('semver helpers', () => {
  it('parses v-prefixed versions, prereleases, and build metadata', () => {
    assert.deepEqual(parseSemver('2.0.0'), { major: 2, minor: 0, patch: 0, prerelease: '' });
    assert.deepEqual(parseSemver(' v1.2.3-beta.1+build.5 '), { major: 1, minor: 2, patch: 3, prerelease: 'beta.1' });
    assert.deepEqual(parseSemver('V10.20.30'), { major: 10, minor: 20, patch: 30, prerelease: '' });
    assert.deepEqual(parseSemver('1.2.3+build'), { major: 1, minor: 2, patch: 3, prerelease: '' });
  });

  it('returns null for malformed versions', () => {
    for (const value of ['', '1.2', '1.2.3.4', 'abc', '1.2.x', '1.2.3-']) {
      assert.equal(parseSemver(value), null);
    }
  });

  it('compares core versions and treats malformed input as equal', () => {
    assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
    assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
    assert.equal(compareSemver('1.2.3', '1.2.4'), -1);
    assert.equal(compareSemver('v1.2.3', '1.2.3+build'), 0);
    assert.equal(compareSemver('bad', '1.0.0'), 0);
    assert.equal(compareSemver('1.0.0', 'bad'), 0);
  });

  it('orders prereleases before releases using semver identifiers', () => {
    assert.equal(compareSemver('1.0.0-beta', '1.0.0'), -1);
    assert.equal(compareSemver('1.0.0', '1.0.0-beta'), 1);
    assert.equal(compareSemver('1.0.0-beta.1', '1.0.0-beta.2'), -1);
    assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta.10'), -1);
    assert.equal(compareSemver('1.0.0-beta', '1.0.0-beta.1'), -1);
    assert.equal(compareSemver('1.0.0-alpha', '1.0.0-beta'), -1);
    assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha'), 1);
  });

  it('reports only strictly newer valid remote versions', () => {
    assert.equal(isNewer('v2.0.1', '2.0.0'), true);
    assert.equal(isNewer('2.0.0', 'v2.0.0'), false);
    assert.equal(isNewer('2.0.0-beta', '2.0.0'), false);
    assert.equal(isNewer('2.0.0', '2.0.0-beta'), true);
    assert.equal(isNewer('not-a-version', '2.0.0'), false);
    assert.equal(isNewer('2.0.1', 'not-a-version'), false);
  });
});

describe('checkForUpdate', () => {
  let tempDir = '';
  let previousDataDir: string | undefined;
  let previousDisable: string | undefined;
  let previousActions: string | undefined;
  let previousToken: string | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(import.meta.dirname, '.tmp-update-'));
    previousDataDir = process.env.EFC_DATA_DIR;
    previousDisable = process.env.EFC_DISABLE_UPDATE_CHECK;
    previousActions = process.env.GITHUB_ACTIONS;
    previousToken = process.env.EFC_GITHUB_TOKEN;
    process.env.EFC_DATA_DIR = tempDir;
    delete process.env.EFC_DISABLE_UPDATE_CHECK;
    delete process.env.GITHUB_ACTIONS;
    delete process.env.EFC_GITHUB_TOKEN;
  });

  afterEach(async () => {
    restoreEnv('EFC_DATA_DIR', previousDataDir);
    restoreEnv('EFC_DISABLE_UPDATE_CHECK', previousDisable);
    restoreEnv('GITHUB_ACTIONS', previousActions);
    restoreEnv('EFC_GITHUB_TOKEN', previousToken);
    await rm(tempDir, { recursive: true, force: true });
  });

  it('warns once for a newer release and caches the result for 24 hours', async () => {
    let hits = 0;
    const server = await startServer((_headers, response) => {
      hits += 1;
      response.setHeader('ETag', '"etag-1"');
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://example.test/releases/v9.9.9' }));
    });
    try {
      const logger = makeLogger();
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${server.url}/latest`);
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${server.url}/latest`);
      assert.equal(hits, 1);
      assert.deepEqual(logger.warns, [
        'There is a new release available (v9.9.9): https://example.test/releases/v9.9.9'
      ]);

      const cachePath = join(tempDir, 'update-check.json');
      const cache = JSON.parse(await readFile(cachePath, 'utf8')) as Record<string, unknown>;
      assert.equal(cache.etag, '"etag-1"');
      assert.equal(cache.latestTag, 'v9.9.9');
      assert.equal(cache.releaseUrl, 'https://example.test/releases/v9.9.9');
      assert.equal(cache.notifiedTag, 'v9.9.9');

      cache.checkedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      await writeFile(cachePath, JSON.stringify(cache), 'utf8');
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${server.url}/latest`);
      assert.equal(hits, 2);
      assert.equal(logger.warns.length, 1);
    } finally {
      await server.close();
    }
  });

  it('handles a 304 response with the cached ETag without warning', async () => {
    let hits = 0;
    let seenHeaders: IncomingHttpHeaders | undefined;
    const server = await startServer((headers, response) => {
      hits += 1;
      seenHeaders = headers;
      response.statusCode = 304;
      response.end();
    });
    try {
      const cachePath = join(tempDir, 'update-check.json');
      await writeFile(
        cachePath,
        JSON.stringify({
          checkedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
          etag: '"old-etag"',
          latestTag: 'v2.1.0',
          releaseUrl: 'https://example.test/release'
        }),
        'utf8'
      );
      const logger = makeLogger();
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${server.url}/latest`);
      assert.equal(hits, 1);
      assert.equal(seenHeaders?.['if-none-match'], '"old-etag"');
      assert.deepEqual(logger.warns, []);
      const cache = JSON.parse(await readFile(cachePath, 'utf8')) as Record<string, unknown>;
      assert.equal(cache.etag, '"old-etag"');
      assert.equal(cache.latestTag, 'v2.1.0');
      assert.ok(Date.parse(String(cache.checkedAt)) > Date.now() - 5000);
    } finally {
      await server.close();
    }
  });

  it('records x-ratelimit-reset and retry-after rate limits and skips follow-up checks', async () => {
    const resetSeconds = Math.floor(Date.now() / 1000) + 3600;
    let resetHits = 0;
    const resetServer = await startServer((_headers, response) => {
      resetHits += 1;
      response.statusCode = 403;
      response.setHeader('x-ratelimit-reset', String(resetSeconds));
      response.end('rate limited');
    });
    try {
      const logger = makeLogger();
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${resetServer.url}/latest`);
      assert.equal(resetHits, 1);
      assert.deepEqual(logger.warns, ['Failed to check for updates (HTTP 403)']);
      const cache = JSON.parse(await readFile(join(tempDir, 'update-check.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(cache.rateLimitedUntil, new Date(resetSeconds * 1000).toISOString());
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${resetServer.url}/latest`);
      assert.equal(resetHits, 1);
    } finally {
      await resetServer.close();
    }

    const retryDir = await mkdtemp(join(import.meta.dirname, '.tmp-update-'));
    try {
      process.env.EFC_DATA_DIR = retryDir;
      const before = Date.now();
      const retryServer = await startServer((_headers, response) => {
        response.statusCode = 429;
        response.setHeader('Retry-After', '120');
        response.end('slow down');
      });
      try {
        const logger = makeLogger();
        await checkForUpdate(makeConfig(), logger, '2.0.0', `${retryServer.url}/latest`);
        assert.deepEqual(logger.warns, ['Failed to check for updates (HTTP 429)']);
        const cache = JSON.parse(await readFile(join(retryDir, 'update-check.json'), 'utf8')) as Record<string, unknown>;
        const until = Date.parse(String(cache.rateLimitedUntil));
        assert.ok(until >= before + 119_000 && until <= Date.now() + 121_000);
      } finally {
        await retryServer.close();
      }
    } finally {
      process.env.EFC_DATA_DIR = tempDir;
      await rm(retryDir, { recursive: true, force: true });
    }
  });

  it('warns and caches on non-2xx failures and malformed JSON without throwing', async () => {
    const statusServer = await startServer((_headers, response) => {
      response.statusCode = 500;
      response.end('broken');
    });
    try {
      const logger = makeLogger();
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${statusServer.url}/latest`);
      assert.deepEqual(logger.warns, ['Failed to check for updates (HTTP 500)']);
      const cache = JSON.parse(await readFile(join(tempDir, 'update-check.json'), 'utf8')) as Record<string, unknown>;
      assert.ok(Date.parse(String(cache.checkedAt)) > Date.now() - 5000);
    } finally {
      await statusServer.close();
    }

    const jsonDir = await mkdtemp(join(import.meta.dirname, '.tmp-update-'));
    try {
      process.env.EFC_DATA_DIR = jsonDir;
      const jsonServer = await startServer((_headers, response) => {
        response.end('{not json');
      });
      try {
        const logger = makeLogger();
        await checkForUpdate(makeConfig(), logger, '2.0.0', `${jsonServer.url}/latest`);
        assert.equal(logger.warns.length, 1);
        assert.match(logger.warns[0] ?? '', /^Failed to check for updates \(/);
        const cache = JSON.parse(await readFile(join(jsonDir, 'update-check.json'), 'utf8')) as Record<string, unknown>;
        assert.ok(cache.checkedAt);
      } finally {
        await jsonServer.close();
      }
    } finally {
      process.env.EFC_DATA_DIR = tempDir;
      await rm(jsonDir, { recursive: true, force: true });
    }
  });

  it('skips the check when disabled by config, env, or GitHub Actions', async () => {
    let hits = 0;
    const server = await startServer((_headers, response) => {
      hits += 1;
      response.end(JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://example.test/release' }));
    });
    try {
      const logger = makeLogger();
      await checkForUpdate(makeConfig({ checkForUpdates: false }), logger, '2.0.0', `${server.url}/latest`);
      process.env.EFC_DISABLE_UPDATE_CHECK = '1';
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${server.url}/latest`);
      delete process.env.EFC_DISABLE_UPDATE_CHECK;
      process.env.GITHUB_ACTIONS = 'true';
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${server.url}/latest`);
      assert.equal(hits, 0);
      assert.deepEqual(logger.warns, []);
    } finally {
      delete process.env.EFC_DISABLE_UPDATE_CHECK;
      delete process.env.GITHUB_ACTIONS;
      await server.close();
    }
  });

  it('sends GitHub API headers and an optional bearer token', async () => {
    let seenHeaders: IncomingHttpHeaders | undefined;
    const server = await startServer((headers, response) => {
      seenHeaders = headers;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ tag_name: 'v2.0.0', html_url: 'https://example.test/release' }));
    });
    try {
      process.env.EFC_GITHUB_TOKEN = 'synthetic-token';
      const logger = makeLogger();
      await checkForUpdate(makeConfig(), logger, '2.0.0', `${server.url}/latest`);
      assert.equal(seenHeaders?.authorization, 'Bearer synthetic-token');
      assert.match(String(seenHeaders?.['user-agent']), /^epicgames-freebies-claimer\/2\.0\.0 /);
      assert.equal(seenHeaders?.accept, 'application/vnd.github+json');
      assert.equal(seenHeaders?.['x-github-api-version'], '2022-11-28');
      assert.deepEqual(logger.warns, []);
    } finally {
      await server.close();
    }
  });

  it('warns without throwing on network errors', async () => {
    const server = await startServer((_headers, response) => {
      response.end();
    });
    const deadUrl = `${server.url}/latest`;
    await server.close();
    const logger = makeLogger();
    await checkForUpdate(makeConfig(), logger, '2.0.0', deadUrl);
    assert.equal(logger.warns.length, 1);
    assert.match(logger.warns[0] ?? '', /^Failed to check for updates \(/);
    const cache = JSON.parse(await readFile(join(tempDir, 'update-check.json'), 'utf8')) as Record<string, unknown>;
    assert.ok(cache.checkedAt);
  });
});
