/**
 * Las consultas a la Admin GraphQL API de tu tienda.
 *
 * Regla de la casa: ninguna consulta pide datos de compradores.
 * Nada de `customer`, `email`, `phone`, direcciones, `note`, IPs ni
 * transacciones. `test/queries.test.ts` lo verifica.
 *
 * Los tamaños de página dejan el costo pedido debajo de 1000, el tope de una
 * consulta.
 */

export const INSPECT = /* GraphQL */ `
  query Inspect {
    shop { name currencyCode plan { displayName shopifyPlus } }
    productsCount { count precision }
    active: productsCount(query: "status:active") { count }
    collectionsCount { count precision }
    ordersCount { count precision }
    locations(first: 5) { nodes { name isActive fulfillsOnlineOrders } }
  }
`;

/** La moneda y el dominio público, para lo que no viene en las variables. */
export const SHOP_CONTEXT = /* GraphQL */ `
  query ShopContext {
    shop { currencyCode primaryDomain { host } }
  }
`;

export const PRODUCTS_PAGE_SIZE = 8;

export const PRODUCTS_PAGE = /* GraphQL */ `
  query ProductsPage($first: Int!, $after: String, $query: String) {
    products(first: $first, after: $after, sortKey: ID, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        title
        description
        handle
        onlineStoreUrl
        status
        vendor
        tags
        updatedAt
        collections(first: 20) { nodes { id } }
        media(first: 5) { nodes { ... on MediaImage { image { url altText } } } }
        variants(first: 30) {
          pageInfo { hasNextPage }
          nodes {
            id
            title
            sku
            price
            compareAtPrice
            availableForSale
            inventoryPolicy
            inventoryQuantity
            selectedOptions { name value }
            inventoryItem {
              tracked
              unitCost { amount currencyCode }
              measurement { weight { value unit } }
            }
            media(first: 1) { nodes { ... on MediaImage { image { url altText } } } }
          }
        }
      }
    }
  }
`;

export const COLLECTIONS_PAGE_SIZE = 100;

export const COLLECTIONS_PAGE = /* GraphQL */ `
  query CollectionsPage($first: Int!, $after: String) {
    collections(first: $first, after: $after, sortKey: ID) {
      pageInfo { hasNextPage endCursor }
      nodes { id title handle description updatedAt }
    }
  }
`;

export const ORDERS_PAGE_SIZE = 5;

/** Los campos de una línea de orden: los mismos en las dos consultas de órdenes. */
const LINE_ITEM_FIELDS = `
  id
  name
  quantity
  sku
  product { id }
  variant { id }
  originalUnitPriceSet { shopMoney { amount currencyCode } }
  originalTotalSet { shopMoney { amount currencyCode } }
  customAttributes { key value }
`;

/**
 * Sin datos del comprador. `customAttributes` llega entero porque GraphQL no
 * filtra por clave, pero el mapeo se queda sólo con los de CrossUp (`__cu_`,
 * `_cu_`) y descarta el resto antes de cualquier otra cosa.
 */
export const ORDERS_PAGE = /* GraphQL */ `
  query OrdersPage($first: Int!, $after: String, $query: String) {
    orders(first: $first, after: $after, sortKey: CREATED_AT, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        name
        createdAt
        updatedAt
        cancelledAt
        closedAt
        currencyCode
        sourceName
        cartToken
        displayFinancialStatus
        displayFulfillmentStatus
        discountCodes
        customAttributes { key value }
        subtotalPriceSet { shopMoney { amount currencyCode } }
        totalPriceSet { shopMoney { amount currencyCode } }
        totalDiscountsSet { shopMoney { amount currencyCode } }
        lineItems(first: 20) {
          pageInfo { hasNextPage endCursor }
          nodes { ${LINE_ITEM_FIELDS} }
        }
      }
    }
  }
`;

/** Completa las líneas de una orden que no entraron en la primera página. */
export const ORDER_LINES_PAGE = /* GraphQL */ `
  query OrderLines($id: ID!, $after: String) {
    order(id: $id) {
      lineItems(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { ${LINE_ITEM_FIELDS} }
      }
    }
  }
`;

/** Campos que ninguna consulta puede pedir. Los usa el test de PII. */
export const FORBIDDEN_FIELDS = [
  "customer",
  "email",
  "phone",
  "billingAddress",
  "shippingAddress",
  "displayAddress",
  "note",
  "clientIp",
  "browserIp",
  "transactions",
  "paymentDetails",
  "shippingLine",
] as const;
