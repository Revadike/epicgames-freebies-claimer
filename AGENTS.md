# AGENTS.md

Guidance for automated agents working in this repository. EpicGames Freebies Claimer is a dependency-free TypeScript CLI for Node.js 26 LTS.

## Constraints
- Zero runtime dependencies; `npm install` is for dev tooling only (TypeScript, ESLint, `node:test` types, fallow). Node 26 LTS runs `.ts` sources directly (`npm start`, type stripping); do not add a runtime transpiler or bundler.
- Strict TypeScript (`erasableSyntaxOnly`, `verbatimModuleSyntax`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `allowImportingTsExtensions`): no enums, namespaces, or parameter properties; use `import type`; keep `.ts` in relative imports (`tsc` rewrites for `dist/`).
- No `child_process`, `exec`, or `spawn`; never shell out to git, Python, or other processes.
- No synchronous `node:fs`; use `node:fs/promises` only. No environment-variable overrides; configuration lives in `config.json`.
- The CLI never opens a browser and sets `process.exitCode` (never calls `process.exit`).

## Commands
- `npm start` / `npm start -- --help` — run the CLI from TypeScript
- `npm run dev` — run with `node --watch`; `npm run start:prod` — run the built `dist/cli.js`
- `npm test` — all tests (`node --test "test/*.test.ts"`)
- `node --test test/foo.test.ts` — one test file; add `--test-name-pattern="name"` to filter tests
- `npm run test:coverage` — tests with Node's coverage report
- `npm run typecheck`, `npm run lint`, `npm run lint:fix` — TypeScript and ESLint
- `npm run check` — typecheck, lint, and tests
- `npm run build` — clean `dist/` and emit JavaScript from `src/`

## Architecture
- Feature-oriented layout: 18 TypeScript files in `src/` (top-level modules plus `src/epic/`), with GraphQL documents in `src/epic/queries.ts`.
- `cli.ts` — only entrypoint (`import.meta.main` guard; `parseCli`, `exitCodeFor`, and `dispatch` exported for tests). Owns strict `parseArgs`, help/version, exit codes, the interactive account menu (`readline/promises`), the headless loop (update check, first-run login, claim, notifications, sleep), the SIGINT/SIGTERM `AbortController`, and the max exit code across cycles. Creates the logger with `logDir: <dataDir>/logs`.
- `accounts.ts` — masking and selectors (`NO_ACCOUNTS_MESSAGE`, `accountLabel`, `maskAccountId`, `maskSelector`, `resolveAccount`, `selectAccounts`), login/list/remove flows, and the `SessionHandle` seam (`createSessionHandle`: label, effective country/locale with `US`/`en-US` fallback, `ensureFresh`, `withTokenRetry`; persists rotated tokens immediately). No readline UI.
- `checks.ts` — `evaluateGame` (catalog resolution, ownership, code-only, zero-price guard; returns `catalogItemIds` without mutating the game) and `purchaseGame` (launch purchase plus entitlement polling that tolerates transient errors and maps quickPurchase statuses/429). Both take `{ client?, signal? }`; auth-expired errors propagate, other failures become verdicts/outcomes.
- `claim.ts` — orchestration only: `runAccount`/`runAccounts` (discovery, checks, purchase, notifications) plus a once-per-account `ensureStoreEula` check right before purchasing when opted in via `config.acceptEulas` (default `false`); no `dryRun`. `inspect.ts` — read-only equivalent that groups accounts by effective region and never imports `claim.ts`.
- `errors.ts` (`errorMessage`, `HttpError`, `parseError`, `httpError`) and `types.ts` (all shared types; `interface` for objects, `type` for aliases) are the leaf contracts.
- `http.ts` — transport: total request deadline, `AbortSignal`, retries (GET/HEAD on network/429/5xx; other methods only with explicit `retryDelays`), `parseRetryAfter` for 429/503, and exported `DEFAULT_RETRY_DELAYS` reused by `epic/api.ts`.
- `logger.ts` — `Logger` (`info`/`warn`/`error`) and `createLogger` (per-instance queued daily file appends; returned logger adds `flush()`). Requires explicit `logDir`/`logPath` or stays console-only; never imports `storage.ts`. Writes `YYYY-MM-DD HH:mm:ss | LEVEL | message`; console is colored on TTY, files go to `<dataDir>/logs/YYYYMMDD.log`.
- `storage.ts` — data dir (`getDataDir`/`setDataDir`), `DEFAULT_CONFIG`, `loadConfig`, accounts persistence (`loadAccounts`, `saveAccounts`, `applySession`), `getPackageVersion`, and atomic JSON writes.
- `notify.ts` — `buildNotifications` (claimed/no-freebie, failures, auth-expired/error order) and `sendNotifications` (best-effort 10s POST, no retries, never logs the URL).
- `update.ts` — semver and stateless notification-only GitHub Releases check `checkForUpdate(config, logger, version, { apiUrl?, signal? })`; logs a warning for a newer release or failed request, aborts return silently, no caching or state file, never throws. Disabled by `--no-update-check` or `checkForUpdates: false`.
- `src/epic/`: `constants.ts` (URLs, User-Agents, credentials/scopes, timeouts, default region, store EULA key), `api.ts` (`createEpicClient` seam plus discovery/catalog/entitlements/EULA/purchase clients and the default `epicClient` adapter), `auth.ts` (DPoP/PKCE login, refresh, `ensureFresh`, `AuthExpiredError`/`isAuthExpired`), `callback.ts` (callback URL validation including effective port, loopback listener, pasted-URL reader), `promotions.ts` (slug normalization, placeholder detection, feed/sales parsing, merge/dedupe).
  - `auth.ts` uses the released SISU client, reuses the DPoP nonce across the login chain, retries token requests via `http.ts`, and diagnoses challenge responses; tests use the `createAuth` seam. Alternative endpoints/sources stay as code comments.
