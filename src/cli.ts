#!/usr/bin/env node
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { interactiveAccounts, listAccounts, loginAndSave, refreshAccounts, removeAccount } from './accounts.ts';
import { runAccounts } from './claim.ts';
import { inspect } from './inspect.ts';
import { createLogger, errorMessage } from './logger.ts';
import type { Logger } from './logger.ts';
import { sendNotifications } from './notify.ts';
import { getPackageVersion, loadAccounts, loadConfig, setDataDir } from './storage.ts';
import type { AccountResult, Config } from './types.ts';
import { checkForUpdate } from './update.ts';

const HELP_TEXT = `EpicGames Freebies Claimer

Usage: epicgames-freebies-claimer [options]

Options:
  (no flags)                 Run headless: update check, first-run login, claim, notify
  --login                    Log in and add or update an account
  --alt-login                Log in by pasting the callback URL (implies --login)
  --interactive              Manage accounts interactively
  --list-accounts            List stored accounts
  --remove-account <account> Remove an account by id, email, or display name
  --refresh                  Force a token refresh (use --account to restrict)
  --inspect                  Read-only discovery, ownership, and price check
  --dry-run                  Alias for --inspect (never purchases or notifies)
  --account <account>        Restrict to one account by id, email, or display name
  --data <dir>               Override the data directory (config, accounts, logs, update cache)
  --no-update-check          Skip the GitHub Releases update check
  --help                     Show this help
  --version                  Print the package version

Exit codes: 0 success, 1 error or claim failure, 2 login expired / re-login required.`;

const parseCli = () => {
  try {
    return parseArgs({
      args: process.argv.slice(2),
      options: {
        'login': { type: 'boolean', default: false },
        'alt-login': { type: 'boolean', default: false },
        'interactive': { type: 'boolean', default: false },
        'list-accounts': { type: 'boolean', default: false },
        'remove-account': { type: 'string' },
        'refresh': { type: 'boolean', default: false },
        'inspect': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        'account': { type: 'string' },
        'data': { type: 'string' },
        'no-update-check': { type: 'boolean', default: false },
        'help': { type: 'boolean', default: false },
        'version': { type: 'boolean', default: false }
      },
      strict: true,
      allowPositionals: false
    });
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
    return undefined;
  }
};

type CliValues = NonNullable<ReturnType<typeof parseCli>>['values'];

/**
 * Map account results to the CLI exit code.
 *
 * @param results - Results from a claim run.
 * @returns `2` for expired auth, `1` for errors or failures, otherwise `0`.
 */
const exitCodeFor = (results: AccountResult[]): number => {
  if (results.some((result) => result.authExpired)) {
    return 2;
  }

  if (results.some((result) => result.error !== undefined || result.failed.length > 0)) {
    return 1;
  }

  return 0;
};

/**
 * Run the default headless loop with update checks, notifications, and
 * graceful shutdown on SIGINT/SIGTERM.
 *
 * @param config - Loaded configuration.
 * @param logger - Logger used for all output.
 * @param version - Package version string.
 * @param altLogin - Use manual callback URL login on first run.
 * @param selector - Optional account selector.
 */
const runHeadless = async (
  config: Config,
  logger: Logger,
  version: string,
  altLogin: boolean,
  selector: string | undefined
): Promise<void> => {
  const controller = new AbortController();
  const stop = (): void => {
    logger.info('Shutdown requested; stopping after the current cycle');
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let exitCode = 0;
  try {
    while (!controller.signal.aborted) {
      logger.info(`Epicgames Freebies Claimer (${version}) by Revadike`);
      await checkForUpdate(config, logger, version);
      const accounts = await loadAccounts();
      if (Object.keys(accounts).length === 0) {
        logger.info('No accounts configured; starting login');
        await loginAndSave(accounts, { altLogin, locale: config.locale, print: logger.info });
        if (Object.keys(accounts).length === 0) {
          logger.error('Login did not store an account');
          exitCode = 1;
          break;
        }
      }

      const results = await runAccounts(accounts, config, logger, { selector });
      const notifications = results.flatMap((result) => result.notifications);
      await sendNotifications(config, notifications, version, logger);
      exitCode = exitCodeFor(results);
      if (!config.loop) {
        break;
      }

      logger.info(`Waiting ${config.delay} minutes`);
      try {
        await setTimeout(config.delay * 60 * 1000, undefined, { signal: controller.signal });
      } catch {
        break;
      }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }

  process.exitCode = exitCode;
};

const dispatch = async (values: CliValues, logger: Logger, version: string): Promise<void> => {
  const altLogin = values['alt-login'] === true;
  const login = values.login === true || altLogin;
  const selector = typeof values.account === 'string' && values.account ? values.account : undefined;
  const removeSelector = typeof values['remove-account'] === 'string' ? values['remove-account'] : undefined;

  if (login) {
    const config = await loadConfig();
    const accounts = await loadAccounts();
    await loginAndSave(accounts, { altLogin, locale: config.locale, print: logger.info });
  } else if (values.interactive === true) {
    const accounts = await loadAccounts();
    await interactiveAccounts(accounts, { altLogin, print: logger.info });
  } else if (values['list-accounts'] === true) {
    const accounts = await loadAccounts();
    listAccounts(accounts, logger.info);
  } else if (values['remove-account'] !== undefined) {
    const accounts = await loadAccounts();
    const removed = removeSelector ? await removeAccount(accounts, removeSelector) : false;
    if (removed) {
      logger.info('Account removed');
    } else {
      logger.error(`Account not found: ${removeSelector ?? ''}`);
      process.exitCode = 1;
    }
  } else if (values.refresh === true) {
    const accounts = await loadAccounts();
    const { refreshed, authExpired, failed } = await refreshAccounts(accounts, selector, logger);
    if (refreshed.length + authExpired.length + failed.length > 0) {
      logger.info(`Refreshed ${refreshed.length}, expired ${authExpired.length}, failed ${failed.length}`);
    }

    if (authExpired.length > 0) {
      process.exitCode = 2;
    } else if (failed.length > 0) {
      process.exitCode = 1;
    }
  } else if (values.inspect === true || values['dry-run'] === true) {
    const config = await loadConfig();
    const accounts = await loadAccounts();
    const result = await inspect(accounts, config, logger, selector);
    if (result.authExpired) {
      process.exitCode = 2;
    } else if (result.failed) {
      process.exitCode = 1;
    }
  } else {
    const config = await loadConfig();
    if (values['no-update-check'] === true) {
      config.checkForUpdates = false;
    }

    await runHeadless(config, logger, version, altLogin, selector);
  }
};

const parsed = parseCli();
if (parsed) {
  const { values } = parsed;
  setDataDir(typeof values.data === 'string' ? values.data : undefined);
  const version = await getPackageVersion();
  if (values.help) {
    console.info(HELP_TEXT);
  } else if (values.version) {
    console.info(version);
  } else {
    const logger = createLogger();
    try {
      await dispatch(values, logger, version);
    } catch (error) {
      logger.error(errorMessage(error));
      process.exitCode = 1;
    } finally {
      await logger.flush();
    }
  }
}
