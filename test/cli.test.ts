import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NO_ACCOUNTS_MESSAGE } from '../src/accounts.ts';
import { dispatch, exitCodeFor, parseCli } from '../src/cli.ts';
import { loadAccounts, saveAccounts } from '../src/storage.ts';
import type { Accounts, AccountResult } from '../src/types.ts';
import { makeLogger, makeSession, useTempDataDir } from './helpers.ts';

const valuesFor = (args: string[]) => {
  const parsed = parseCli(args);
  assert.ok(parsed);
  return { ...parsed.values };
};

const makeResult = (overrides: Partial<AccountResult> = {}): AccountResult => ({
  accountId: 'acct-123456',
  label: 'Player (***123456)',
  claimed: [],
  alreadyOwned: [],
  failed: [],
  skipped: [],
  notifications: [],
  authExpired: false,
  ...overrides
});

describe('cli parsing and exit codes', () => {
  it('parses flags into option values', () => {
    assert.deepEqual(valuesFor(['--login']), { login: true });
    assert.deepEqual(valuesFor(['--alt-login']), { 'alt-login': true });
    assert.deepEqual(valuesFor(['--remove-account', 'player@example.test']), {
      'remove-account': 'player@example.test'
    });
    assert.deepEqual(valuesFor(['--no-update-check', '--dry-run', '--data', 'custom-data']), {
      'no-update-check': true,
      'dry-run': true,
      'data': 'custom-data'
    });
  });

  it('maps result states to exit codes with auth expiry taking precedence', () => {
    assert.equal(exitCodeFor([]), 0);
    assert.equal(exitCodeFor([makeResult({ claimed: ['Game'] })]), 0);
    assert.equal(exitCodeFor([makeResult({ error: 'boom' })]), 1);
    assert.equal(exitCodeFor([makeResult({ failed: ['Game: price guard rejected'] })]), 1);
    assert.equal(exitCodeFor([makeResult({ authExpired: true, error: 'expired', failed: ['Game: nope'] })]), 2);
    assert.equal(exitCodeFor([makeResult({ claimed: ['Game'] }), makeResult({ authExpired: true })]), 2);
  });
});

describe('cli dispatch', () => {
  useTempDataDir('efc-cli-');

  const version = '2.0.0';

  it('lists accounts and reports when none are configured', async () => {
    const logger = makeLogger();
    const code = await dispatch(valuesFor(['--list-accounts']), logger, version);
    assert.equal(code, 0);
    assert.deepEqual(logger.infos, [NO_ACCOUNTS_MESSAGE]);
  });

  it('reports unknown remove selectors with a masked email', async () => {
    const logger = makeLogger();
    const code = await dispatch(valuesFor(['--remove-account', 'player@example.test']), logger, version);
    assert.equal(code, 1);
    assert.deepEqual(logger.errors, ['Account not found: p***@example.test']);
    assert.equal(logger.errors.join('\n').includes('player@example.test'), false);
  });

  it('removes a stored account and persists accounts.json', async () => {
    const accounts: Accounts = {
      'acct-123456': makeSession({ displayName: 'Player', email: 'player@example.test' })
    };
    await saveAccounts(accounts);
    const logger = makeLogger();
    const code = await dispatch(valuesFor(['--remove-account', 'player@example.test']), logger, version);
    assert.equal(code, 0);
    assert.deepEqual(logger.infos, ['Account removed']);
    assert.deepEqual(await loadAccounts(), {});
  });

  it('refreshes with no stored accounts without network access', async () => {
    const logger = makeLogger();
    const code = await dispatch(valuesFor(['--refresh']), logger, version);
    assert.equal(code, 0);
    assert.deepEqual(logger.infos, [NO_ACCOUNTS_MESSAGE]);
  });
});
