# EpicGames Freebies Claimer 2
![image](https://user-images.githubusercontent.com/4411977/74479432-6a6d1b00-4eaf-11ea-930f-1b89e7135887.png)

## Description
Claim [available free game promotions](https://www.epicgames.com/store/free-games) from the Epic Games Store.

## Requirements
 * [Node.js](https://nodejs.org/download/) 26 LTS or newer

## Quick start
1. (Optional) ☆ Star this project
2. Clone or download this repository
3. (Optional) Copy `data/config.example.json` to `data/config.json` and edit it (or let the first run create defaults)
4. Run `npm start` and login
5. Claim freebies and profit!

## Configuration
Settings live in `data/config.json`. The file is created with default values when absent. Missing keys use their defaults.

| Setting                       | Default   | Description                                                                           |
| ----------------------------- | --------- | ------------------------------------------------------------------------------------- |
| `loop`                        | `false`   | Whether to repeat cycles.                                                             |
| `delay`                       | `1440`    | Minutes between repeat cycles.                                                        |
| `checkForUpdates`             | `true`    | Notification-only GitHub Releases check. Disable with `--no-update-check` or `false`. |
| `webhookUrl`                  | `null`    | Optional webhook URL.                                                                 |
| `webhookFormat`               | `"json"`  | Webhook format: `json` or `text`.                                                     |
| `notifyIfNoUnclaimedFreebies` | `false`   | Whether to send a webhook notification when no unclaimed freebies are found.          |
| `acceptEulas`                 | `false`   | Opt in to accepting a pending store EULA (`egstore`) before claiming.                |

## CLI flags
Pass flags after `--`, e.g. `npm start -- --login`.

| Flag                         | Behavior                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| *(none)*                     | Claim on all accounts. Runs once, or loops every `delay` minutes with `loop: true` and shuts down cleanly on `SIGINT`/`SIGTERM` |
| `--login`                    | Force PKCE login to add or update an account                                                                                    |
| `--alt-login`                | Login without a listener, must paste the callback URL                                                                           |
| `--interactive`              | Interactive account manager                                                                                                     |
| `--list-accounts`            | List accounts with masked labels and ids                                                                                        |
| `--remove-account <account>` | Remove by accountId, email, or displayName                                                                                      |
| `--account <account>`        | Restrict claim or inspect to one account                                                                                        |
| `--data <dir>`               | Override the data directory (config, accounts, logs)                                                                            |
| `--no-update-check`          | Skip the GitHub Releases update check                                                                                           |
| `--inspect`                  | Read-only discovery, placeholder, ownership, and price check. It never purchases or notifies                                    |
| `--help`, `--version`        | Usage and version                                                                                                               |

Exit codes: `0` success, `1` error or claim failure, `2` auth expired (re-login required).

## Development
```bash
npm install       # dev tooling
npm run check     # typecheck + lint + tests
npm run build     # emits dist/
npm start -- --help
```

## FAQ
<details>
<summary>Why should I use this?</summary>

This is for the truly lazy, you know who you are. ;)
Also, this is a good alternative, in case you don't like using Epic's client or website (and I don't blame you).

</details>

<details>
<summary>Why should I even bother claiming these free games?</summary>

To which I will say, why not? Most of these games are actually outstanding games! Even if you don't like Epic and their shenanigans, you will be pleased to know that Epic actually funds all the free copies that are given away:  ["But we actually found it was more economical to pay developers [a lump sum] to distribute their game free for two weeks..."](https://arstechnica.com/gaming/2019/03/epic-ceo-youre-going-to-see-lower-prices-on-epic-games-store/)

</details>

<details>
<summary>How do I log in again?</summary>

Run it with `--login`. It runs the PKCE flow and prints an authorize URL. You can visit it in a browser and complete the login.

</details>

<details>
<summary>How do I log in on a VPS or via SSH?</summary>

Pass `--alt-login` to skip the listener and paste the full redirected callback URL (`http://127.0.0.1.../launcher/authorized?code=...&state=...`) instead.

</details>

<details>
<summary>Where are accounts stored?</summary>

In `data/accounts.json`, keyed by `accountId` with `email`, `displayName`, `country`, and `locale` metadata.

</details>

<details>
<summary>What about EULA agreements?</summary>

With `acceptEulas` enabled (disabled by default), each claim run checks for a pending Epic Games Store EULA (`egstore`) right before purchasing and accepts it only if pending. Leave it disabled to handle EULAs manually in the launcher or on the website.

</details>

<details>
<summary>How are tokens handled?</summary>

Refresh tokens rotate on every refresh and persist immediately. The DPoP key stays stable for the refresh token lifetime. Token requests retry transient network, 429, and 5xx failures. Stored tokens, keys, full ids, and emails are never logged or leave your machine.

</details>

<details>
<summary>How do I get notifications?</summary>

Configure a HTTP webhook:
- `json` POSTs `{"text": "Title\nBody"}`
- `text` POSTs the body with a `Title` header.

Works with Slack, Discord, ntfy, generic receivers, or a self-hosted Apprise API endpoint.

</details>

<details>
<summary>How does the update check work?</summary>

Checks GitHub Releases once on startup and only logs a notice. Disable with `"checkForUpdates": false` or `--no-update-check`.

</details>

<details>
<summary>Where are logs written?</summary>

Console output plus daily files in `data/logs/` (`YYYYMMDD.log`, gitignored), formatted `YYYY-MM-DD HH:mm:ss | LEVEL | message`.

</details>

<details>
<summary>How do I run it with Docker?</summary>

See [docs/docker.md](docs/docker.md) for the persisted container setup. The [Docker](https://docs.docker.com/get-docker/) image uses `node:26-alpine`.

</details>

<details>
<summary>Can I run it with GitHub Actions?</summary>

See [docs/github-actions.md](docs/github-actions.md) for the reusable workflow in [.github/workflows/claim.yml](.github/workflows/claim.yml), secrets, and token rotation details.

</details>

## Acknowledgements
Thanks to the following projects for their research into Epic's APIs and endpoints:
 * [Zyhloh/Unofficial-EGL-Documentation](https://github.com/Zyhloh/Unofficial-EGL-Documentation)
 * [LeleDerGrasshalmi/FortniteEndpointsDocumentation](https://github.com/LeleDerGrasshalmi/FortniteEndpointsDocumentation)
 * [WiLuX-Source/epic-freebie-claimers.md](https://gist.github.com/WiLuX-Source/f6e354251b675c52c1589c5e04b6db92)

## Changelog
[GitHub Releases](https://github.com/Revadike/epicgames-freebies-claimer/releases)

## Happy Freebie Claiming!
![image](https://user-images.githubusercontent.com/4411977/122922274-bb263b00-d363-11eb-8b82-8a3ed6e7e29d.png)
