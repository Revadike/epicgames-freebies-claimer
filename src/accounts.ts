import { createInterface } from 'node:readline/promises';
import { ensureFresh, isAuthExpired, login, refresh } from './epic/auth.ts';
import { errorMessage, type Logger } from './logger.ts';
import { applySession, saveAccounts } from './storage.ts';
import type { Accounts, AccountSession, LoginOptions } from './types.ts';

/**
 * Mutable session wrapper for one account that persists refreshed tokens.
 */
export interface SessionHandle {
  current: () => AccountSession;
  update: (next: AccountSession) => Promise<void>;
  withTokenRetry: <T>(action: (token: string) => Promise<T>) => Promise<T>;
}

/**
 * Create a session handle that persists token refreshes and retries once after auth expiry.
 *
 * @param accounts - Mutable account map with stored sessions.
 * @param accountId - Epic account id owning the session.
 * @param initial - Starting stored session.
 * @returns A handle exposing `current`, `update`, and `withTokenRetry`.
 */
export const createSessionHandle = (accounts: Accounts, accountId: string, initial: AccountSession): SessionHandle => {
  let current = initial;
  const update = async (next: AccountSession): Promise<void> => {
    await applySession(accounts, accountId, next);
    current = next;
  };
  const withTokenRetry = async <T>(action: (token: string) => Promise<T>): Promise<T> => {
    try {
      return await action(current.accessToken);
    } catch (error) {
      if (!isAuthExpired(error)) {
        throw error;
      }

      await update(await refresh(current));
      return action(current.accessToken);
    }
  };

  return { current: () => current, update, withTokenRetry };
};

export type LoginAndSaveOptions = LoginOptions;
export type InteractiveOptions = Pick<LoginOptions, 'altLogin' | 'locale' | 'print'>;

/**
 * Mask an account id so only its last six characters remain visible.
 *
 * @param accountId - Full Epic account id.
 * @returns The masked id, for example `***d4e5f6`.
 */
export const maskAccountId = (accountId: string): string => `***${accountId.slice(-6)}`;

/**
 * Build a masked account label from the display name or email plus account id.
 *
 * @param accountId - Full Epic account id.
 * @param session - Stored account session.
 * @returns A masked label, for example `Player (***d4e5f6)`.
 */
export const accountLabel = (accountId: string, session: AccountSession): string => {
  const [local, domain] = session.email.split('@');
  const maskedEmail = local && domain ? `${local.slice(0, 1)}***@${domain}` : '';
  return `${session.displayName || maskedEmail || 'account'} (${maskAccountId(accountId)})`;
};

/**
 * Find an account by id, email, or display name (case-insensitive).
 *
 * @param accounts - Stored account map.
 * @param selector - Account id, email, or display name.
 * @returns The matching id and session pair, or `undefined` when nothing matches.
 */
export const resolveAccount = (accounts: Accounts, selector: string): [string, AccountSession] | undefined => {
  const needle = selector.trim().toLowerCase();
  if (!needle) {
    return undefined;
  }

  for (const [accountId, session] of Object.entries(accounts)) {
    if ([accountId, session.email, session.displayName].some((value) => value.toLowerCase() === needle)) {
      return [accountId, session];
    }
  }

  return undefined;
};

/**
 * Select stored account entries, optionally restricted by a selector.
 *
 * @param accounts - Stored account map.
 * @param selector - Optional account id, email, or display name.
 * @returns All entries when no selector is given, otherwise the single matching entry.
 * @throws {Error} When a selector is given and no stored account matches it.
 */
export const selectAccounts = (accounts: Accounts, selector?: string): [string, AccountSession][] => {
  if (!selector) {
    return Object.entries(accounts);
  }

  const resolved = resolveAccount(accounts, selector);
  if (!resolved) {
    throw new Error(`Account not found: ${selector}`);
  }

  return [resolved];
};

/**
 * Log in with the PKCE flow, persist the account, and return the updated map.
 *
 * @param accounts - Mutable account map to update.
 * @param options - Login options such as alternative login, locale, and printer.
 * @returns The account id, new session, and updated account map.
 */
export const loginAndSave = async (
  accounts: Accounts,
  options: LoginAndSaveOptions = {}
): Promise<{ accountId: string; session: AccountSession; accounts: Accounts }> => {
  const print = options.print ?? ((message: string) => console.info(message));
  const { accountId, session } = await login({ ...options, print });
  accounts[accountId] = session;
  await saveAccounts(accounts);
  print(`Logged in as ${accountLabel(accountId, session)}`);
  return { accountId, session, accounts };
};

