import type {
  AvailabilityDocument,
  ItemDocument,
  ObservationEntity,
  ObservationInput,
  TaxonomyNodeDocument,
  VariantDocument,
} from "@crossup/connector";
import { validate } from "@crossup/connector";
import type { CatalogContext, Mapped } from "./mapping/catalog";
import { toAvailability, toItem, toTaxonomyNode, toVariant } from "./mapping/catalog";
import { BUNDLE_PRODUCT_TAG_PREFIX, isOfferProductSku } from "./offers/products";
import type { ShopifyAdmin } from "./shopify/admin";
import {
  COLLECTIONS_PAGE,
  COLLECTIONS_PAGE_SIZE,
  ORDER_LINES_PAGE,
  ORDERS_PAGE,
  ORDERS_PAGE_SIZE,
  PRODUCTS_PAGE,
  PRODUCTS_PAGE_SIZE,
} from "./shopify/queries";
import type {
  CollectionNode,
  LineItemNode,
  OrderNode,
  PagedConnection,
  ProductNode,
} from "./shopify/types";

export type Progress = (message: string) => void;

async function paginate<T>(
  fetchPage: (after: string | null) => Promise<PagedConnection<T>>,
  onPage?: (count: number) => void,
): Promise<T[]> {
  const all: T[] = [];
  let after: string | null = null;
  do {
    const page: PagedConnection<T> = await fetchPage(after);
    all.push(...page.nodes);
    onPage?.(all.length);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return all;
}

export interface Catalog {
  products: ProductNode[];
  collections: CollectionNode[];
}

export async function readCatalog(admin: ShopifyAdmin, progress?: Progress): Promise<Catalog> {
  const collections = await paginate((after) =>
    admin
      .query<{ collections: PagedConnection<CollectionNode> }>(COLLECTIONS_PAGE, {
        first: COLLECTIONS_PAGE_SIZE,
        after,
      })
      .then((data) => data.collections),
  );
  progress?.(`colecciones leídas: ${collections.length}`);
  const products = await paginate(
    (after) =>
      admin
        .query<{ products: PagedConnection<ProductNode> }>(PRODUCTS_PAGE, {
          first: PRODUCTS_PAGE_SIZE,
          after,
        })
        .then((data) => data.products),
    (count) => progress?.(`productos leídos: ${count}`),
  );
  return { products, collections };
}

/** El filtro de Shopify para lo que cambió desde `since` (ISO 8601 en UTC). */
export function updatedSinceQuery(since: string): string {
  return `updated_at:>='${since}'`;
}

/**
 * Los productos que cambiaron desde `since`, con sus variantes y su stock: el
 * camino incremental del catálogo. Las colecciones no: van en el snapshot.
 */
export async function readProductsUpdatedSince(
  admin: ShopifyAdmin,
  since: string,
  progress?: Progress,
): Promise<ProductNode[]> {
  return paginate(
    (after) =>
      admin
        .query<{ products: PagedConnection<ProductNode> }>(PRODUCTS_PAGE, {
          first: PRODUCTS_PAGE_SIZE,
          after,
          query: updatedSinceQuery(since),
        })
        .then((data) => data.products),
    (count) => progress?.(`productos actualizados leídos: ${count}`),
  );
}

export interface CatalogMapping {
  taxonomy: Mapped<TaxonomyNodeDocument>[];
  items: Mapped<ItemDocument>[];
  variants: Mapped<VariantDocument>[];
  availability: Mapped<AvailabilityDocument>[];
  skipped: { collections: number; products: number; variants: number };
  /** Ítems con más variantes de las que trae una página (30): quedarían incompletos. */
  truncatedVariants: string[];
}

export function mapCatalog(catalog: Catalog, ctx: CatalogContext): CatalogMapping {
  const mapping: CatalogMapping = {
    taxonomy: [],
    items: [],
    variants: [],
    availability: [],
    skipped: { collections: 0, products: 0, variants: 0 },
    truncatedVariants: [],
  };
  for (const collection of catalog.collections) {
    const node = toTaxonomyNode(collection, ctx);
    if (node) mapping.taxonomy.push(node);
    else mapping.skipped.collections++;
  }
  for (const product of catalog.products) {
    // El producto de un combo de CrossUp (ADR 0035 de SalesPilot) no es catálogo:
    // si entrara, CrossUp lo recomendaría como un producto más.
    if (isOfferProductNode(product)) {
      mapping.skipped.products++;
      continue;
    }
    const item = toItem(product, ctx);
    if (!item) {
      mapping.skipped.products++;
      continue;
    }
    mapping.items.push(item);
    if (product.variants.pageInfo.hasNextPage) mapping.truncatedVariants.push(item.external_id);
    for (const variant of product.variants.nodes) {
      const mapped = toVariant(variant, item.external_id, ctx);
      if (!mapped) {
        mapping.skipped.variants++;
        continue;
      }
      mapping.variants.push(mapped);
      mapping.availability.push(toAvailability(variant, mapped.external_id));
    }
  }
  return mapping;
}

export interface EntityReport {
  total: number;
  valid: number;
  invalid: number;
  /** Motivo → cantidad. Los motivos nombran campos, nunca valores. */
  reasons: Record<string, number>;
}

/** La misma validación que corre el SDK antes de mandar (schema + reglas). */
export function validateAll(
  entity: ObservationEntity,
  observations: Mapped<unknown>[],
): EntityReport {
  const reasons: Record<string, number> = {};
  let valid = 0;
  for (const observation of observations) {
    const result = validate(entity, observation.document, observation.external_id);
    if (result.ok) {
      valid++;
    } else {
      reasons[result.reason] = (reasons[result.reason] ?? 0) + 1;
    }
  }
  return { total: observations.length, valid, invalid: observations.length - valid, reasons };
}

/**
 * Órdenes creadas desde `since` (AAAA-MM-DD), sin datos del comprador. Las que
 * tienen más líneas de las que entran en una página se completan aparte.
 */
export async function readOrders(
  admin: ShopifyAdmin,
  since: string,
  progress?: Progress,
  /** `created_at` trae las nuevas; `updated_at`, también las que cambiaron de estado. */
  field: "created_at" | "updated_at" = "created_at",
): Promise<OrderNode[]> {
  const orders = await paginate(
    (after) =>
      admin
        .query<{ orders: PagedConnection<OrderNode> }>(ORDERS_PAGE, {
          first: ORDERS_PAGE_SIZE,
          after,
          query: `${field}:>=${since}`,
        })
        .then((data) => data.orders),
    (count) => progress?.(`órdenes leídas: ${count}`),
  );
  for (const order of orders) {
    if (order.lineItems.pageInfo.hasNextPage) await completeOrderLines(admin, order);
  }
  return orders;
}

/** Cuántas órdenes necesitaron más de una página de líneas (para el resumen). */
export function ordersWithExtraLinePages(orders: OrderNode[]): number {
  return orders.filter((order) => (order.lineItems.extraPages ?? 0) > 0).length;
}

/** Pide las líneas de una orden que no entraron en la primera página (más de 20). */
export async function completeOrderLines(
  admin: Pick<ShopifyAdmin, "query">,
  order: OrderNode,
): Promise<void> {
  let after = order.lineItems.pageInfo.endCursor ?? null;
  let extraPages = 0;
  while (after) {
    const data = await admin.query<{ order: { lineItems: PagedConnection<LineItemNode> } | null }>(
      ORDER_LINES_PAGE,
      { id: order.id, after },
    );
    const page = data.order?.lineItems;
    if (!page) break;
    order.lineItems.nodes.push(...page.nodes);
    extraPages++;
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  }
  order.lineItems.pageInfo = { hasNextPage: false, endCursor: null };
  order.lineItems.extraPages = extraPages;
}

/** Una observación de `observe` a partir de un documento mapeado. */
export function toObservation(
  entity: ObservationEntity,
  mapped: Mapped<unknown>,
): ObservationInput {
  return {
    entity,
    external_id: mapped.external_id,
    document: mapped.document,
    ...(mapped.source_updated_at ? { source_updated_at: mapped.source_updated_at } : {}),
  } as ObservationInput;
}

/** La baja de una entidad: sin documento. SalesPilot arrastra variantes y stock de un ítem. */
export function deletion(entity: ObservationEntity, externalId: string): ObservationInput {
  return { entity, external_id: externalId, operation: "delete" } as ObservationInput;
}

/**
 * Si el producto es el de un combo de CrossUp (ADR 0035 de SalesPilot): lo
 * creó el conector, con la etiqueta `crossup-bundle-<id>` y el SKU
 * `CROSSUP-<id>`.
 */
export function isOfferProductNode(product: ProductNode): boolean {
  if ((product.tags ?? []).some((tag) => tag.startsWith(BUNDLE_PRODUCT_TAG_PREFIX))) return true;
  return (product.variants?.nodes ?? []).some((variant) => isOfferProductSku(variant.sku));
}
