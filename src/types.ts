import type { IncomingHttpHeaders } from 'node:http';

// User configuration loaded from `data/config.json`.
export interface Config {
  country: string;
  locale: string;
  loop: boolean;
  delay: number;
  checkForUpdates: boolean;
  webhookUrl: string | null;
  webhookFormat: 'json' | 'text';
  notifyIfNoUnclaimedFreebies: boolean;
}

// Stored Epic account session with OAuth tokens and the DPoP private key.
export interface AccountSession {
  email: string;
  displayName: string;
  country: string;
  locale: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  refreshExpiresAt: string;
  dpopPrivateKey: string;
}

// Stored account sessions keyed by Epic account id.
export type Accounts = Record<string, AccountSession>;

export interface AccountResult {
  accountId: string;
  label: string;
  claimed: string[];
  alreadyOwned: string[];
  failed: string[];
  skipped: string[];
  notifications: string[];
  authExpired: boolean;
  error?: string;
}

export interface InspectResult {
  authExpired: boolean;
  failed: boolean;
}

// Raw HTTP response returned by request.
export interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

// Options accepted by request and requestJson.
export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retryDelays?: number[];
  signal?: AbortSignal | undefined;
}

export interface AccountProfile {
  id: string;
  displayName: string;
  email: string;
  country: string;
  preferredLanguage: string;
}

// OAuth token response; error fields are present on failed grants.
export interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  account_id?: string;
  displayName?: string;
  display_name?: string;
  expires_at?: string;
  expires_in?: number | string;
  refresh_expires_at?: string;
  refresh_expires_in?: number | string;
  refresh_expires?: number | string;
  token_type?: string;
  error?: string;
  errorCode?: string;
  errorMessage?: string;
  error_description?: string;
}

export interface ExchangeResponse {
  code?: string;
  consumingClientId?: string;
}

export interface LoginOptions {
  altLogin?: boolean | undefined;
  locale?: string | undefined;
  print?: ((message: string) => void) | undefined;
  stdin?: NodeJS.ReadableStream | undefined;
  timeoutMs?: number | undefined;
}

export interface LoginResult {
  accountId: string;
  session: AccountSession;
}

export interface CallbackParams {
  code: string;
  state: string;
  error: string;
}

// A free game promotion discovered from the feed or store sales query.
export interface FreeGame {
  title: string;
  namespace: string;
  offerId: string;
  slug: string;
  offerType: string;
  isCodeRedemptionOnly: boolean;
  originalPrice: number;
  discountPrice: number;
  currencyCode: string;
  start: string;
  end: string;
  source: 'feed' | 'sales';
  catalogItemIds: string[];
  unresolved?: boolean;
}

export interface Discovery {
  active: FreeGame[];
  upcoming: FreeGame[];
  errors: string[];
}

// Options for discoverFreeGames.
export interface DiscoverOptions {
  // Store country code.
  country: string;
  // Store locale.
  locale: string;
  // Current time override used for promotion windows.
  now?: Date;
  // Optional shutdown signal forwarded to HTTP requests.
  signal?: AbortSignal | undefined;
}

export interface Entitlement {
  id: string;
  namespace: string;
  catalogItemId: string;
  status: string;
  entitlementName: string;
}

export interface OfferPrice {
  id: string;
  title: string;
  offerType: string;
  isCodeRedemptionOnly: boolean;
  originalPrice: number;
  discountPrice: number;
  currencyCode: string;
}

export interface QuickPurchaseResult {
  quickPurchaseStatus: string;
  reasonCode: string;
  orderId: string;
}

// Epic HTTP actions shared by the claim and inspection flows.
export interface EpicClient {
  discoverFreeGames(options: DiscoverOptions): Promise<Discovery>;
  fetchCatalogItems(accessToken: string, namespace: string, offerId: string, country: string, locale: string, signal?: AbortSignal): Promise<string[]>;
  verifyOfferPrice(namespace: string, offerId: string, country: string, signal?: AbortSignal): Promise<OfferPrice>;
  fetchEntitlements(accessToken: string, accountId: string, signal?: AbortSignal): Promise<Entitlement[]>;
  quickPurchase(accessToken: string, accountId: string, game: FreeGame, signal?: AbortSignal): Promise<QuickPurchaseResult>;
}

export interface QuickPurchaseResponse {
  quickPurchaseStatus?: string;
  reasonCode?: string;
  message?: string;
  orderId?: string;
  status?: string;
  purchaseResponse?: {
    orderId?: string;
    status?: string;
  };
}

export interface Mapping {
  pageSlug?: string | null;
  pageType?: string | null;
}

interface DiscountSetting {
  discountType?: string;
  discountPercentage?: number;
}

export interface PriceRule {
  startDate?: string;
  endDate?: string;
  discountSetting?: DiscountSetting;
}

export interface PromoGroup {
  promotionalOffers?: PriceRule[];
}

interface Promotions {
  promotionalOffers?: PromoGroup[];
  upcomingPromotionalOffers?: PromoGroup[];
}

interface Seller {
  id?: string;
  name?: string;
}

interface Category {
  path?: string;
}

interface StoreItem {
  id?: string;
  namespace?: string;
}

interface TotalPrice {
  originalPrice?: number;
  discountPrice?: number;
  currencyCode?: string;
}

interface LineOffer {
  appliedRules?: PriceRule[];
}

interface StorePrice {
  totalPrice?: TotalPrice;
  lineOffers?: LineOffer[];
}

export interface StoreOffer {
  id: string;
  namespace: string;
  title: string;
  offerType?: string;
  isCodeRedemptionOnly?: boolean;
  productSlug?: string | string[] | null;
  urlSlug?: string | string[] | null;
  seller?: Seller | null;
  categories?: Category[];
  catalogNs?: { mappings?: Mapping[] } | null;
  offerMappings?: Mapping[] | null;
  items?: StoreItem[];
  price?: StorePrice | null;
  promotions?: Promotions | null;
  effectiveDate?: string;
}

interface Paging {
  count?: number;
  total?: number;
}

interface SearchStore {
  elements: StoreOffer[];
  paging?: Paging;
}

export interface SalesData {
  Catalog: {
    searchStore: SearchStore;
  };
}

interface GraphQlError {
  message?: string;
}

export interface GraphQlResponse<T> {
  data?: T;
  errors?: GraphQlError[];
}

export type StoreResponse = GraphQlResponse<SalesData>;

export interface OfferPriceData {
  Catalog: {
    catalogOffer: {
      id: string;
      title: string;
      offerType: string;
      isCodeRedemptionOnly: boolean;
      price?: { totalPrice?: TotalPrice } | null;
    } | null;
  };
}

export interface CatalogOffer {
  id?: string;
  items?: StoreItem[];
}

export type CatalogOffersResponse = Record<string, CatalogOffer>;