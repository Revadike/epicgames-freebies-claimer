import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { Accounts, AccountSession, Config } from './types.ts';

const CONFIG_FILE = 'config.json';
const ACCOUNTS_FILE = 'accounts.json';

const getProjectRoot = (): string => resolve(import.meta.dirname, '..');

let dataDirOverride: string | undefined;

/**
 * Override the data directory for the current process.
 *
 * @param dir - Directory to use instead of `<projectRoot>/data`, or `undefined` to reset.
 */
export const setDataDir = (dir: string | undefined): void => {
  dataDirOverride = dir ? resolve(dir) : undefined;
};

/**
 * Directory holding configuration, accounts, daily logs, and the update cache.
 *
 * @returns The directory set by `setDataDir` when present, otherwise `<projectRoot>/data`.
 */
export const getDataDir = (): string => dataDirOverride ?? join(getProjectRoot(), 'data');

/**
 * Read the package version from `package.json`.
 *
 * @returns The `version` field of the root `package.json`.
 */
export const getPackageVersion = async (): Promise<string> =>
  (JSON.parse(await readFile(join(getProjectRoot(), 'package.json'), 'utf8')) as { version: string }).version;

/**
 * Default configuration written to `config.json` on first run.
 *
 * @example
 * ```json
 * {
 *   "country": "US",
 *   "locale": "en-US",
 *   "loop": false,
 *   "delay": 1440,
 *   "checkForUpdates": true,
 *   "webhookUrl": null,
 *   "webhookFormat": "json",
 *   "notifyIfNoUnclaimedFreebies": false
 * }
 * ```
 */
export const DEFAULT_CONFIG: Config = {
  country: 'US',
  locale: 'en-US',
  loop: false,
  delay: 1440,
  checkForUpdates: true,
  webhookUrl: null,
  webhookFormat: 'json',
  notifyIfNoUnclaimedFreebies: false
};

/**
 * Write a JSON value atomically via a temporary file in the target directory.
 *
 * Creates the parent directory when missing with owner-only permissions.
 *
 * @param path - Destination file path.
 * @param value - JSON-serializable value to write.
 */
export const writeJson = async (path: string, value: unknown): Promise<void> => {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flush: true
    });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {
      // Cleanup failures must not mask the write error.
    });
    throw error;
  }
};

/**
 * Load `config.json`, creating it with defaults on first run.
 *
 * @returns The merged configuration.
 */
export const loadConfig = async (): Promise<Config> => {
  const configPath = join(getDataDir(), CONFIG_FILE);
  try {
    const parsed = JSON.parse(await readFile(configPath, 'utf8')) as Partial<Config>;
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }

    await writeJson(configPath, DEFAULT_CONFIG);
    return { ...DEFAULT_CONFIG };
  }
};

/**
 * Load stored accounts from `accounts.json`.
 *
 * @returns Stored sessions keyed by account id, or an empty map when missing.
 */
export const loadAccounts = async (): Promise<Accounts> => {
  try {
    return JSON.parse(await readFile(join(getDataDir(), ACCOUNTS_FILE), 'utf8')) as Accounts;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }

    throw error;
  }
};

/**
 * Persist accounts atomically via a temporary file and rename.
 *
 * @param accounts - Full account map to write to `accounts.json`.
 */
export const saveAccounts = async (accounts: Accounts): Promise<void> => {
  await writeJson(join(getDataDir(), ACCOUNTS_FILE), accounts);
};

/**
 * Persist a refreshed or newly logged-in session when its tokens changed.
 *
 * @param accounts - Mutable account map shared by the process.
 * @param accountId - Epic account id owning the session.
 * @param next - Latest session returned by login or token refresh.
 * @returns `true` when the map changed and `accounts.json` was written.
 */
export const applySession = async (accounts: Accounts, accountId: string, next: AccountSession): Promise<boolean> => {
  const current = accounts[accountId];
  if (current && current.accessToken === next.accessToken && current.refreshToken === next.refreshToken) {
    return false;
  }

  accounts[accountId] = next;
  await saveAccounts(accounts);
  return true;
};
