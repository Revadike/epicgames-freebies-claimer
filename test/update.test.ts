import assert from 'node:assert/strict';
import type { IncomingHttpHeaders } from 'node:http';
import { describe, it } from 'node:test';
import { checkForUpdate, compareSemver, isNewer, parseSemver } from '../src/update.ts';
import { makeConfig, makeLogger, startServer } from './helpers.ts';

describe('semver helpers', () => {
  it('parses valid versions and returns null for malformed ones', () => {
    assert.deepEqual(parseSemver('2.0.0'), { major: 2, minor: 0, patch: 0, prerelease: '' });
    assert.deepEqual(parseSemver(' v1.2.3-beta.1+build.5 '), { major: 1, minor: 2, patch: 3, prerelease: 'beta.1' });
    assert.deepEqual(parseSemver('V10.20.30'), { major: 10, minor: 20, patch: 30, prerelease: '' });
    assert.deepEqual(parseSemver('1.2.3+build'), { major: 1, minor: 2, patch: 3, prerelease: '' });
    for (const value of ['', '1.2', '1.2.3.4', 'abc', '1.2.x', '1.2.3-']) {
      assert.equal(parseSemver(value), null);
    }
  });

  it('orders releases and prereleases using semver identifiers', () => {
    assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
    assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
    assert.equal(compareSemver('1.2.3', '1.2.4'), -1);
    assert.equal(compareSemver('v1.2.3', '1.2.3+build'), 0);
    assert.equal(compareSemver('bad', '1.0.0'), 0);
    assert.equal(compareSemver('1.0.0', 'bad'), 0);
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
  it('warns for a newer release and stays silent for the same or older release', async () => {
    let tag = 'v9.9.9';
    const server = await startServer((_request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ tag_name: tag, html_url: `https://example.test/releases/${tag}` }));
    });
    try {
      const logger = makeLogger();
      await checkForUpdate(makeConfig(), logger, '2.0.0', { apiUrl: `${server.url}/latest` });
      assert.deepEqual(logger.warns, [
        'There is a new release available (v9.9.9): https://example.test/releases/v9.9.9'
      ]);

      tag = 'v2.0.0';
      await checkForUpdate(makeConfig(), logger, '2.0.0', { apiUrl: `${server.url}/latest` });
      tag = 'v1.9.0';
      await checkForUpdate(makeConfig(), logger, '2.0.0', { apiUrl: `${server.url}/latest` });
      assert.equal(logger.warns.length, 1);
    } finally {
      await server.close();
    }
  });

  it('warns without throwing on failed or malformed responses', async () => {
    for (const status of [500, 429]) {
      const server = await startServer((_request, response) => {
        response.statusCode = status;
        response.end('failed');
      });
      try {
        const logger = makeLogger();
        await checkForUpdate(makeConfig(), logger, '2.0.0', { apiUrl: `${server.url}/latest` });
        assert.deepEqual(logger.warns, [`Failed to check for updates (HTTP ${status})`]);
      } finally {
        await server.close();
      }
    }

    const malformed = await startServer((_request, response) => {
      response.end('{not json');
    });
    try {
      const logger = makeLogger();
      await checkForUpdate(makeConfig(), logger, '2.0.0', { apiUrl: `${malformed.url}/latest` });
      assert.equal(logger.warns.length, 1);
      assert.match(logger.warns[0] ?? '', /^Failed to check for updates \(/);
    } finally {
      await malformed.close();
    }
  });

  it('returns silently without warning when aborted before or during the request', async () => {
    let hits = 0;
    const server = await startServer((_request, response) => {
      hits += 1;
      response.end(JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://example.test/release' }));
    });
    try {
      const preAborted = new AbortController();
      preAborted.abort();
      const logger = makeLogger();
      await checkForUpdate(makeConfig(), logger, '2.0.0', {
        apiUrl: `${server.url}/latest`,
        signal: preAborted.signal
      });
      assert.equal(hits, 0);
      assert.deepEqual(logger.warns, []);
    } finally {
      await server.close();
    }

    let resolveStarted = (): void => {};
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let inFlightHits = 0;
    const hangServer = await startServer(() => {
      inFlightHits += 1;
      resolveStarted();
    });
    try {
      const controller = new AbortController();
      const logger = makeLogger();
      const pending = checkForUpdate(makeConfig(), logger, '2.0.0', {
        apiUrl: `${hangServer.url}/latest`,
        signal: controller.signal
      });
      await started;
      controller.abort();
      await pending;
      assert.equal(inFlightHits, 1);
      assert.deepEqual(logger.warns, []);
    } finally {
      await hangServer.close();
    }
  });

  it('skips the check when disabled by config', async () => {
    let hits = 0;
    const server = await startServer((_request, response) => {
      hits += 1;
      response.end(JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://example.test/release' }));
    });
    try {
      const logger = makeLogger();
      await checkForUpdate(makeConfig({ checkForUpdates: false }), logger, '2.0.0', { apiUrl: `${server.url}/latest` });
      assert.equal(hits, 0);
      assert.deepEqual(logger.warns, []);
    } finally {
      await server.close();
    }
  });

  it('sends GitHub API headers without authorization', async () => {
    let seenHeaders: IncomingHttpHeaders | undefined;
    const server = await startServer((request, response) => {
      seenHeaders = request.headers;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ tag_name: 'v2.0.0', html_url: 'https://example.test/release' }));
    });
    try {
      const logger = makeLogger();
      await checkForUpdate(makeConfig(), logger, '2.0.0', { apiUrl: `${server.url}/latest` });
      assert.equal(seenHeaders?.authorization, undefined);
      assert.equal(seenHeaders?.['if-none-match'], undefined);
      assert.match(String(seenHeaders?.['user-agent']), /^epicgames-freebies-claimer\/2\.0\.0 /);
      assert.equal(seenHeaders?.accept, 'application/vnd.github+json');
      assert.equal(seenHeaders?.['x-github-api-version'], '2022-11-28');
      assert.deepEqual(logger.warns, []);
    } finally {
      await server.close();
    }
  });

  it('warns without throwing on network errors', async () => {
    const server = await startServer((_request, response) => {
      response.end();
    });
    const deadUrl = `${server.url}/latest`;
    await server.close();
    const logger = makeLogger();
    await checkForUpdate(makeConfig(), logger, '2.0.0', { apiUrl: deadUrl });
    assert.equal(logger.warns.length, 1);
    assert.match(logger.warns[0] ?? '', /^Failed to check for updates \(/);
  });
});
