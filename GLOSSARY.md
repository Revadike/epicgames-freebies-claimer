# Glossary

- **Account**: An Epic Games account stored locally with its login session and regional preferences.
- **Account Session**: The stored login state for an account, including access and refresh tokens, expiry times, profile details, and the DPoP key.
- **Data Directory**: The folder holding configuration, stored accounts, update cache, and daily logs.
- **Free Game**: An Epic Games Store promotion currently offered at no cost during its active window.
- **Discovery**: The process of finding active and upcoming free games from Epic's store sources.
- **Game Evaluation**: The per-game check of catalog details, ownership, code-only status, and zero-price eligibility before a claim.
- **Session Handle**: The per-account runtime view that provides the masked label, effective region, and authenticated actions with automatic refresh and retry.
- **Purchase Outcome**: The result of attempting to claim a game, ranging from confirmed ownership to rejection, error, or unconfirmed status.
- **Epic Client**: The gateway used by claim and inspection flows to reach Epic's store and account services for discovery, checks, and purchases.
- **Claim Run**: A single pass over one or more accounts that discovers free games, evaluates them, purchases eligible ones, and confirms ownership.
- **Update Check**: A notification-only comparison of the running version against the latest GitHub release.
- **Webhook Notification**: A best-effort HTTP POST summarizing claim results to a configured endpoint.
