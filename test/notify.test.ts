import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { describe, it } from 'node:test';
import type { Logger } from '../src/logger.ts';
import { sendNotifications } from '../src/notify.ts';

interface ReceivedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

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

const startServer = async (status: number) => {
  const requests: ReceivedRequest[] = [];
  const server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      requests.push({
        method: incoming.method ?? '',
        url: incoming.url ?? '',
        headers: incoming.headers,
        body: Buffer.concat(chunks).toString('utf8')
      });
      response.statusCode = status;
      response.end(status >= 200 && status < 300 ? 'ok' : 'fail');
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

describe('sendNotifications', () => {
  it('posts JSON payloads with a combined title and logs success without the webhook URL', async () => {
    const server = await startServer(200);
    try {
      const logger = makeLogger();
      await sendNotifications(
        { webhookUrl: `${server.url}/hook/super-secret-token`, webhookFormat: 'json' },
        ['line one', 'line two'],
        '2.0.0',
        logger
      );
      assert.equal(server.requests.length, 1);
      const request = server.requests[0];
      assert.ok(request);
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/hook/super-secret-token');
      assert.equal(request.headers['content-type'], 'application/json');
      assert.equal(request.headers['user-agent'], 'epicgames-freebies-claimer/2.0.0');
      assert.deepEqual(JSON.parse(request.body), { text: 'Epicgames Freebies Claimer 2.0.0\nline one\nline two' });
      assert.deepEqual(logger.infos, ['Push notification sent']);
      assert.deepEqual(logger.warns, []);
      assert.equal([...logger.infos, ...logger.warns].join('\n').includes('super-secret-token'), false);
    } finally {
      await server.close();
    }
  });

  it('posts text payloads with the Title header and logs success', async () => {
    const server = await startServer(200);
    try {
      const logger = makeLogger();
      await sendNotifications(
        { webhookUrl: `${server.url}/hook`, webhookFormat: 'text' },
        ['line one', 'line two'],
        '2.0.0',
        logger
      );
      assert.equal(server.requests.length, 1);
      const request = server.requests[0];
      assert.ok(request);
      assert.equal(request.headers['content-type'], 'text/plain');
      assert.equal(request.headers.title, 'Epicgames Freebies Claimer 2.0.0');
      assert.equal(request.body, 'line one\nline two');
      assert.deepEqual(logger.infos, ['Push notification sent']);
    } finally {
      await server.close();
    }
  });

  it('skips requests when messages are empty or no webhook is configured', async () => {
    const server = await startServer(200);
    try {
      const logger = makeLogger();
      await sendNotifications({ webhookUrl: `${server.url}/hook`, webhookFormat: 'json' }, [], '2.0.0', logger);
      await sendNotifications({ webhookUrl: null, webhookFormat: 'json' }, ['line'], '2.0.0', logger);
      assert.equal(server.requests.length, 0);
      assert.deepEqual(logger.infos, []);
      assert.deepEqual(logger.warns, []);
    } finally {
      await server.close();
    }
  });

  it('warns on non-2xx responses without throwing or logging the URL', async () => {
    const server = await startServer(500);
    try {
      const logger = makeLogger();
      await sendNotifications(
        { webhookUrl: `${server.url}/hook/super-secret-token`, webhookFormat: 'json' },
        ['line'],
        '2.0.0',
        logger
      );
      assert.deepEqual(logger.infos, []);
      assert.deepEqual(logger.warns, ['Failed to send push notification (HTTP 500)']);
      assert.equal(logger.warns.join('\n').includes('super-secret-token'), false);
    } finally {
      await server.close();
    }
  });

  it('warns on transport errors without throwing or leaking the webhook URL', async () => {
    const server = await startServer(200);
    const deadUrl = `${server.url}/hook/super-secret-token`;
    await server.close();
    const logger = makeLogger();
    await sendNotifications({ webhookUrl: deadUrl, webhookFormat: 'json' }, ['line'], '2.0.0', logger);
    assert.equal(logger.warns.length, 1);
    assert.match(logger.warns[0] ?? '', /^Failed to send push notification \(/);
    assert.equal(logger.warns[0]?.includes('super-secret-token'), false);
    assert.equal(logger.warns[0]?.includes('/hook'), false);
  });

  it('warns on unsupported webhook protocols without leaking credentials', async () => {
    const logger = makeLogger();
    await sendNotifications(
      { webhookUrl: 'ftp://user:secret@example.invalid/hook', webhookFormat: 'json' },
      ['line'],
      '2.0.0',
      logger
    );
    assert.deepEqual(logger.warns, ['Failed to send push notification (Unsupported protocol: ftp:)']);
  });
});
