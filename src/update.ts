import { errorMessage } from './errors.ts';
import { request } from './http.ts';
import type { Logger } from './logger.ts';
import type { Config } from './types.ts';

const SEMVER_PATTERN = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const RELEASES_URL = 'https://api.github.com/repos/Revadike/epicgames-freebies-claimer/releases/latest';
const USER_AGENT_SUFFIX = '(+https://github.com/Revadike/epicgames-freebies-claimer)';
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

const compareIdentifier = (a: string | undefined, b: string | undefined): number => {
  if (a === b) {
    return 0;
  }

  if (a === undefined) {
    return -1;
  }

  if (b === undefined) {
    return 1;
  }

  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) {
    return Number(a) > Number(b) ? 1 : -1;
  }

  if (aNumeric !== bNumeric) {
    return aNumeric ? -1 : 1;
  }

  return a > b ? 1 : -1;
};

const comparePrerelease = (a: string, b: string): number => {
  if (!a || !b) {
    return Number(Boolean(b)) - Number(Boolean(a));
  }

  const left = a.split('.');
  const right = b.split('.');
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const result = compareIdentifier(left[index], right[index]);
    if (result !== 0) {
      return result;
    }
  }

  return 0;
};

/**
 * Compare two semantic versions.
 *
 * @param a - First version string.
 * @param b - Second version string.
 * @returns `-1` when `a` is older, `0` when equal or unparseable, and `1` when newer.
 */
export const compareSemver = (a: string, b: string): number => {
  const left = parseSemver(a);
  const right = parseSemver(b);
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
export const isNewer = (remote: string, current: string): boolean => compareSemver(remote, current) > 0;

/**
 * Check GitHub Releases for a newer version and log a warning when one is available.
 * The check is notification-only, keeps no state, and never throws.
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

  try {
    const response = await request(options.apiUrl ?? RELEASES_URL, {
      headers: {
        'User-Agent': `epicgames-freebies-claimer/${version} ${USER_AGENT_SUFFIX}`,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      timeoutMs: UPDATE_TIMEOUT_MS,
      retryDelays: [],
      signal: options.signal
    });
    if (options.signal?.aborted) {
      return;
    }

    if (response.status === 200) {
      const release = JSON.parse(response.text) as ReleaseResponse;
      if (isNewer(release.tag_name, version)) {
        logger.warn(`There is a new release available (${release.tag_name}): ${release.html_url}`);
      }

      return;
    }

    if (response.status !== 304) {
      logger.warn(`Failed to check for updates (HTTP ${response.status})`);
    }
  } catch (error) {
    if (options.signal?.aborted) {
      return;
    }

    logger.warn(`Failed to check for updates (${errorMessage(error)})`);
  }
};
