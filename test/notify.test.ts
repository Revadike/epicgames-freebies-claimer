import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sendNotifications } from '../src/notify.ts';
import { makeLogger, startServer } from './helpers.ts';

describe('sendNotifications', () => {
  it('posts JSON payloads with a combined title and logs success without the webhook URL', async () => {
    const server = await startServer((_request, response) => {
      response.statusCode = 200;
      response.end('ok');
    });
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
    const server = await startServer((_request, response) => {
      response.statusCode = 200;
      response.end('ok');
    });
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
    const server = await startServer((_request, response) => {
      response.statusCode = 200;
      response.end('ok');
    });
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
    const server = await startServer((_request, response) => {
      response.statusCode = 500;
      response.end('fail');
    });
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
    const server = await startServer((_request, response) => {
      response.statusCode = 200;
      response.end('ok');
    });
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
