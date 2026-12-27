# EpicGames Freebies Claimer
![image](https://user-images.githubusercontent.com/4411977/74479432-6a6d1b00-4eaf-11ea-930f-1b89e7135887.png)

## Description
Claim [available free game promotions](https://www.epicgames.com/store/free-games) from the Epic Games Store.

## Requirements
 * [Node.js](https://nodejs.org/download/) 26 LTS or newer (no runtime dependencies; `npm install` is dev-only)
 * Optional: [Docker](https://docs.docker.com/get-docker/) (see [docs/docker.md](docs/docker.md))

## Quick start
0. (Optional) ☆ Star this project :)
1. Clone or download this repository
2. Run `npm start` (creates `data/config.json` with default settings on first run)
3. Open the printed login URL in your browser
4. Sign in to Epic Games and approve the login
5. Wait for the account to be saved to `data/accounts.json` and the first claim to finish

## Accounts
`--login` runs the PKCE flow and prints an authorize URL; the tool never opens a browser. By default it listens on an ephemeral `127.0.0.1` loopback port at `/launcher/authorized`.

On SSH/VPS or headless hosts, pass `--alt-login` to skip the listener and paste the full redirected callback URL (`http://127.0.0.1.../launcher/authorized?code=...&state=...`) instead. Accounts are stored in `data/accounts.json` keyed by `accountId` with `email`, `displayName`, `country`, and `locale` metadata. Refresh tokens rotate on every refresh and persist immediately; the DPoP key stays stable for the refresh token lifetime. Tokens, keys, full ids, and emails are never logged.

## CLI flags
| Flag | Behavior |
| --- | --- |
| *(none)* | Headless: update check, first-run login, claim all accounts, optional webhook, loop if enabled |
| `--login` | PKCE login; add or update an account |
| `--alt-login` | Login without a listener; paste the callback URL (implies `--login`; SSH/VPS) |
| `--interactive` | Interactive account manager |
| `--list-accounts` | List accounts with masked labels and ids |
| `--remove-account <account>` | Remove by accountId, email, or displayName |
| `--refresh` | Force refresh-token rotation (`--account` restricts) |
| `--account <account>` | Restrict claim, refresh, or inspect to one account |
| `--inspect` / `--dry-run` | Read-only discovery, placeholder, ownership, and price check; never purchases or notifies |
| `--help`, `--version` | Usage and version |

The default run is headless and exits when done; with `loop: true` it waits `delay` minutes between cycles and shuts down cleanly on `SIGINT`/`SIGTERM`.

Exit codes: `0` success, `1` error or claim failure, `2` auth expired (re-login required).

## Configuration
`data/config.json` is created with default settings when missing; `data/config.example.json` shows the same defaults:

```json
{
  "country": "US",
  "locale": "en-US",
  "loop": false,
  "delay": 1440,
  "checkForUpdates": true,
  "webhookUrl": null,
  "webhookFormat": "json",
  "notifyIfNoUnclaimedFreebies": false
}
```

- `country` / `locale`: fallback store settings; account profile values win. `loop` / `delay`: repeat cycles, minutes between (default `false` / 1440).
- `checkForUpdates`: notification-only GitHub Releases check; disable with `EFC_DISABLE_UPDATE_CHECK=1` (skipped in Actions).
- `webhookUrl` / `webhookFormat` / `notifyIfNoUnclaimedFreebies`: optional webhook settings (`json` or `text`).
- `EFC_DATA_DIR`: data directory override (config, accounts, logs, update cache); `EFC_GITHUB_TOKEN`: optional GitHub token.

## Notifications
Optional HTTP webhook: `json` POSTs `{"text": "Title\nBody"}`; `text` POSTs the body with a `Title` header. Works with Slack, Discord, ntfy, generic receivers, or a self-hosted Apprise API endpoint. Best-effort, no retries, URL never logged; no Apprise CLI or Python needed.

## Update check
Checks GitHub Releases on startup and only logs a notice; no git pull, auto-install, or restart. Cached in `data/update-check.json` for 24 hours. Disable with `"checkForUpdates": false` or `EFC_DISABLE_UPDATE_CHECK=1`; skipped in GitHub Actions.

## Logging
Console output plus daily files in `data/logs/` (`YYYYMMDD.log`, gitignored), formatted `YYYY-MM-DD HH:mm:ss | LEVEL | message`.

## Docker
See [docs/docker.md](docs/docker.md) for the persisted container setup. The image uses `node:26-alpine`, runs non-root, and includes no Python, Apprise, or git.

## GitHub Actions
See [docs/github-actions.md](docs/github-actions.md) for the reusable workflow in [.github/workflows/claim.yml](.github/workflows/claim.yml), secrets, and token rotation details.

## Development
```bash
npm install       # dev tooling only
npm run check     # typecheck + lint + tests
npm run build     # emits dist/
npm start -- --help
```

## FAQ
### Why should I use this?
This is for the truly lazy, you know who you are. ;) It is also a good alternative if you don't like using Epic's client or website.

### Why should I bother claiming these free games?
Why not? Most are outstanding games, and Epic funds the free copies: ["But we actually found it was more economical to pay developers [a lump sum] to distribute their game free for two weeks..."](https://arstechnica.com/gaming/2019/03/epic-ceo-youre-going-to-see-lower-prices-on-epic-games-store/)

### Do I need DeviceAuthGenerator or Apprise?
No. Login is built in (use `--alt-login` on headless hosts) and notifications are optional webhooks.

## Acknowledgements
Thanks to the following projects for their research into Epic's APIs and endpoints:
 * [Zyhloh/Unofficial-EGL-Documentation](https://github.com/Zyhloh/Unofficial-EGL-Documentation)
 * [LeleDerGrasshalmi/FortniteEndpointsDocumentation](https://github.com/LeleDerGrasshalmi/FortniteEndpointsDocumentation)

## Changelog
[GitHub Releases](https://github.com/Revadike/epicgames-freebies-claimer/releases)

## Happy Freebie Claiming!
![image](https://user-images.githubusercontent.com/4411977/122922274-bb263b00-d363-11eb-8b82-8a3ed6e7e29d.png)
