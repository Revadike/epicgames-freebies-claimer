import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HttpError, httpError, parseError } from '../src/errors.ts';
import { request, requestJson } from '../src/http.ts';
import { startServer } from './helpers.ts';

describe('request and requestJson', () => {
  it('performs a JSON GET with headers and returns the parsed body', async () => {
    const server = await startServer((_request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ok: true, items: [1, 2] }));
    });
    try {
      const data = await requestJson<{ ok: boolean; items: number[] }>(`${server.url}/items?x=1`, {
        headers: { 'X-Test': 'yes' }
      });
      assert.deepEqual(data, { ok: true, items: [1, 2] });
      const seen = server.requests[0];
      assert.ok(seen);
      assert.equal(seen.method, 'GET');
      assert.equal(seen.url, '/items?x=1');
      assert.equal(seen.headers['x-test'], 'yes');
    } finally {
      await server.close();
    }
  });

  it('sends a POST body with the requested method and headers', async () => {
    const server = await startServer((_request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end('{"saved":true}');
    });
    try {
      const data = await requestJson<{ saved: boolean }>(`${server.url}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"a":1}'
      });
      assert.deepEqual(data, { saved: true });
      const seen = server.requests[0];
      assert.ok(seen);
      assert.equal(seen.method, 'POST');
      assert.equal(seen.body, '{"a":1}');
      assert.equal(seen.headers['content-type'], 'application/json');
    } finally {
      await server.close();
    }
  });

  it('retries GET requests on 503 and succeeds on a later attempt', async () => {
    let attempts = 0;
    const server = await startServer((_request, response) => {
      attempts += 1;
      if (attempts === 1) {
        response.statusCode = 503;
        response.end('busy');
        return;
      }

      response.end('{"ok":true}');
    });
    try {
      const data = await requestJson<{ ok: boolean }>(`${server.url}/retry`, { retryDelays: [5, 5] });
      assert.deepEqual(data, { ok: true });
      assert.equal(attempts, 2);
    } finally {
      await server.close();
    }
  });

  it('returns the last response after exhausting GET retries', async () => {
    let attempts = 0;
    const server = await startServer((_request, response) => {
      attempts += 1;
      response.statusCode = 503;
      response.end('still down');
    });
    try {
      const response = await request(`${server.url}/fail`, { retryDelays: [1, 1] });
      assert.equal(response.status, 503);
      assert.equal(response.text, 'still down');
      assert.equal(attempts, 3);
    } finally {
      await server.close();
    }
  });

  it('never retries POST 500 responses by default and honors an empty retry list', async () => {
    let postAttempts = 0;
    const postServer = await startServer((_request, response) => {
      postAttempts += 1;
      response.statusCode = 500;
      response.end('oops');
    });
    try {
      const response = await request(`${postServer.url}/post`, { method: 'POST', body: 'data' });
      assert.equal(response.status, 500);
      assert.equal(postAttempts, 1);
    } finally {
      await postServer.close();
    }

    let getAttempts = 0;
    const getServer = await startServer((_request, response) => {
      getAttempts += 1;
      response.statusCode = 500;
      response.end('oops');
    });
    try {
      const response = await request(`${getServer.url}/get`, { retryDelays: [] });
      assert.equal(response.status, 500);
      assert.equal(getAttempts, 1);
    } finally {
      await getServer.close();
    }
  });

  it('honors Retry-After on 429 instead of the configured retry delay', async () => {
    let attempts = 0;
    const server = await startServer((_request, response) => {
      attempts += 1;
      if (attempts === 1) {
        response.statusCode = 429;
        response.setHeader('Retry-After', '0');
        response.end('slow down');
        return;
      }

      response.end('{"ok":true}');
    });
    try {
      const started = Date.now();
      const data = await requestJson<{ ok: boolean }>(`${server.url}/rate`, { retryDelays: [5000] });
      assert.deepEqual(data, { ok: true });
      assert.equal(attempts, 2);
      assert.ok(Date.now() - started < 2000);
    } finally {
      await server.close();
    }
  });

  it('honors Retry-After on 503 instead of the configured retry delay', async () => {
    let attempts = 0;
    const server = await startServer((_request, response) => {
      attempts += 1;
      if (attempts === 1) {
        response.statusCode = 503;
        response.setHeader('Retry-After', '0');
        response.end('unavailable');
        return;
      }

      response.end('{"ok":true}');
    });
    try {
      const started = Date.now();
      const data = await requestJson<{ ok: boolean }>(`${server.url}/unavailable`, { retryDelays: [5000] });
      assert.deepEqual(data, { ok: true });
      assert.equal(attempts, 2);
      assert.ok(Date.now() - started < 2000);
    } finally {
      await server.close();
    }
  });

  it('throws HttpError with parsed code, message, status, and body on non-2xx', async () => {
    const payload = '{"errorCode":"invalid_grant","errorMessage":"Token expired"}';
    const server = await startServer((_request, response) => {
      response.statusCode = 401;
      response.end(payload);
    });
    try {
      await assert.rejects(requestJson(`${server.url}/token`, { retryDelays: [] }), (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.name, 'HttpError');
        assert.equal(error.status, 401);
        assert.equal(error.code, 'invalid_grant');
        assert.match(error.message, /Request failed \(HTTP 401\): Token expired/);
        assert.equal(error.body, payload);
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it('throws HttpError for invalid JSON on a 2xx response', async () => {
    const server = await startServer((_request, response) => {
      response.end('not json');
    });
    try {
      await assert.rejects(requestJson(`${server.url}/bad`), (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.status, 200);
        assert.match(error.message, /Invalid JSON response \(HTTP 200\)/);
        assert.equal(error.body, 'not json');
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it('timeout errors include only the method and origin, never path or query', async () => {
    const server = await startServer(() => {
      // Deliberately never respond so the client times out.
    });
    try {
      await assert.rejects(
        request(`${server.url}/account/secret-account?token=secret-token`, { timeoutMs: 50, retryDelays: [] }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /^Request timed out after 50ms: GET http:\/\/127\.0\.0\.1:\d+$/);
          assert.equal(error.message.includes('/account'), false);
          assert.equal(error.message.includes('secret'), false);
          return true;
        }
      );
    } finally {
      await server.close();
    }
  });

  it('enforces a total deadline when headers arrive but the body never finishes', async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write('{"partial":');
      // Deliberately never end the response so the client times out while reading the body.
    });
    try {
      await assert.rejects(
        request(`${server.url}/account/secret-account?token=secret-token`, { timeoutMs: 50, retryDelays: [] }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /^Request timed out after 50ms: GET http:\/\/127\.0\.0\.1:\d+$/);
          assert.equal(error.message.includes('/account'), false);
          assert.equal(error.message.includes('secret'), false);
          return true;
        }
      );
    } finally {
      await server.close();
    }
  });

  it('rejects promptly when the request signal aborts and does not retry', async () => {
    const controller = new AbortController();
    const server = await startServer(() => {
      controller.abort();
    });
    try {
      const started = Date.now();
      await assert.rejects(
        request(`${server.url}/abort`, { signal: controller.signal, retryDelays: [1000, 1000] }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.name, 'AbortError');
          return true;
        }
      );
      assert.equal(server.requests.length, 1);
      assert.ok(Date.now() - started < 1000);
    } finally {
      await server.close();
    }
  });

  it('rejects unsupported protocols', async () => {
    await assert.rejects(request('ftp://example.test/file'), /Unsupported protocol: ftp:/);
  });
});

describe('parseError and httpError', () => {
  it('parses Epic and plain-text error bodies', () => {
    assert.deepEqual(parseError(''), { code: '', message: '' });
    assert.deepEqual(parseError('   '), { code: '', message: '' });
    assert.deepEqual(parseError('{"errorCode":"invalid_grant","errorMessage":"Expired"}'), {
      code: 'invalid_grant',
      message: 'Expired'
    });
    assert.deepEqual(parseError('{"error":"use_dpop_nonce","error_description":"Nonce required"}'), {
      code: 'use_dpop_nonce',
      message: 'Nonce required'
    });
    assert.deepEqual(parseError('{"numericErrorCode":1013,"message":"Please login"}'), {
      code: '1013',
      message: 'Please login'
    });
    assert.deepEqual(parseError('{"numericErrorCode":"42"}'), { code: '42', message: '' });
    assert.deepEqual(parseError('  plain error text  '), { code: '', message: 'plain error text' });
    assert.deepEqual(parseError('[1,2]'), { code: '', message: '[1,2]' });
    assert.equal(parseError('x'.repeat(400)).message.length, 300);
  });

  it('builds HttpError instances with optional context and parsed details', () => {
    const body = '{"errorCode":"bad","errorMessage":"Broken"}';
    const error = httpError({ status: 400, headers: {}, text: body }, 'Claim');
    assert.ok(error instanceof HttpError);
    assert.equal(error.message, 'Claim: Request failed (HTTP 400): Broken');
    assert.equal(error.status, 400);
    assert.equal(error.code, 'bad');
    assert.equal(error.body, body);

    const plain = httpError({ status: 500, headers: {}, text: '' });
    assert.equal(plain.message, 'Request failed (HTTP 500)');
    assert.equal(plain.code, '');
  });
});
