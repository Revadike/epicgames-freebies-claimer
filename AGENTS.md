# AGENTS.md

Guidance for automated agents working in this repository. EpicGames Freebies Claimer is a dependency-free TypeScript CLI for Node.js 26 LTS.

## Constraints
- Zero runtime dependencies; `npm install` is for dev tooling only (TypeScript, ESLint, `node:test` types).
- Node 26 LTS runs `.ts` sources directly (`npm start`, type stripping); do not add a runtime transpiler or bundler.
- No `child_process`, `exec`, or `spawn`; never shell out to git, Python, or other processes.
- No synchronous `node:fs`; use `node:fs/promises` only.
- Keep Epic HTTP behavior under `src/epic/`. Non-Epic HTTP is limited to the GitHub Releases update check and the optional webhook; all requests go through `src/http.ts`.
- Be consistent, DRY, and minimal: reuse existing code, avoid bloat, and keep comments functional.

## Commands
- `npm start` / `npm start -- --help` — run the CLI from TypeScript
- `npm test` — all tests with `node:test`; `node --test test/foo.test.ts` — one file
- `npm run typecheck`, `npm run lint` — TypeScript and ESLint
- `npm run check` — typecheck, lint, and tests
- `npm run build` — emit `dist/`

## Architecture
- Simple feature-oriented layout of 15 TypeScript files: top-level modules, `src/epic/`, and `queries/*.graphql` assets.
- Top-level `src/`:
  - `cli.ts` — entrypoint: strict `parseArgs`, help/version, dispatch, default headless loop (update check, first-run login, claim, notifications), SIGINT/SIGTERM shutdown, and exit codes `0`/`1`/`2`.
  - `logger.ts` — `Logger`/`FileLogger` interfaces, `createLogger` (per-instance async daily log queue with `info`/`warn`/`error` and `flush`), and `errorMessage`.
  - `http.ts` — transport (`request`, `requestJson`, retries/`Retry-After`) plus `HttpError`, `parseError`, and `httpError`.
  - `storage.ts` — data paths, `DEFAULT_CONFIG`, config load, accounts persistence (`loadAccounts`, `saveAccounts`, `applySession`), `getPackageVersion`, and atomic `writeJson`.
  - `accounts.ts` — login/refresh/manage/interactive flows, identity/masking/selectors, and `SessionHandle`/`createSessionHandle`.
  - `claim.ts` — zero-price/ownership/session checks (`checkGame`/`checkPrice`), `purchaseGame`, `runAccount`/`runAccounts`, and notifications via `notify.ts`.
  - `inspect.ts` — read-only discovery, ownership, and price check (`inspect`).
  - `notify.ts` — `sendNotifications` and `buildNotifications`.
  - `update.ts` — semver comparison, 24h update cache, and `checkForUpdate`.
  - `types.ts` — all shared/app/Epic types in one leaf file.
- `src/epic/`:
  - `constants.ts` — URLs, User-Agents, client credentials/scopes, timeouts.
  - `api.ts` — GraphQL lazy async query loading plus discovery/catalog/entitlements/purchase clients.
  - `auth.ts` — DPoP/PKCE login, refresh, `ensureFresh`, and auth errors.
  - `callback.ts` — callback URL parse, loopback listener, manual paste.
  - `promotions.ts` — slug/offer, windows, feed, sales, merge.
- `types.ts` is the single shared type leaf file. Use `interface` for object shapes, `type` for aliases, and `import type` for type-only imports (`verbatimModuleSyntax` + Node type stripping).
- No barrel `index.ts` files; import sibling files directly. Leaf modules must not import a parent facade; keep the runtime graph acyclic.
- GraphQL documents are real assets in `queries/` (`searchStoreQuery.graphql`, `catalogOfferQuery.graphql`), loaded asynchronously via `readFile(new URL(..., import.meta.url))` (works from both `src/` and `dist/`). Native text imports are experimental/flag-gated in Node 26, so do not use `with { type: 'text' }`. `package.json` `files` ships `queries/` and the Docker runtime image copies it.
- Data directory (`data/`, or `--data <dir>`): `config.json` (written with hard-coded defaults when absent; `config.example.json` mirrors them), `accounts.json` keyed by `accountId`, `update-check.json` (24h cache), and daily logs under `logs/`. JSON writes are atomic (temp file + flush + rename, mode `0600`).
- Logs use `YYYY-MM-DD HH:mm:ss | LEVEL | message` on the console and append asynchronously per instance to daily files under `<dataDir>/logs/YYYYMMDD.log`; call `await logger.flush()` before exit.
- Update checks are GitHub Releases notification-only (semver comparison, ETag/cache, disabled by `--no-update-check` or `checkForUpdates: false`); no git, auto-install, or re-exec. Webhooks are best-effort HTTP with `json`/`text` formats. There are no environment-variable overrides.
- Ownership checks use entitlements; there is no `history.json`. Persist `accounts.json` immediately after any refresh-token rotation and keep the DPoP private key stable.
- Claims must pass the GraphQL zero-price guard and are only successful after entitlement confirmation.
- `--alt-login` implies `--login`; the CLI uses strict `parseArgs`, never opens a browser, and sets `process.exitCode` (never `process.exit`).

## Conventions
- Prefer fewer cohesive files over over-fragmentation; feature-oriented and simple.
- Keep modules cohesive: 100-200 LOC is a soft target and ~300 LOC is acceptable for cohesive modules; split only when a file mixes unrelated concerns.
- Single-line internal comments use `//`. Exported APIs use concise multi-line TSDoc (`@param`/`@returns`; fenced code blocks only when useful). No one-line `/** ... */` comments and no decorative separator comments.
- Tests are fixture-driven with `node:test` and `node:assert/strict`, local HTTP servers, fixtures under `test/fixtures/`, and temporary data directories via `setDataDir`. Never call live Epic APIs in tests.

## Security
- Never commit, log, or print tokens, DPoP private keys, full account IDs, emails, webhook URLs, or contents of `data/accounts.json`. Mask account IDs to the last 6 characters and use masked labels.
- Never read or echo `.env` or real account data in tests or logs; use synthetic tokens and fixtures.
- JSON writes are atomic (temp file + flush + rename) and created with `0600` permissions.

## Docs and done
- Update `README.md` when public CLI flags, config fields, or account/config schemas change. Keep `docs/docker.md` and `docs/github-actions.md` current, and update this file when conventions or architecture boundaries change.
- Done when `npm run check` and `npm run build` pass, behavior changes have focused tests, and no secrets, logs, or generated data are committed.
