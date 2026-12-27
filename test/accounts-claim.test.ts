import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { listAccounts, refreshAccount, refreshAccounts, removeAccount } from '../src/accounts.ts';
import { runAccount, runAccounts } from '../src/claim.ts';
import type { Logger } from '../src/logger.ts';
import { DEFAULT_CONFIG } from '../src/storage.ts';
import type { Accounts, AccountSession } from '../src/types.ts';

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

const makeSession = (overrides: Partial<AccountSession> = {}): AccountSession => ({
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

const makeConfig = () => ({ ...DEFAULT_CONFIG });

describe('account management', () => {
  let tempDir = '';
  let previousDataDir: string | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(import.meta.dirname, '.tmp-accounts-'));
    previousDataDir = process.env.EFC_DATA_DIR;
    process.env.EFC_DATA_DIR = tempDir;
  });

  afterEach(async () => {
    if (previousDataDir === undefined) {
      delete process.env.EFC_DATA_DIR;
    } else {
      process.env.EFC_DATA_DIR = previousDataDir;
    }

    await rm(tempDir, { recursive: true, force: true });
  });

  it('lists stored accounts with masked labels and handles an empty map', () => {
    const messages: string[] = [];
    listAccounts({}, (message) => messages.push(message));
    assert.deepEqual(messages, ['No accounts configured; run --login to add one']);

    messages.length = 0;
    const accounts: Accounts = {
      'acct-123456': makeSession({ displayName: 'Player', email: 'player@example.test' }),
      'acct-654321': makeSession({ displayName: '', email: 'other@example.test' })
    };
    listAccounts(accounts, (message) => messages.push(message));
    assert.deepEqual(messages, ['Player (***123456)', 'o***@example.test (***654321)']);
    const output = messages.join('\n');
    assert.equal(output.includes('acct-123456'), false);
    assert.equal(output.includes('player@example.test'), false);
  });

  it('removes a matching account and persists the change', async () => {
    const accounts: Accounts = {
      'acct-123456': makeSession({ email: 'player@example.test' }),
      'acct-654321': makeSession({ email: 'other@example.test' })
    };
    assert.equal(await removeAccount(accounts, 'missing'), false);
    assert.equal(Object.keys(accounts).length, 2);
    assert.equal(await removeAccount(accounts, 'player@example.test'), true);
    assert.equal('acct-123456' in accounts, false);
    const saved = JSON.parse(await readFile(join(tempDir, 'accounts.json'), 'utf8')) as Accounts;
    assert.deepEqual(saved, accounts);
  });

  it('rejects unknown accounts with a masked id and leaves fresh sessions untouched', async () => {
    const logger = makeLogger();
    await assert.rejects(
      refreshAccount({}, 'acct-123456', logger),
      /Unknown account: \*\*\*123456/
    );

    const session = makeSession({ expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() });
    const accounts: Accounts = { 'acct-123456': session };
    const result = await refreshAccount(accounts, 'acct-123456', logger);
    assert.equal(result, session);
    assert.deepEqual(logger.infos, []);
    await assert.rejects(access(join(tempDir, 'accounts.json')), { code: 'ENOENT' });
  });

  it('reports no accounts when refreshing an empty map', async () => {
    const logger = makeLogger();
    const result = await refreshAccounts({}, undefined, logger);
    assert.deepEqual(result, { refreshed: [], authExpired: [], failed: [] });
    assert.deepEqual(logger.infos, ['No accounts configured; run --login to add one']);
  });

  it('classifies expired refresh tokens and unexpected refresh failures', async () => {
    const accounts: Accounts = {
      'acct-111111': makeSession({
        displayName: 'Expired User',
        refreshToken: '',
        expiresAt: '2030-01-01T00:00:00.000Z'
      }),
      'acct-222222': makeSession({
        displayName: 'Broken Key',
        refreshToken: 'refresh-token',
        expiresAt: '2030-01-01T00:00:00.000Z',
        dpopPrivateKey: 'not-a-key'
      })
    };
    const logger = makeLogger();
    const result = await refreshAccounts(accounts, undefined, logger);
    assert.deepEqual(result, {
      refreshed: [],
      authExpired: ['Expired User (***111111)'],
      failed: ['Broken Key (***222222)']
    });
    assert.deepEqual(logger.warns, ['Failed to login as Expired User (***111111) (login expired; run --login)']);
    assert.equal(logger.errors.length, 1);
    assert.match(logger.errors[0] ?? '', /^Failed to refresh Broken Key \(\*\*\*222222\) \(/);
  });
});

describe('claim flow', () => {
  it('rejects unknown accounts and selectors with masked errors', async () => {
    const logger = makeLogger();
    await assert.rejects(
      runAccount({}, 'acct-123456', makeConfig(), logger),
      /Unknown account: \*\*\*123456/
    );
    await assert.rejects(
      runAccounts({}, makeConfig(), logger, { selector: 'missing' }),
      /Account not found: missing/
    );
    assert.deepEqual(await runAccounts({}, makeConfig(), logger), []);
  });

  it('marks an expired session without network access and builds notifications', async () => {
    const accounts: Accounts = {
      'acct-123456': makeSession({
        displayName: 'Expired User',
        refreshToken: '',
        expiresAt: '2020-01-01T00:00:00.000Z'
      })
    };
    const logger = makeLogger();
    const result = await runAccount(accounts, 'acct-123456', makeConfig(), logger);
    assert.equal(result.accountId, 'acct-123456');
    assert.equal(result.label, 'Expired User (***123456)');
    assert.equal(result.authExpired, true);
    assert.match(result.error ?? '', /Refresh token is empty/);
    assert.deepEqual(result.claimed, []);
    assert.deepEqual(result.alreadyOwned, []);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.notifications, ['Expired User (***123456) login expired; run --login']);
    assert.deepEqual(logger.warns, ['Failed to login as Expired User (***123456) (login expired; run --login)']);
  });

  it('reports unexpected run failures without network access', async () => {
    const accounts: Accounts = {
      'acct-123456': makeSession({
        displayName: 'Broken Key',
        refreshToken: 'refresh-token',
        expiresAt: '2020-01-01T00:00:00.000Z',
        dpopPrivateKey: 'not-a-key'
      })
    };
    const logger = makeLogger();
    const result = await runAccount(accounts, 'acct-123456', makeConfig(), logger);
    assert.equal(result.authExpired, false);
    assert.ok(result.error);
    assert.deepEqual(result.notifications, [`Broken Key (***123456) error: ${result.error}`]);
    assert.equal(logger.errors.length, 1);
    assert.match(logger.errors[0] ?? '', /^Failed to process Broken Key \(\*\*\*123456\) \(/);
  });
});
