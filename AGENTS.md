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
- `npm test` — all tests (`node --test "test/*.test.ts"`); `node --test test/foo.test.ts` — one file
- `npm run typecheck`, `npm run lint` — TypeScript and ESLint
- `npm run check` — typecheck, lint, and tests
- `npm run build` — emit `dist/`

## Architecture
- Simple feature-oriented layout of 18 TypeScript files: top-level modules, `src/epic/`, and `queries/*.graphql` assets.
- Top-level `src/`:
  - `cli.ts` — CLI edge: strict `parseArgs`, help/version, `dispatch` returning exit codes, the interactive account menu (`readline/promises`), and the default headless loop (update check, first-run login, claim, notifications). Creates the logger with `logDir: <dataDir>/logs`; owns the SIGINT/SIGTERM `AbortController` threaded into update, claim, notification HTTP, and loop sleep; the exit code retains the highest severity across cycles.
  - `accounts.ts` — account identity/masking/selectors (`NO_ACCOUNTS_MESSAGE`, `accountLabel`, `maskAccountId`, `maskSelector`, `resolveAccount`, `selectAccounts`), login/refresh/manage flows, and `SessionHandle`/`createSessionHandle` (label, effective country/locale, `ensureFresh`, `refresh`, `withTokenRetry`; persists rotated tokens immediately). No readline UI.
  - `checks.ts` — per-game `evaluateGame` (verdict with `catalogItemIds` without mutating the game: catalog resolution, ownership, code-only, price rejection) and `purchaseGame` (purchase plus entitlement confirmation polling). Both accept an optional `EpicClient` and `AbortSignal`.
  - `claim.ts` — claim orchestration only: `runAccount`/`runAccounts` (discovery, checks, purchase, notifications). No `dryRun`; `--dry-run` remains a CLI alias for `--inspect`.
  - `inspect.ts` — read-only discovery, ownership, and price check via `evaluateGame` and the optional `EpicClient`; never imports `claim.ts`.
  - `errors.ts` — leaf error contract: `errorMessage`, `HttpError`, `parseError`, `httpError`.
  - `http.ts` — transport only: `request`/`requestJson` with a total request deadline, optional `AbortSignal`, retry handling, `parseRetryAfter` for 429/503, and exported `DEFAULT_RETRY_DELAYS` reused by `epic/api.ts`.
  - `logger.ts` — `Logger` interface and `createLogger` (per-instance async daily log queue with `info`/`warn`/`error` and `flush`). Takes `logDir` or `logPath`; no storage dependency; console-only when neither is given.
  - `storage.ts` — data paths, `DEFAULT_CONFIG`, `loadConfig` (validates every field, warns and falls back per field; non-object files fall back to all defaults; malformed JSON still throws), accounts persistence (`loadAccounts`, `saveAccounts`, `applySession`), `getPackageVersion`, and atomic `writeJson`.
  - `notify.ts` — `sendNotifications` and `buildNotifications`.
  - `update.ts` — semver comparison, 24h update cache, and `checkForUpdate(config, logger, version, { apiUrl?, signal? })`; only 200/304 update `checkedAt`, 403/429 rate limits use `x-ratelimit-reset` or `Retry-After`, and aborts return silently.
  - `types.ts` — all shared/app/Epic types in one leaf file.
- `src/epic/`:
  - `constants.ts` — URLs, User-Agents, client credentials/scopes, timeouts.
  - `api.ts` — GraphQL memoized lazy async query loading plus discovery/catalog/entitlements/purchase clients; reuses `DEFAULT_RETRY_DELAYS`.
  - `auth.ts` — DPoP/PKCE login (async key generation, `crypto.hash` PKCE), refresh, `ensureFresh`, and auth errors.
  - `callback.ts` — callback URL parse (validates effective port when omitted), loopback listener, manual paste via `readline/promises`.
  - `client.ts` — `epicClient`, the default `EpicClient` adapter used by claim and inspect; tests inject fakes through the same interface.
  - `promotions.ts` — slug/offer, windows, feed, sales, merge.
