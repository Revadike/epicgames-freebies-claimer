import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from './errors.ts';
import { parseRetryAfter, request } from './http.ts';
import type { Logger } from './logger.ts';
import { getDataDir, writeJson } from './storage.ts';
import type { Config, HttpResponse } from './types.ts';

const CACHE_FILE = 'update-check.json';
const SEMVER_PATTERN = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const RELEASES_URL = 'https://api.github.com/repos/Revadike/epicgames-freebies-claimer/releases/latest';
const USER_AGENT_SUFFIX = '(+https://github.com/Revadike/epicgames-freebies-claimer)';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 5000;

/**
 * Parsed semantic version used by the update check.
 */
interface Semver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

interface ReleaseResponse {
  tag_name: string;
  html_url: string;
}

interface UpdateCache {
  checkedAt?: string;
  etag?: string;
  latestTag?: string;
  releaseUrl?: string;
  notifiedTag?: string;
  rateLimitedUntil?: string;
}

/**
 * Parse a version tag that may start with `v` or `V`.
 * Prerelease identifiers are kept and build metadata after `+` is ignored.
 *
 * @param raw - Version string such as `v2.0.0` or `1.2.3-beta.1+build`.
 * @returns The parsed version, or `null` when invalid.
 */
export const parseSemver = (raw: string): Semver | null => {
  const match = raw.trim().match(SEMVER_PATTERN);
  if (!match) {
    return null;
  }

  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ?? '' };
};

const comparePrerelease = (a: string, b: string): number => {
  if (a === b) {
    return 0;
  }

  if (!a || !b) {
    return a ? -1 : 1;
  }

  const left = a.split('.');
  const right = b.split('.');
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const x = left[index];
    const y = right[index];
    if (x === undefined || y === undefined) {
      return x === undefined ? -1 : 1;
    }

    if (x === y) {
      continue;
    }

    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      return Number(x) > Number(y) ? 1 : -1;
    }

    if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    }

    return x > y ? 1 : -1;
  }

  return 0;
};

/**
 * Compare two semantic versions.
 *
 * @param a - First version string or parsed version.
 * @param b - Second version string or parsed version.
 * @returns `-1` when `a` is older, `0` when equal or unparseable, and `1` when newer.
 */
export const compareSemver = (a: string | Semver, b: string | Semver): number => {
  const left = typeof a === 'string' ? parseSemver(a) : a;
  const right = typeof b === 'string' ? parseSemver(b) : b;
  if (!left || !right) {
    return 0;
  }

  const core = left.major - right.major || left.minor - right.minor || left.patch - right.patch;
  return core !== 0 ? Math.sign(core) : comparePrerelease(left.prerelease, right.prerelease);
};

/**
 * Check whether a remote release tag is newer than the current version.
 *
 * @param remote - Remote release tag, for example `V2.0.1`.
 * @param current - Current package version, for example `2.0.0`.
 * @returns `true` when the remote version is strictly newer.
 */
export const isNewer = (remote: string, current: string): boolean => {
  const remoteVersion = parseSemver(remote);
  const currentVersion = parseSemver(current);
  return remoteVersion !== null && currentVersion !== null && compareSemver(remoteVersion, currentVersion) > 0;
};

/**
 * Load the update check cache, falling back to an empty cache on any failure.
 *
 * @param dataDir - Directory containing `update-check.json`.
 * @returns The parsed cache, or `{}` when missing, unreadable, or invalid.
 */
const loadUpdateCache = async (dataDir: string): Promise<UpdateCache> => {
  try {
    return (JSON.parse(await readFile(join(dataDir, CACHE_FILE), 'utf8')) as UpdateCache | null) ?? {};
  } catch {
    // Missing or unreadable cache falls back to a fresh check.
    return {};
  }
};

/**
 * Persist the update check cache as best effort.
 *
 * @param dataDir - Directory containing `update-check.json`.
 * @param cache - Cache data to write.
 */
const saveUpdateCache = async (dataDir: string, cache: UpdateCache): Promise<void> => {
  try {
    await writeJson(join(dataDir, CACHE_FILE), cache);
  } catch {
    // Cache persistence is best-effort and must not affect the run.
  }
};

const isCacheFresh = (cache: UpdateCache, now: number): boolean => {
  const rateLimitedUntil = cache.rateLimitedUntil ? Date.parse(cache.rateLimitedUntil) : 0;
  const checkedAt = cache.checkedAt ? Date.parse(cache.checkedAt) : 0;
  return rateLimitedUntil > now || now - checkedAt < CACHE_TTL_MS;
};

const applyResponse = (response: HttpResponse, cache: UpdateCache, version: string, logger: Logger, now: number): boolean => {
  if (response.status === 304) {
    cache.checkedAt = new Date(now).toISOString();
    return true;
  }

  if (response.status === 200) {
    const release = JSON.parse(response.text) as ReleaseResponse;
    cache.checkedAt = new Date(now).toISOString();
    if (response.headers.etag) {
      cache.etag = String(response.headers.etag);
    }

    cache.latestTag = release.tag_name;
    cache.releaseUrl = release.html_url;
    if (isNewer(release.tag_name, version) && cache.notifiedTag !== release.tag_name) {
      cache.notifiedTag = release.tag_name;
      logger.warn(`There is a new release available (${release.tag_name}): ${release.html_url}`);
    }

    return true;
  }

  if (response.status === 403 || response.status === 429) {
    const reset = Number(response.headers['x-ratelimit-reset']);
    const until = Number.isFinite(reset) && reset > 0 ? reset * 1000 : parseRetryAfter(response.headers, now);
    if (until !== undefined) {
      cache.rateLimitedUntil = new Date(until).toISOString();
    }

    logger.warn(`Failed to check for updates (HTTP ${response.status})`);
    return until !== undefined;
  }

  logger.warn(`Failed to check for updates (HTTP ${response.status})`);
  return false;
};

/**
 * Check GitHub Releases for a newer version and warn once per release tag.
 * Successful checks are cached for 24 hours; failures are not cached and never throw.
 *
 * @param config - Application configuration controlling whether checks run.
 * @param logger - Logger for update notices and warnings.
 * @param version - Current package version to compare against release tags.
 * @param options - Optional endpoint override and shutdown signal.
 */
export const checkForUpdate = async (
  config: Config,
  logger: Logger,
  version: string,
  options: { apiUrl?: string; signal?: AbortSignal } = {}
): Promise<void> => {
  if (!config.checkForUpdates || options.signal?.aborted) {
    return;
  }

  const dataDir = getDataDir();
  const cache = await loadUpdateCache(dataDir);
  const now = Date.now();
  if (isCacheFresh(cache, now)) {
    return;
  }

  const headers: Record<string, string> = {
    'User-Agent': `epicgames-freebies-claimer/${version} ${USER_AGENT_SUFFIX}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (cache.etag) {
    headers['If-None-Match'] = cache.etag;
  }

  let changed = false;
  try {
    const response = await request(options.apiUrl ?? RELEASES_URL, {
      headers,
      timeoutMs: UPDATE_TIMEOUT_MS,
      retryDelays: [],
      signal: options.signal
    });
    if (options.signal?.aborted) {
      return;
    }

    changed = applyResponse(response, cache, version, logger, now);
  } catch (error) {
    if (options.signal?.aborted) {
      return;
    }

    logger.warn(`Failed to check for updates (${errorMessage(error)})`);
  }

  if (changed) {
    await saveUpdateCache(dataDir, cache);
  }
};
