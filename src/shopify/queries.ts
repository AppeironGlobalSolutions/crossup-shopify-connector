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

/** Los campos de una variante: los mismos en la página de productos y en un aviso de stock. */
const VARIANT_FIELDS = `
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
`;

/** Los campos de un producto: los mismos en la página y en la relectura de un webhook. */
const PRODUCT_FIELDS = `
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
    nodes { ${VARIANT_FIELDS} }
  }
`;

export const PRODUCTS_PAGE = /* GraphQL */ `
  query ProductsPage($first: Int!, $after: String, $query: String) {
    products(first: $first, after: $after, sortKey: ID, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes { ${PRODUCT_FIELDS} }
    }
  }
`;

export const COLLECTIONS_PAGE_SIZE = 100;

const COLLECTION_FIELDS = "id title handle description updatedAt";

export const COLLECTIONS_PAGE = /* GraphQL */ `
  query CollectionsPage($first: Int!, $after: String) {
    collections(first: $first, after: $after, sortKey: ID) {
      pageInfo { hasNextPage endCursor }
      nodes { ${COLLECTION_FIELDS} }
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
 * Los campos de una orden, sin datos del comprador. `customAttributes` llega
 * entero porque GraphQL no filtra por clave, pero el mapeo se queda sólo con
 * los de CrossUp (`__cu_`, `_cu_`) y descarta el resto antes de cualquier otra
 * cosa.
 */
const ORDER_FIELDS = `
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
`;

export const ORDERS_PAGE = /* GraphQL */ `
  query OrdersPage($first: Int!, $after: String, $query: String) {
    orders(first: $first, after: $after, sortKey: CREATED_AT, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ORDER_FIELDS} }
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

/*
 * Las relecturas de un webhook. El aviso trae sólo el id (`includeFields`) y el
 * conector vuelve a pedir el recurso con los mismos campos de siempre: así un
 * aviso no trae datos del comprador y el documento sale igual que en la
 * corrida de cada hora, con categorías incluidas (el cuerpo de
 * `products/update` no las trae).
 */

export const PRODUCT_BY_ID = /* GraphQL */ `
  query ProductById($id: ID!) {
    product(id: $id) { ${PRODUCT_FIELDS} }
  }
`;

/** La variante de un ítem de inventario: lo que relee un aviso de stock. */
export const VARIANT_BY_INVENTORY_ITEM = /* GraphQL */ `
  query VariantByInventoryItem($id: ID!) {
    inventoryItem(id: $id) {
      variant {
        ${VARIANT_FIELDS}
        product { id }
      }
    }
  }
`;

export const COLLECTION_BY_ID = /* GraphQL */ `
  query CollectionById($id: ID!) {
    collection(id: $id) { ${COLLECTION_FIELDS} }
  }
`;

export const ORDER_BY_ID = /* GraphQL */ `
  query OrderById($id: ID!) {
    order(id: $id) { ${ORDER_FIELDS} }
  }
`;

/*
 * Las suscripciones de webhook de tu app en tu tienda. Son las mismas
 * operaciones que usa la app de CrossUp para Shopify (SalesPilot, develop,
 * `apps/ingress-shopify`), validadas contra la Admin API 2026-10: `uri` y no
 * `callbackUrl`, que está deprecado. Una app sólo ve las suyas.
 */

export const WEBHOOK_SUBSCRIPTIONS_PAGE_SIZE = 50;

export const WEBHOOK_SUBSCRIPTIONS = /* GraphQL */ `
  query WebhookSubscriptions($first: Int!, $after: String) {
    webhookSubscriptions(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id topic uri includeFields }
    }
  }
`;

export const WEBHOOK_SUBSCRIPTION_CREATE = /* GraphQL */ `
  mutation WebhookSubscriptionCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
      webhookSubscription { id topic uri includeFields }
      userErrors { field message }
    }
  }
`;

export const WEBHOOK_SUBSCRIPTION_DELETE = /* GraphQL */ `
  mutation WebhookSubscriptionDelete($id: ID!) {
    webhookSubscriptionDelete(id: $id) {
      deletedWebhookSubscriptionId
      userErrors { field message }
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