- `types.ts` is the single shared type leaf file. Use `interface` for object shapes, `type` for aliases, and `import type` for type-only imports (`verbatimModuleSyntax` + Node type stripping).
- No barrel `index.ts` files; import sibling files directly. Leaf modules must not import a parent facade; keep the runtime graph acyclic.
- `SessionHandle` (`accounts.ts`) and `EpicClient` (`types.ts`, default adapter `epic/client.ts`) are the main seams: claim and inspect create handles and call the injected client; tests pass fake clients instead of live HTTP.
- Data flow: `cli.ts` loads config and accounts, then `claim.runAccounts` or `inspect` creates a `SessionHandle`, discovers free games, calls `checks.evaluateGame`, optionally `checks.purchaseGame`, and turns results into notifications; the headless loop also runs the update check and sleeps between cycles.
- GraphQL documents are real assets in `queries/` (`searchStoreQuery.graphql`, `catalogOfferQuery.graphql`), loaded asynchronously via `readFile(new URL(..., import.meta.url))` (works from both `src/` and `dist/`). Native text imports are experimental/flag-gated in Node 26, so do not use `with { type: 'text' }`. `package.json` `files` ships `queries/`, the Docker runtime image copies it, and `.fallowrc.json` ignores `queries/**` because the assets are loaded at runtime.
- Data directory (`data/`, or `--data <dir>`): `config.json` (written with hard-coded defaults when absent; `config.example.json` mirrors them; invalid values warn and fall back to their default), `accounts.json` keyed by `accountId`, `update-check.json` (24h cache), and daily logs under `logs/`. JSON writes are atomic (temp file + flush + rename, mode `0600`).
- Logs use `YYYY-MM-DD HH:mm:ss | LEVEL | message` on the console and append asynchronously per instance to daily files under `<dataDir>/logs/YYYYMMDD.log`; the CLI passes `logDir: <dataDir>/logs`, and callers `await logger.flush()` before exit.
- Update checks are GitHub Releases notification-only (semver comparison, ETag/cache, disabled by `--no-update-check` or `checkForUpdates: false`; failed checks are not cached); no git, auto-install, or re-exec. Webhooks are best-effort HTTP with `json`/`text` formats. There are no environment-variable overrides.
- Ownership checks use entitlements; there is no `history.json`. Persist `accounts.json` immediately after any refresh-token rotation and keep the DPoP private key stable.
- Claims must pass the GraphQL zero-price guard and are only successful after entitlement confirmation.
- `--alt-login` implies `--login`; the CLI uses strict `parseArgs`, never opens a browser, and sets `process.exitCode` (never `process.exit`).

## Conventions
- Prefer fewer cohesive files over over-fragmentation; feature-oriented and simple.
- Keep modules cohesive: 100-200 LOC is a soft target and ~300 LOC is acceptable for cohesive modules; split only when a file mixes unrelated concerns.
- Interactive UI stays at the edges: the account menu lives in `cli.ts`; `epic/callback.ts` reads a pasted callback URL with `node:readline/promises`. Domain modules take callbacks or arguments and never prompt.
- `errors.ts` is the leaf error contract: `HttpError`, `parseError`, `httpError`, and `errorMessage`. `logger.ts` and `http.ts` import it instead of owning error types.
- Keep the `checks.ts`/`EpicClient` seam: claim and inspect call checks with an optional `EpicClient` (default `epic/client.ts`); tests pass fake clients through the same interface.
- Logger file output requires an explicit `logDir` or `logPath`; `logger.ts` must not import `storage.ts`. Without either option, logging stays console-only.
- Config validation lives in `storage.loadConfig`: warn and fall back to defaults per invalid field (missing keys default; non-object config falls back to all defaults with a warning); malformed JSON still throws.
- Single-line internal comments use `//`. Exported APIs use concise multi-line TSDoc (`@param`/`@returns`; fenced code blocks only when useful). No one-line `/** ... */` comments and no decorative separator comments.
- Tests are fixture-driven with `node:test` and `node:assert/strict`, run via `node --test "test/*.test.ts"`, and share `test/helpers.ts` (recording logger, session/config/game fixtures, local HTTP server, temp data dirs under the OS temp dir). Fixtures live under `test/fixtures/`, and tests use temporary data directories via `setDataDir`. Never call live Epic APIs in tests.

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

### Iron rule

Be consistent, DRY, reuse wherever possible, minimize bloat and keep the code as simple as possible.

## Security
- Never commit, log, or print tokens, DPoP private keys, full account IDs, emails, webhook URLs, or contents of `data/accounts.json`. Mask account IDs to the last 6 characters and use masked labels.
- Never read or echo `.env` or real account data in tests or logs; use synthetic tokens and fixtures.
- JSON writes are atomic (temp file + flush + rename) and created with `0600` permissions.

## Docs and done
- Update `README.md` when public CLI flags, config fields, or account/config schemas change. Keep `docs/docker.md` and `docs/github-actions.md` current, and update this file and `GLOSSARY.md` when conventions, architecture boundaries, or domain terms change.
- Done when `npm run check` and `npm run build` pass, behavior changes have focused tests, and no secrets, logs, or generated data are committed.
