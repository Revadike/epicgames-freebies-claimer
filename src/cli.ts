#!/usr/bin/env node
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { NO_ACCOUNTS_MESSAGE, accountLabel, listAccounts, loginAndSave, maskSelector, removeAccount } from './accounts.ts';
import { runAccounts } from './claim.ts';
import { errorMessage } from './errors.ts';
import { inspect } from './inspect.ts';
import { createLogger } from './logger.ts';
import type { Logger } from './logger.ts';
import { sendNotifications } from './notify.ts';
import { getDataDir, getPackageVersion, loadAccounts, loadConfig, setDataDir } from './storage.ts';
import type { AccountResult, Accounts, Config } from './types.ts';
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
  --inspect                  Read-only discovery, ownership, and price check
  --account <account>        Restrict claim or inspect to one account by id, email, or display name
  --data <dir>               Override the data directory (config, accounts, logs)
  --no-update-check          Skip the GitHub Releases update check
  --help                     Show this help
  --version                  Print the package version

Exit codes: 0 success, 1 error or claim failure, 2 login expired / re-login required.`;

export const parseCli = (args: string[]) => {
  try {
    return parseArgs({
      args,
      options: {
        'login': { type: 'boolean' },
        'alt-login': { type: 'boolean' },
        'interactive': { type: 'boolean' },
        'list-accounts': { type: 'boolean' },
        'remove-account': { type: 'string' },
        'inspect': { type: 'boolean' },
        'account': { type: 'string' },
        'data': { type: 'string' },
        'no-update-check': { type: 'boolean' },
        'help': { type: 'boolean' },
        'version': { type: 'boolean' }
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
export const exitCodeFor = (results: AccountResult[]): number => {
  if (results.some((result) => result.authExpired)) {
    return 2;
  }

  if (results.some((result) => result.error !== undefined || result.failed.length > 0)) {
    return 1;
  }

  return 0;
};

const openReader = () => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const lines = rl[Symbol.asyncIterator]();
  return {
    ask: async (prompt: string): Promise<string | null> => {
      process.stdout.write(prompt);
      const result = await lines.next();
      return result.done ? null : result.value;
    },
    close: (): void => {
      rl.close();
    }
  };
};

type MenuAction = 'add' | 'remove' | 'exit' | null;

const parseMenuAction = (answer: string): MenuAction => {
  const choice = answer.trim().toLowerCase();
  if (choice === '0' || choice === 'exit') {
    return 'exit';
  }

  if (choice === '1' || choice === 'add') {
    return 'add';
  }

  if (choice === '2' || choice === 'remove') {
    return 'remove';
  }

  return null;
};

const accountMenuLines = (accounts: Accounts): string[] => {
  const entries = Object.entries(accounts);
  return entries.length === 0
    ? [NO_ACCOUNTS_MESSAGE]
    : entries.map(([accountId, session], index) => `${index + 1}) ${accountLabel(accountId, session)}`);
};

const removeAccountFromMenu = async (
  accounts: Accounts,
  selector: string,
  print: (message: string) => void
): Promise<void> => {
  const entries = Object.entries(accounts);
  const selected = entries[Number(selector) - 1]?.[0] ?? selector;
  print((await removeAccount(accounts, selected)) ? 'Account removed' : 'Account not found');
};

// CLI-edge interactive account menu; kept out of the account domain module.
const interactiveAccounts = async (
  accounts: Accounts,
  options: { altLogin: boolean; print: (message: string) => void }
): Promise<void> => {
  const { print } = options;
  const loginOptions = { print, altLogin: options.altLogin };
  let reader = openReader();
  try {
    for (;;) {
      for (const line of accountMenuLines(accounts)) {
        print(line);
      }

      print('[1] Add account  [2] Remove account  [0] Exit');
      const answer = await reader.ask('Select an option: ');
      if (answer === null) {
        break;
      }

      const action = parseMenuAction(answer);
      if (action === 'exit') {
        break;
      }

      if (action === 'add') {
        // Close the reader so the login flow can read stdin for pasted callbacks.
        reader.close();
        await loginAndSave(accounts, loginOptions);
        reader = openReader();
        continue;
      }

      if (action === 'remove') {
        const selection = await reader.ask('Account number or selector: ');
        if (selection === null) {
          break;
        }

        await removeAccountFromMenu(accounts, selection.trim(), print);
        continue;
      }

      print('Unknown option');
    }
  } catch (error) {
    print(errorMessage(error));
  } finally {
    reader.close();
  }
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
 * @returns The highest-severity exit code across completed cycles.
 */
const runHeadless = async (
  config: Config,
  logger: Logger,
  version: string,
  altLogin: boolean,
  selector: string | undefined
): Promise<number> => {
  const controller = new AbortController();
  const stop = (): void => {
    logger.info('Shutdown requested; stopping after the current cycle');
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let exitCode = 0;
  let updateChecked = false;
  try {
    while (!controller.signal.aborted) {
      logger.info(`Epicgames Freebies Claimer (${version}) by Revadike`);
      if (!updateChecked) {
        updateChecked = true;
        await checkForUpdate(config, logger, version, { signal: controller.signal });
      }

      if (controller.signal.aborted) {
        break;
      }

      const accounts = await loadAccounts();
      if (Object.keys(accounts).length === 0) {
        logger.info('No accounts configured; starting login');
        await loginAndSave(accounts, { altLogin, print: logger.info });
        if (Object.keys(accounts).length === 0) {
          logger.error('Login did not store an account');
          exitCode = Math.max(exitCode, 1);
          break;
        }
      }

      const results = await runAccounts(accounts, config, logger, { selector, signal: controller.signal });
      const notifications = results.flatMap((result) => result.notifications);
      await sendNotifications(config, notifications, version, logger, controller.signal);
      exitCode = Math.max(exitCode, exitCodeFor(results));
      if (!config.loop || controller.signal.aborted) {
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

  return exitCode;
};

const removeStoredAccount = async (selector: string, logger: Logger): Promise<number> => {
  const accounts = await loadAccounts();
  if (selector && await removeAccount(accounts, selector)) {
    logger.info('Account removed');
    return 0;
  }

  logger.error(`Account not found: ${maskSelector(selector)}`);
  return 1;
};

const inspectAccounts = async (selector: string | undefined, logger: Logger): Promise<number> => {
  const accounts = await loadAccounts();
  const result = await inspect(accounts, logger, { selector });
  if (result.authExpired) {
    return 2;
  }

  return result.failed ? 1 : 0;
};

const loadRunConfig = async (skipUpdateCheck: boolean): Promise<Config> => {
  const config = await loadConfig();
  if (skipUpdateCheck) {
    config.checkForUpdates = false;
  }

  return config;
};

/**
 * Dispatch parsed CLI flags to the matching command and return its exit code.
 *
 * @param values - Parsed CLI flag values.
 * @param logger - Logger used for command output.
 * @param version - Package version string.
 * @returns `0` success, `1` error or claim failure, `2` auth expired.
 */
export const dispatch = async (values: CliValues, logger: Logger, version: string): Promise<number> => {
  const altLogin = values['alt-login'] === true;
  const login = values.login === true || altLogin;
  const selector = typeof values.account === 'string' && values.account ? values.account : undefined;
  const removeSelector = typeof values['remove-account'] === 'string' ? values['remove-account'] : undefined;

  if (login) {
    await loginAndSave(await loadAccounts(), { altLogin, print: logger.info });
    return 0;
  }

  if (values.interactive === true) {
    await interactiveAccounts(await loadAccounts(), { altLogin, print: logger.info });
    return 0;
  }

  if (values['list-accounts'] === true) {
    listAccounts(await loadAccounts(), logger.info);
    return 0;
  }

  if (removeSelector !== undefined) {
    return removeStoredAccount(removeSelector, logger);
  }

  if (values.inspect === true) {
    return inspectAccounts(selector, logger);
  }

  const config = await loadRunConfig(values['no-update-check'] === true);
  return runHeadless(config, logger, version, altLogin, selector);
};

const main = async (): Promise<void> => {
  const parsed = parseCli(process.argv.slice(2));
  if (!parsed) {
    return;
  }

  const { values } = parsed;
  setDataDir(typeof values.data === 'string' ? values.data : undefined);
  const version = await getPackageVersion();
  if (values.help) {
    console.info(HELP_TEXT);
  } else if (values.version) {
    console.info(version);
  } else {
    const logger = createLogger({ logDir: join(getDataDir(), 'logs') });
    try {
      process.exitCode = await dispatch(values, logger, version);
    } catch (error) {
      logger.error(errorMessage(error));
      process.exitCode = 1;
    } finally {
      await logger.flush();
    }
  }
};

if (import.meta.main) {
  await main();
}
