# Docker

The repository includes a multi-stage `Dockerfile` based on `node:26-alpine`. The build stage installs dev tooling and compiles TypeScript; the runtime image contains only Node.js, `package.json`, the compiled `dist/`, the `queries/` GraphQL assets, and `data/config.example.json`, and runs as the non-root `node` user. No Python, Apprise, or git is installed.

## Build the image

```bash
docker build -t epicgames-freebies-claimer .
```

## First-time login

`config.json` and `accounts.json` live in `/app/data` (`EFC_DATA_DIR`). Mount a named volume there so they persist across containers. Log in once using `--alt-login`, which does not bind a listener inside the container:

```bash
docker run --rm -it \
  -v epic-freebies-data:/app/data \
  epicgames-freebies-claimer --login --alt-login
```

Open the printed URL in your browser, approve the login, then paste the full redirected callback URL (`http://127.0.0.1.../launcher/authorized?code=...&state=...`) back into the terminal. The account is saved to `accounts.json` in the volume.

## Run the container

```bash
docker run -d --name epic-freebies \
  -v epic-freebies-data:/app/data \
  -e EFC_DISABLE_UPDATE_CHECK=1 \
  epicgames-freebies-claimer
```

Follow output with `docker logs -f epic-freebies`. Daily log files are written under `/app/data/logs/`, so they persist in the mounted volume.

## Config and accounts persistence

- `/app/data` holds `config.json`, `accounts.json`, `update-check.json`, and daily logs under `logs/`. Mount it as a volume or bind mount to keep data across container recreation.
- Edit `config.json` in the volume to change settings such as `country`, `locale`, `loop`, `delay`, or notifications.
- Refresh tokens rotate on every run and are written back to `accounts.json` immediately; keep the volume mounted so the rotated tokens persist.

## Notifications

Webhook notifications are sent directly over HTTP from the container, so `webhookUrl` and `webhookFormat` work the same as outside Docker. No Python or Apprise CLI is needed. The container needs outbound HTTPS access to Epic and to your webhook endpoint.

## Update check and upgrades

The image has no git checkout and never modifies itself. The GitHub Releases update check is notification-only; set `"checkForUpdates": false` or pass `EFC_DISABLE_UPDATE_CHECK=1` (as in the run example) to skip it.

To upgrade, rebuild the image and recreate the container with the same data volume:

```bash
docker build --pull -t epicgames-freebies-claimer .
docker rm -f epic-freebies
docker run -d --name epic-freebies \
  -v epic-freebies-data:/app/data \
  -e EFC_DISABLE_UPDATE_CHECK=1 \
  epicgames-freebies-claimer
```
