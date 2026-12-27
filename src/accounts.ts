import { ensureFresh, isAuthExpired, login, refresh } from './epic/auth.ts';
import { errorMessage } from './errors.ts';
import type { Logger } from './logger.ts';
import { applySession, saveAccounts } from './storage.ts';
import type { Accounts, AccountSession, Config, LoginOptions } from './types.ts';

/** Message shown when no stored accounts exist. */
export const NO_ACCOUNTS_MESSAGE = 'No accounts configured; run --login to add one';

/**
 * Session handle for one account that owns freshness, token retry, region fallback,
 * and immediate persistence of rotated tokens.
 */
export interface SessionHandle {
  readonly label: string;
  readonly country: string;
  readonly locale: string;
  ensureFresh: () => Promise<boolean>;
  refresh: () => Promise<boolean>;
  withTokenRetry: <T>(action: (token: string) => Promise<T>) => Promise<T>;
}

/**
 * Create a session handle that persists refreshed tokens and retries once after auth expiry.
 *
 * @param accounts - Mutable account map with stored sessions.
 * @param accountId - Epic account id owning the session.
 * @param initial - Starting stored session.
 * @param config - Optional fallback store region when the session omits country or locale.
 * @returns A handle exposing the label, effective region, freshness, rotation, and token retry.
 */
export const createSessionHandle = (
  accounts: Accounts,
  accountId: string,
  initial: AccountSession,
  config: Pick<Config, 'country' | 'locale'> = { country: '', locale: '' }
): SessionHandle => {
  let current = initial;
  const persist = async (next: AccountSession): Promise<boolean> => {
    const changed = await applySession(accounts, accountId, next);
    current = next;
    return changed;
  };
  const refreshSession = async (): Promise<boolean> => persist(await refresh(current));
  const ensureFreshSession = async (): Promise<boolean> => {
    const next = await ensureFresh(current);
    return next === current ? false : persist(next);
  };
  const withTokenRetry = async <T>(action: (token: string) => Promise<T>): Promise<T> => {
    try {
      return await action(current.accessToken);
    } catch (error) {
      if (!isAuthExpired(error)) {
        throw error;
      }

      await refreshSession();
      return action(current.accessToken);
    }
  };

  return {
    label: accountLabel(accountId, initial),
    country: initial.country || config.country,
    locale: initial.locale || config.locale,
    ensureFresh: ensureFreshSession,
    refresh: refreshSession,
    withTokenRetry
  };
};

const maskEmail = (email: string): string => {
  const [local, domain] = email.split('@');
  return local && domain ? `${local.slice(0, 1)}***@${domain}` : '';
};

/**
 * Mask an account id so only its last six characters remain visible.
 *
 * @param accountId - Full Epic account id.
 * @returns The masked id, for example `***d4e5f6`.
 */
export const maskAccountId = (accountId: string): string => `***${accountId.slice(-6)}`;

/**
 * Mask an account selector before logging it, hiding emails and account-id shapes.
 *
 * @param selector - User-provided account selector.
 * @returns A masked selector safe for log messages.
 */
export const maskSelector = (selector: string): string => {
  const trimmed = selector.trim();
  if (trimmed.includes('@')) {
    return maskEmail(trimmed) || trimmed;
  }

  if (/^[0-9a-f-]{16,}$/i.test(trimmed)) {
    return maskAccountId(trimmed);
  }

  return trimmed;
};

/**
 * Build a masked account label from the display name or email plus account id.
 *
 * @param accountId - Full Epic account id.
 * @param session - Stored account session.
 * @returns A masked label, for example `Player (***d4e5f6)`.
 */
export const accountLabel = (accountId: string, session: AccountSession): string => {
  return `${session.displayName || maskEmail(session.email) || 'account'} (${maskAccountId(accountId)})`;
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
    throw new Error(`Account not found: ${maskSelector(selector)}`);
  }

  return [resolved];
};

/**
 * Log in with the PKCE flow, persist the account, and print its masked label.
 *
 * @param accounts - Mutable account map to update.
 * @param options - Login options such as alternative login, locale, and printer.
 */
export const loginAndSave = async (accounts: Accounts, options: LoginOptions = {}): Promise<void> => {
  const print = options.print ?? ((message: string) => console.info(message));
  const { accountId, session } = await login({ ...options, print });
  accounts[accountId] = session;
  await saveAccounts(accounts);
  print(`Logged in as ${accountLabel(accountId, session)}`);
};

/**
 * Message for an expired account login.
 *
 * @param label - Masked account label.
 * @returns The log line advising a re-login.
 */
export const loginExpiredMessage = (label: string): string => `Failed to login as ${label} (login expired; run --login)`;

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

  const handle = createSessionHandle(accounts, accountId, current);
  const changed = force ? await handle.refresh() : await handle.ensureFresh();
  if (changed) {
    logger.info(`Refreshed session for ${handle.label}`);
  }

  return accounts[accountId] ?? current;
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
    logger.info(NO_ACCOUNTS_MESSAGE);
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
        logger.warn(loginExpiredMessage(label));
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
    print(NO_ACCOUNTS_MESSAGE);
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