/**
 * Refresh one account session and persist rotated tokens immediately.
 *
 * @param accounts - Mutable account map.
 * @param accountId - Epic account id to refresh.
 * @param logger - Logger for refresh messages.
 * @param force - Force a refresh-token rotation even when the access token is fresh.
 * @returns The latest session for the account.
 */
export const refreshAccount = async (
  accounts: Accounts,
  accountId: string,
  logger: Logger,
  force = false
): Promise<AccountSession> => {
  const current = accounts[accountId];
  if (!current) {
    throw new Error(`Unknown account: ${maskAccountId(accountId)}`);
  }

  const next = force ? await refresh(current) : await ensureFresh(current);
  if (await applySession(accounts, accountId, next)) {
    logger.info(`Refreshed session for ${accountLabel(accountId, next)}`);
  }

  return next;
};

/**
 * Refresh selected accounts and classify expired logins and failures.
 *
 * @param accounts - Mutable account map.
 * @param selector - Optional account id, email, or display name.
 * @param logger - Logger for per-account outcomes.
 * @returns Labels of refreshed, auth-expired, and failed accounts.
 */
export const refreshAccounts = async (
  accounts: Accounts,
  selector: string | undefined,
  logger: Logger
): Promise<{ refreshed: string[]; authExpired: string[]; failed: string[] }> => {
  const entries = selectAccounts(accounts, selector);
  if (entries.length === 0) {
    logger.info('No accounts configured; run --login to add one');
    return { refreshed: [], authExpired: [], failed: [] };
  }

  const refreshed: string[] = [];
  const authExpired: string[] = [];
  const failed: string[] = [];
  for (const [accountId, session] of entries) {
    const label = accountLabel(accountId, session);
    try {
      await refreshAccount(accounts, accountId, logger, true);
      refreshed.push(label);
    } catch (error) {
      if (isAuthExpired(error)) {
        authExpired.push(label);
        logger.warn(`Failed to login as ${label} (login expired; run --login)`);
      } else {
        failed.push(label);
        logger.error(`Failed to refresh ${label} (${errorMessage(error)})`);
      }
    }
  }

  return { refreshed, authExpired, failed };
};

/**
 * Print stored accounts using masked labels.
 *
 * @param accounts - Stored account map.
 * @param print - Output callback, for example `logger.info`.
 */
export const listAccounts = (accounts: Accounts, print: (message: string) => void): void => {
  const entries = Object.entries(accounts);
  if (entries.length === 0) {
    print('No accounts configured; run --login to add one');
    return;
  }

  for (const [accountId, session] of entries) {
    print(accountLabel(accountId, session));
  }
};

/**
 * Remove the account matching a selector and persist the change.
 *
 * @param accounts - Mutable account map.
 * @param selector - Account id, email, or display name.
 * @returns `true` when an account was removed and saved.
 */
export const removeAccount = async (accounts: Accounts, selector: string): Promise<boolean> => {
  const resolved = resolveAccount(accounts, selector);
  if (!resolved) {
    return false;
  }

  delete accounts[resolved[0]];
  await saveAccounts(accounts);
  return true;
};

/**
 * Run the interactive account management menu.
 *
 * @param accounts - Mutable account map shared with the menu.
 * @param options - Menu options forwarded to the login flow.
 */
export const interactiveAccounts = async (accounts: Accounts, options: InteractiveOptions = {}): Promise<void> => {
  const print = options.print ?? ((message: string) => console.info(message));
  const loginOptions: LoginOptions = { print, altLogin: options.altLogin, locale: options.locale };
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

  let reader = openReader();
  try {
    for (;;) {
      const entries = Object.entries(accounts);
      if (entries.length === 0) {
        print('No accounts configured; run --login to add one');
      } else {
        entries.forEach(([accountId, session], index) => {
          print(`${index + 1}) ${accountLabel(accountId, session)}`);
        });
      }

      print('[1] Add account  [2] Remove account  [0] Exit');
      const answer = await reader.ask('Select an option: ');
      if (answer === null) {
        break;
      }

      const choice = answer.trim().toLowerCase();
      if (choice === '0' || choice === 'exit') {
        break;
      }

      if (choice === '1' || choice === 'add') {
        // Close the reader so the login flow can read stdin for pasted callbacks.
        reader.close();
        await loginAndSave(accounts, loginOptions);
        reader = openReader();
      } else if (choice === '2' || choice === 'remove') {
        const selection = await reader.ask('Account number or selector: ');
        if (selection === null) {
          break;
        }

        const selector = selection.trim();
        const selected = entries[Number(selector) - 1]?.[0] ?? selector;
        print((await removeAccount(accounts, selected)) ? 'Account removed' : 'Account not found');
      } else {
        print('Unknown option');
      }
    }
  } catch (error) {
    print(errorMessage(error));
  } finally {
    reader.close();
  }
};
