import assert from 'node:assert/strict';
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  accountLabel,
  maskAccountId,
  resolveAccount,
  selectAccounts
} from '../src/accounts.ts';
import { errorMessage } from '../src/errors.ts';
import { createLogger } from '../src/logger.ts';
import {
  applySession,
  DEFAULT_CONFIG,
  getDataDir,
  loadAccounts,
  loadConfig,
  saveAccounts
} from '../src/storage.ts';
import { makeSession, useTempDataDir } from './helpers.ts';
import type { Accounts, AccountSession } from '../src/types.ts';

const ANSI_ESCAPE = String.fromCharCode(27);
const stripAnsi = (value: string): string => value.replace(new RegExp(`${ANSI_ESCAPE}\\[[0-9;]*m`, 'g'), '');

describe('config storage', () => {
  const temp = useTempDataDir('efc-config-');

  it('creates and returns defaults when config.json is missing', async () => {
    const config = await loadConfig();
    assert.deepEqual(config, DEFAULT_CONFIG);
    assert.equal(getDataDir(), temp.path);
    const stored = JSON.parse(await readFile(join(temp.path, 'config.json'), 'utf8')) as unknown;
    assert.deepEqual(stored, DEFAULT_CONFIG);
  });

  it('merges partial config files with defaults', async () => {
    await writeFile(
      join(temp.path, 'config.json'),
      JSON.stringify({
        country: 'NL',
        locale: 'nl-NL',
        delay: 30,
        webhookUrl: 'https://example.test/hook',
        webhookFormat: 'text',
        notifyIfNoUnclaimedFreebies: true
      }),
      'utf8'
    );
    const warnings: string[] = [];
    const config = await loadConfig({ warn: (message) => warnings.push(message) });
    assert.equal(config.country, 'NL');
    assert.equal(config.locale, 'nl-NL');
    assert.equal(config.delay, 30);
    assert.equal(config.webhookUrl, 'https://example.test/hook');
    assert.equal(config.webhookFormat, 'text');
    assert.equal(config.notifyIfNoUnclaimedFreebies, true);
    assert.equal(config.loop, DEFAULT_CONFIG.loop);
    assert.equal(config.checkForUpdates, DEFAULT_CONFIG.checkForUpdates);
    assert.deepEqual(warnings, []);
  });

  it('falls back to defaults with warnings for invalid config values', async () => {
    await writeFile(
      join(temp.path, 'config.json'),
      JSON.stringify({
        country: '',
        locale: 42,
        loop: 'yes',
        delay: 0,
        checkForUpdates: 'no',
        webhookUrl: 123,
        webhookFormat: 'xml',
        notifyIfNoUnclaimedFreebies: 'true',
        extra: 'ignored'
      }),
      'utf8'
    );
    const warnings: string[] = [];
    const config = await loadConfig({ warn: (message) => warnings.push(message) });
    assert.deepEqual(config, DEFAULT_CONFIG);
    assert.equal(warnings.length, 8);
    for (const field of ['country', 'locale', 'loop', 'delay', 'checkForUpdates', 'webhookUrl', 'webhookFormat', 'notifyIfNoUnclaimedFreebies']) {
      assert.ok(warnings.some((warning) => warning.includes(`"${field}"`)), `expected warning for ${field}`);
    }
    assert.equal(warnings.join('\n').includes('extra'), false);
  });

  it('falls back to defaults with a warning when config.json is not an object', async () => {
    await writeFile(join(temp.path, 'config.json'), '[]', 'utf8');
    const warnings: string[] = [];
    assert.deepEqual(await loadConfig({ warn: (message) => warnings.push(message) }), DEFAULT_CONFIG);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /must contain a JSON object/);
  });

  it('keeps data/config.example.json in sync with DEFAULT_CONFIG keys and values', async () => {
    const example = JSON.parse(
      await readFile(join(import.meta.dirname, '..', 'data', 'config.example.json'), 'utf8')
    ) as Record<string, unknown>;
    assert.deepEqual(Object.keys(example).sort(), Object.keys(DEFAULT_CONFIG).sort());
    assert.deepEqual(example, DEFAULT_CONFIG);
  });

  it('loads missing accounts as empty and rejects malformed account files', async () => {
    assert.deepEqual(await loadAccounts(), {});
    await writeFile(join(temp.path, 'accounts.json'), '{bad', 'utf8');
    await assert.rejects(loadAccounts());
  });

  it('round-trips accounts through atomic saveAccounts', async () => {
    const accounts: Accounts = { 'acct-123456': makeSession() };
    await saveAccounts(accounts);
    assert.deepEqual(await loadAccounts(), accounts);
    const files = await readdir(temp.path);
    assert.ok(files.includes('accounts.json'));
    assert.equal(files.some((name) => name.endsWith('.tmp')), false);
  });

  it('applySession skips writes when tokens are unchanged', async () => {
    const session = makeSession();
    const accounts: Accounts = { 'acct-123456': session };
    const changed = await applySession(accounts, 'acct-123456', { ...session });
    assert.equal(changed, false);
    await assert.rejects(access(join(temp.path, 'accounts.json')), { code: 'ENOENT' });
  });

  it('applySession persists rotated tokens while preserving metadata', async () => {
    const session = makeSession({
      email: 'player@example.test',
      displayName: 'Player',
      country: 'NL',
      locale: 'nl-NL',
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      dpopPrivateKey: 'stable-key'
    });
    const accounts: Accounts = { 'acct-123456': session };
    const next: AccountSession = {
      ...session,
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      expiresAt: '2030-02-01T00:00:00.000Z'
    };
    const changed = await applySession(accounts, 'acct-123456', next);
    assert.equal(changed, true);
    assert.equal(accounts['acct-123456']?.accessToken, 'new-access');
    assert.equal(accounts['acct-123456']?.refreshToken, 'new-refresh');
    const loaded = await loadAccounts();
    assert.deepEqual(loaded, { 'acct-123456': next });
    assert.equal(loaded['acct-123456']?.email, 'player@example.test');
    assert.equal(loaded['acct-123456']?.displayName, 'Player');
    assert.equal(loaded['acct-123456']?.country, 'NL');
    assert.equal(loaded['acct-123456']?.locale, 'nl-NL');
    assert.equal(loaded['acct-123456']?.dpopPrivateKey, 'stable-key');
  });

  it('resolves and selects accounts by id, email, or display name case-insensitively', () => {
    const first = makeSession({ email: 'First@Example.test', displayName: 'First Player' });
    const second = makeSession({ email: 'second@example.test', displayName: 'Second' });
    const accounts: Accounts = { 'acct-first': first, 'acct-second': second };
    assert.deepEqual(resolveAccount(accounts, 'acct-first'), ['acct-first', first]);
    assert.deepEqual(resolveAccount(accounts, '  first@example.TEST '), ['acct-first', first]);
    assert.deepEqual(resolveAccount(accounts, 'first player'), ['acct-first', first]);
    assert.deepEqual(resolveAccount(accounts, 'second'), ['acct-second', second]);
    assert.equal(resolveAccount(accounts, '   '), undefined);
    assert.equal(resolveAccount(accounts, 'missing'), undefined);
    assert.deepEqual(selectAccounts(accounts).map(([accountId]) => accountId), ['acct-first', 'acct-second']);
    assert.deepEqual(selectAccounts(accounts, 'second'), [['acct-second', second]]);
    assert.throws(() => selectAccounts(accounts, 'missing'), /Account not found: missing/);
  });

  it('masks account ids and builds labels from display names or emails', () => {
    assert.equal(maskAccountId('abcdef123456'), '***123456');
    assert.equal(maskAccountId('abc'), '***abc');
    assert.equal(accountLabel('account-123456', makeSession({ displayName: 'Player', email: 'player@example.test' })), 'Player (***123456)');
    assert.equal(accountLabel('account-123456', makeSession({ displayName: '', email: 'player@example.test' })), 'p***@example.test (***123456)');
    assert.equal(accountLabel('account-123456', makeSession({ displayName: '', email: '' })), 'account (***123456)');
    assert.equal(accountLabel('account-123456', makeSession({ displayName: '', email: 'not-an-email' })), 'account (***123456)');
  });
});

