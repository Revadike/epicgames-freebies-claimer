// Epic account public services base URL.
export const ACCOUNT_BASE = 'https://account-public-service-prod03.ol.epicgames.com';
// OAuth token endpoint.
export const TOKEN_URL = `${ACCOUNT_BASE}/account/api/oauth/token`;
// OAuth exchange endpoint that converts an EAS token into an EG1 exchange code.
export const EXCHANGE_URL = `${ACCOUNT_BASE}/account/api/oauth/exchange`;
// Static free games promotions feed.
export const FREE_GAMES_URL = 'https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions';
// Unauthenticated store GraphQL endpoint.
export const STORE_GRAPHQL_URL = 'https://store.epicgames.com/graphql';
// Catalog public service base URL.
export const CATALOG_BASE = 'https://catalog-public-service-prod06.ol.epicgames.com';
// Entitlement public service base URL.
export const ENTITLEMENT_BASE = 'https://entitlement-public-service-prod08.ol.epicgames.com';
// Launcher purchase service base URL.
export const PURCHASE_BASE = 'https://purchase-service-prod-public.cdce.live.use1a.on.epicgames.com/purchase';
// EULA tracking service; launcher installs/launches and engine/tool grants check pending agreements.
export const EULA_BASE = 'https://eulatracking-public-service-prod06.ol.epicgames.com';
// Alternative ownership source (needs `library` scope): https://distro-gateway-prod.ol.epicgames.com/library/api/public/v2/items

// Public SISU OAuth client embedded in EpicGamesLauncher 0.115.
export const CLIENT_ID = 'c85f4c6238b04d3399bc0080e83b83fc';
export const CLIENT_SECRET = '1371757d-23ee-4676-90cc-f6948e98b7ed';
// OAuth scopes requested during SISU PKCE login.
export const SCOPES = 'basic_profile friends_list country presence';

// Fallback store region when an account profile omits country or locale.
export const DEFAULT_COUNTRY = 'US';
export const DEFAULT_LOCALE = 'en-US';

const platform = process.platform === 'linux' ? 'linux' : process.platform === 'darwin' ? 'macos' : 'windows';

// Launcher API user agent; only the (windows) suffix is confirmed.
export const API_UA = `EpicGamesLauncherV2/0.137.0+gee72a20 (${platform})`;
// Storefront UA; browser UAs get a Cloudflare challenge.
export const STORE_UA = 'EpicGamesLauncher/2 (+https://store.epicgames.com)';

// Loopback callback path registered for the launcher client.
export const REDIRECT_PATH = '/launcher/authorized';
// Fixed loopback redirect URI used when the local listener is disabled.
export const ALT_REDIRECT_URI = `http://127.0.0.1:34112${REDIRECT_PATH}`;

// Timeout for OAuth token requests.
export const TOKEN_TIMEOUT_MS = 30_000;
// Timeout for quickPurchase requests.
export const PURCHASE_TIMEOUT_MS = 45_000;
// Maximum time to wait for the browser login callback.
export const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;

// Store searchStore page size for the GraphQL sales query.
export const SALES_PAGE_SIZE = 40;
// Maximum number of sales query pages to fetch.
export const MAX_SALES_PAGES = 5;
// Entitlements page size.
export const ENTITLEMENT_PAGE_SIZE = 1000;
// Attempts when polling an asynchronous launcher status.
export const POLL_ATTEMPTS = 8;
// Delay between launcher status poll attempts in milliseconds.
export const POLL_INTERVAL_MS = 2500;
// Store EULA key accepted per run; other flows use epicgames_tos/emporium/uefn.
export const STORE_EULA_KEY = 'egstore';
