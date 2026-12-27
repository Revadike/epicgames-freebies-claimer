// GraphQL documents live in this module; the GraphQL editor extension highlights the /* GraphQL */ template literals.

/**
 * Store GraphQL query for one page of 100%-off offers.
 */
export const SEARCH_STORE_QUERY = /* GraphQL */ `
  query searchStoreQuery($start: Int!, $country: String!, $locale: String!, $allowCountries: String!) {
    Catalog {
      searchStore(onSale: true, priceRange: "[0, 0]", sortBy: "currentPrice", sortDir: "ASC", count: 40, start: $start, country: $country, locale: $locale, allowCountries: $allowCountries) {
        elements {
          id
          namespace
          title
          offerType
          isCodeRedemptionOnly
          seller { id name }
          categories { path }
          catalogNs { mappings { pageSlug pageType } }
          offerMappings { pageSlug pageType }
          price(country: $country) {
            totalPrice { originalPrice discountPrice discount voucherDiscount currencyCode }
            lineOffers { appliedRules { startDate endDate discountSetting { discountType discountPercentage } } }
          }
        }
        paging { count total }
      }
    }
  }
`;

/**
 * Store GraphQL query for the current price and redemption flags of a catalog offer.
 */
export const CATALOG_OFFER_QUERY = /* GraphQL */ `
  query catalogOfferQuery($namespace: String!, $id: String!, $country: String!) {
    Catalog {
      catalogOffer(namespace: $namespace, id: $id) {
        id
        title
        offerType
        isCodeRedemptionOnly
        price(country: $country) {
          totalPrice { originalPrice discountPrice currencyCode }
        }
      }
    }
  }
`;
