import { ensureFresh, isAuthExpired, login, refresh } from './epic/auth.ts';
import { DEFAULT_COUNTRY, DEFAULT_LOCALE } from './epic/constants.ts';
import { errorMessage } from './errors.ts';
import type { Logger } from './logger.ts';
import { applySession, saveAccounts } from './storage.ts';
import type { Accounts, AccountSession, LoginOptions } from './types.ts';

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
  ensureFresh: () => Promise<void>;
  withTokenRetry: <T>(action: (token: string) => Promise<T>) => Promise<T>;
}

/**
 * Create a session handle that persists refreshed tokens and retries once after auth expiry.
 *
 * @param accounts - Mutable account map with stored sessions.
 * @param accountId - Epic account id owning the session.
 * @param initial - Starting stored session.
 * @returns A handle exposing the label, effective region, freshness, rotation, and token retry.
 */
export const createSessionHandle = (accounts: Accounts, accountId: string, initial: AccountSession): SessionHandle => {
  let current = initial;
  const persist = async (next: AccountSession): Promise<void> => {
    await applySession(accounts, accountId, next);
    current = next;
  };
  const ensureFreshSession = async (): Promise<void> => {
    const next = await ensureFresh(current);
    if (next !== current) {
      await persist(next);
    }
  };
  const withTokenRetry = async <T>(action: (token: string) => Promise<T>): Promise<T> => {
    try {
      return await action(current.accessToken);
    } catch (error) {
      if (!isAuthExpired(error)) {
        throw error;
      }

      await persist(await refresh(current));
      return action(current.accessToken);
    }
  };

  return {
    label: accountLabel(accountId, initial),
    country: initial.country || DEFAULT_COUNTRY,
    locale: initial.locale || DEFAULT_LOCALE,
    ensureFresh: ensureFreshSession,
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
const loginExpiredMessage = (label: string): string => `Failed to login as ${label} (login expired; run --login)`;

/**
 * Classify an account failure and log the matching warning or error line.
 *
 * @param error - Error thrown while processing the account.
 * @param label - Masked account label.
 * @param logger - Logger for the warning or failure line.
 * @param action - Operation name used in the failure line, for example `process`.
 * @returns The error message and whether the login expired.
 */
export const reportAccountError = (
  error: unknown,
  label: string,
  logger: Logger,
  action: string
): { authExpired: boolean; message: string } => {
  const message = errorMessage(error);
  if (isAuthExpired(error)) {
    logger.warn(loginExpiredMessage(label));
    return { authExpired: true, message };
  }

  logger.error(`Failed to ${action} ${label} (${message})`);
  return { authExpired: false, message };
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
  // Server-side revoke exists at DELETE /account/api/oauth/sessions/kill/:session; the launcher does not revoke on sign-out.
  const resolved = resolveAccount(accounts, selector);
  if (!resolved) {
    return false;
  }

  delete accounts[resolved[0]];
  await saveAccounts(accounts);
  return true;
};