describe('logger', () => {
  const temp = useTempDataDir('efc-logger-');

  it('extracts messages from errors and thrown values', () => {
    assert.equal(errorMessage(new Error('boom')), 'boom');
    assert.equal(errorMessage('plain'), 'plain');
    assert.equal(errorMessage(42), '42');
  });

  it('writes timestamped levels to the matching console methods', (context) => {
    const info = context.mock.method(console, 'info', () => {});
    const warn = context.mock.method(console, 'warn', () => {});
    const error = context.mock.method(console, 'error', () => {});
    const logger = createLogger({ file: false });
    logger.info('hello');
    logger.warn('careful');
    logger.error('broken');
    assert.equal(info.mock.callCount(), 1);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(error.mock.callCount(), 1);
    const infoLine = stripAnsi(String(info.mock.calls[0]?.arguments[0]));
    const warnLine = stripAnsi(String(warn.mock.calls[0]?.arguments[0]));
    const errorLine = stripAnsi(String(error.mock.calls[0]?.arguments[0]));
    assert.match(infoLine, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \| INFO\s+\| hello$/);
    assert.match(warnLine, /\| WARN\s+\| careful$/);
    assert.match(errorLine, /\| ERROR \| broken$/);
  });

  it('stays console-only without a log directory or path', async (context) => {
    const info = context.mock.method(console, 'info', () => {});
    const logger = createLogger();
    logger.info('console only');
    await logger.flush();
    assert.equal(info.mock.callCount(), 1);
  });

  it('appends daily logs under the data directory', async (context) => {
    context.mock.method(console, 'info', () => {});
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const logger = createLogger({ logDir: temp.path });
    logger.info('daily');
    await logger.flush();
    const logPath = join(temp.path, `${stamp}.log`);
    assert.match(await readFile(logPath, 'utf8'), /\| INFO\s+\| daily$/m);
  });

  it('appends plain lines to a custom log file and respects file: false', async (context) => {
    context.mock.method(console, 'info', () => {});
    context.mock.method(console, 'warn', () => {});
    context.mock.method(console, 'error', () => {});
    const logPath = join(temp.path, 'claimer.log');
    const logger = createLogger({ logPath });
    logger.info('first');
    logger.warn('second');
    logger.error('third');
    await logger.flush();
    const lines = (await readFile(logPath, 'utf8')).trimEnd().split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0] ?? '', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \| INFO\s+\| first$/);
    assert.match(lines[1] ?? '', /\| WARN\s+\| second$/);
    assert.match(lines[2] ?? '', /\| ERROR \| third$/);
    assert.equal(lines.some((line) => line.includes('\x1b[')), false);

    const disabledPath = join(temp.path, 'disabled.log');
    const disabled = createLogger({ file: false, logPath: disabledPath });
    disabled.info('no file');
    await disabled.flush();
    await assert.rejects(access(disabledPath), { code: 'ENOENT' });
  });

  it('swallows log file write failures', async (context) => {
    context.mock.method(console, 'info', () => {});
    const logger = createLogger({ logPath: join(temp.path, 'missing', 'claimer.log') });
    assert.doesNotThrow(() => logger.info('swallowed'));
    await assert.doesNotReject(logger.flush());
  });
});
