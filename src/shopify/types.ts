/**
 * La forma de lo que piden las consultas de `queries.ts`. Sólo los campos que
 * se piden: si un campo no está acá, no se consulta.
 */

export interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

export interface Connection<T> {
  nodes: T[];
}

export interface PagedConnection<T> extends Connection<T> {
  pageInfo: PageInfo;
}

export interface MoneyV2 {
  amount: string;
  currencyCode: string;
}

export interface MoneyBag {
  shopMoney: MoneyV2 | null;
}

export interface ImageNode {
  image?: { url: string; altText: string | null } | null;
}

export interface VariantNode {
  id: string;
  title: string | null;
  sku: string | null;
  price: string | null;
  compareAtPrice: string | null;
  availableForSale: boolean | null;
  inventoryPolicy: string | null;
  inventoryQuantity: number | null;
  selectedOptions: { name: string; value: string }[];
  inventoryItem: {
    tracked: boolean | null;
    unitCost: MoneyV2 | null;
    measurement: { weight: { value: number | string; unit: string } | null } | null;
  } | null;
  media: Connection<ImageNode>;
}

export interface ProductNode {
  id: string;
  title: string | null;
  description: string | null;
  handle: string | null;
  onlineStoreUrl: string | null;
  status: string | null;
  vendor: string | null;
  tags: string[];
  updatedAt: string | null;
  collections: Connection<{ id: string }>;
  media: Connection<ImageNode>;
  variants: Connection<VariantNode> & { pageInfo: { hasNextPage: boolean } };
}

export interface CollectionNode {
  id: string;
  title: string | null;
  handle: string | null;
  description: string | null;
  updatedAt: string | null;
}

export interface AttributeNode {
  key: string;
  value: string | null;
}

export interface LineItemNode {
  id: string;
  name: string | null;
  quantity: number | null;
  sku: string | null;
  product: { id: string } | null;
  variant: { id: string } | null;
  originalUnitPriceSet: MoneyBag | null;
  originalTotalSet: MoneyBag | null;
  customAttributes: AttributeNode[];
}

/** La variante que relee un aviso de stock, con el id de su producto. */
export interface VariantWithProduct extends VariantNode {
  product: { id: string } | null;
}

/** Una suscripción de webhook de tu app. `topic` es el valor del enum (`PRODUCTS_UPDATE`). */
export interface WebhookSubscriptionNode {
  id: string;
  topic: string;
  uri: string | null;
  includeFields: string[] | null;
}

export interface UserError {
  field: string[] | null;
  message: string;
}

/** Una orden SIN datos del comprador: la consulta no los pide. */
export interface OrderNode {
  id: string;
  name: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  cancelledAt: string | null;
  closedAt: string | null;
  currencyCode: string | null;
  sourceName: string | null;
  cartToken: string | null;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
  discountCodes: string[];
  customAttributes: AttributeNode[];
  subtotalPriceSet: MoneyBag | null;
  totalPriceSet: MoneyBag | null;
  totalDiscountsSet: MoneyBag | null;
  lineItems: Connection<LineItemNode> & {
    pageInfo: { hasNextPage: boolean; endCursor?: string | null };
    /** Páginas de líneas que se pidieron aparte (lo agrega el lector, no Shopify). */
    extraPages?: number;
  };
}