- Flow: `cli.ts` loads config and accounts, then `claim.runAccounts` or `inspect` creates `SessionHandle`s (`accounts.ts`), discovers free games (`discoverFreeGames` merges the static feed and GraphQL sales; fails only when both fail; partial errors in `Discovery.errors`), calls `checks.evaluateGame`, optionally `checks.purchaseGame`, and builds notifications. Checks and orchestration call an `EpicClient` (default `epicClient` from `epic/api.ts`).
- GraphQL documents live in `src/epic/queries.ts` as `/* GraphQL */` template-literal constants; the GraphQL editor extension highlights comment-delimited template literals in TypeScript. Do not use `with { type: 'text' }` (flag-gated in Node 26) or runtime `.graphql` asset files. `package.json` `files` ships only `dist`, and the Docker runtime image copies `dist/`.
- Data directory (`data/`, or `--data <dir>`): `config.json` (written with `DEFAULT_CONFIG` when absent; `data/config.example.json` mirrors it), `accounts.json` keyed by `accountId`, and daily logs under `logs/`. `data/` is gitignored except `config.example.json`. Webhooks are best-effort HTTP (`json`/`text`).
- Ownership comes from entitlements (`findOwned` matches namespace, active status, and catalog item/offer id; it intentionally ignores grant type and the `active` flag); there is no `history.json`. Claims must pass the zero-price guard and only count after entitlement confirmation. Persist `accounts.json` immediately after refresh-token rotation and keep the DPoP private key stable.
- Exit codes: `0` success, `1` error/claim failure, `2` auth expired. `--alt-login` implies `--login`.

