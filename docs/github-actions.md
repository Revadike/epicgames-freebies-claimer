# GitHub Actions

`.github/workflows/claim.yml` is a reusable workflow that runs a headless claim on a schedule or on demand. Scheduled claiming is not enabled on this repository itself.

## Caller workflow

Add a workflow in the repository that should run the claims:

```yaml
name: Claim Epic freebies

on:
  schedule:
    - cron: '0 12 * * *'
  workflow_dispatch:

jobs:
  claim:
    uses: Revadike/epicgames-freebies-claimer/.github/workflows/claim.yml@master
    secrets:
      EPIC_ACCOUNTS_JSON: ${{ secrets.EPIC_ACCOUNTS_JSON }}
      EPIC_CONFIG_JSON: ${{ secrets.EPIC_CONFIG_JSON }}
      EPIC_SECRETS_TOKEN: ${{ secrets.EPIC_SECRETS_TOKEN }}
```

If you use a fork, replace `Revadike/epicgames-freebies-claimer` with your own `owner/repo` in the `uses:` line. The reusable workflow checks out `Revadike/epicgames-freebies-claimer` at `master` (hardcoded in `.github/workflows/claim.yml`), so a fork that wants to run its own code must also fork or edit that workflow and update the `actions/checkout` `repository` and `ref` values, then point the caller's `uses:` at the fork.

## Secrets

Create the secrets in the repository running the caller workflow (Settings → Secrets and variables → Actions). Base64-encode the data files locally, for example:

```bash
base64 -w0 data/accounts.json
base64 -w0 data/config.json
```

- `EPIC_ACCOUNTS_JSON` (required): base64-encoded contents of `data/accounts.json`.
- `EPIC_CONFIG_JSON` (optional): base64-encoded contents of `data/config.json`; if omitted, the workflow copies `data/config.example.json` to `data/config.json`.
- `EPIC_SECRETS_TOKEN` (optional): a token with permission to write repository secrets. When set, the workflow persists rotated refresh tokens by writing `data/accounts.json` back to `EPIC_ACCOUNTS_JSON` with `gh secret set` after the run, even if the claim fails.

The workflow decodes the secrets into `data/`, runs `node src/cli.ts --no-update-check`, and propagates the claim exit code, so no GitHub Releases check runs.

## Refresh-token caveat

Epic refresh tokens rotate on every refresh, and rotated tokens are written to `data/accounts.json` immediately. Without `EPIC_SECRETS_TOKEN` (or when the token cannot update secrets), the rotated tokens are lost when the job ends; the next run then fails with an expired login (exit code 2) and requires re-login. For reliable unattended claiming, prefer a persistent deployment such as Docker or a local cron job with a persistent data volume.