## Conventions
- Prefer fewer cohesive files over fragmentation; keep modules cohesive (100-200 LOC soft target, ~300 acceptable); split only when a file mixes unrelated concerns.
- No barrel `index.ts` files; import sibling files directly. Leaf modules must not import a parent facade; keep the runtime graph acyclic.
- `errors.ts` is the leaf error contract used by `http.ts` and feature modules instead of owning error types. Callers `await logger.flush()` before exit.
- `storage.loadConfig` merges partial config files over `DEFAULT_CONFIG` (missing keys default; malformed JSON throws).
- Interactive UI stays at the edges: the account menu lives in `cli.ts`; `epic/callback.ts` reads a pasted callback URL with `node:readline/promises`. Domain modules take callbacks or arguments and never prompt.
- Style is enforced by ESLint (`@stylistic`): 2-space indent, single quotes, semicolons, no trailing commas, arrow function expressions (`func-style: expression`), template literals, object shorthand, and blank lines after `if` blocks and import groups. `.editorconfig` enforces LF and a final newline. Prefer `npm run lint:fix` over hand-formatting.
- Single-line internal comments use `//`. Exported APIs use concise multi-line TSDoc (`@param`/`@returns`; fenced code blocks only when useful). No one-line `/** ... */` comments and no decorative separator comments.
- Tests use `node:test` and `node:assert/strict`, are fixture-driven, and share `test/helpers.ts` (recording logger, session/config/game factories, local HTTP server, temp dirs via `useTempDataDir`/`setDataDir`). JSON fixtures live in `test/fixtures/`. Inject fake `EpicClient`s and `SessionHandle`s; use `createAuth`/`createEpicClient` for local endpoints; never call live Epic APIs.

### Do's

- **Plan big tasks with subagents:** break down large tasks and delegate planning or execution to subagents.
- **Reuse and DRY:** reuse existing code before adding new code, and extract shared logic instead of duplicating it.
- **Keep it small:** prefer the simplest implementation that solves the problem.
- **Document what is not obvious:** TSDoc for functions, composables, and complex components.
- **Keep these files current:** update the relevant AGENTS.md and README.md when needed (strictly when important conventions, workflows, or architectural changes occur).

### Don'ts

- **No decorative comments:** no `// ---` or visual separator blocks; keep comments functional and brief.
- **No bloat:** no unnecessary variables, helpers, or abstractions.
- **No repetition:** do not duplicate logic or markup.
- **No global pollution:** avoid single-use global variables.

## Glossary
- **Account**: An Epic Games account stored locally with its login session and regional preferences.
- **Account Session**: The stored login state for an account, including access and refresh tokens, expiry times, profile details, and the DPoP key.
- **Data Directory**: The folder holding configuration, stored accounts, and daily logs.
- **Free Game**: An Epic Games Store promotion currently offered at no cost during its active window.
- **Discovery**: The process of finding active and upcoming free games from Epic's store sources.
- **Game Evaluation**: The per-game check of catalog details, ownership, code-only status, and zero-price eligibility before a claim.
- **Session Handle**: The per-account runtime view that provides the masked label, effective region, and authenticated actions with automatic refresh and retry.
- **Purchase Outcome**: The result of attempting to claim a game, ranging from confirmed ownership to rejection, error, or unconfirmed status.
- **Epic Client**: The gateway used by claim and inspection flows to reach Epic's store and account services for discovery, checks, and purchases.
- **Claim Run**: A single pass over one or more accounts that discovers free games, evaluates them, purchases eligible ones, and confirms ownership.
- **Update Check**: A notification-only comparison of the running version against the latest GitHub release.
- **Webhook Notification**: A best-effort HTTP POST summarizing claim results to a configured endpoint.

### Iron rule

Be consistent, DRY, reuse wherever possible, minimize bloat and keep the code as simple as possible.

## Security
- Never commit, log, or print tokens, DPoP private keys, full account IDs, emails, webhook URLs, or contents of `data/accounts.json`. Mask account IDs to the last 6 characters and use masked labels.
- Never read or echo `.env` or real account data in tests or logs; use synthetic tokens and fixtures.
- JSON writes are atomic (temp file + flush + rename) with `0600` file mode and `0700` directories.

## Docs and done
- Update `README.md` when public CLI flags, config fields, or account/config schemas change. Keep `docs/docker.md` and `docs/github-actions.md` current, and update this file (including the glossary) when conventions, architecture boundaries, or domain terms change.
- Done when `npm run check` and `npm run build` pass, behavior changes have focused tests, and no secrets, logs, or generated data are committed.
