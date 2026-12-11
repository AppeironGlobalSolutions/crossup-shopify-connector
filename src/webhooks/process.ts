import type { ObservationEntity, ObservationInput, ObserveResult } from "@crossup/connector";
import { type CatalogContext, toAvailability, toTaxonomyNode } from "../mapping/catalog";
import { numericId } from "../mapping/ids";
import { toOrder } from "../mapping/orders";
import { isOfferProductSku, tagUnsplitOrder } from "../offers/products";
import type { ShopifyAdmin } from "../shopify/admin";
import {
  COLLECTION_BY_ID,
  ORDER_BY_ID,
  PRODUCT_BY_ID,
  VARIANT_BY_INVENTORY_ITEM,
} from "../shopify/queries";
import type { CollectionNode, OrderNode, ProductNode, VariantWithProduct } from "../shopify/types";
import {
  completeOrderLines,
  deletion,
  isOfferProductNode,
  mapCatalog,
  toObservation,
} from "../sync";

/**
 * Lo que hace el conector con cada aviso: relee el recurso por GraphQL y lo
 * manda por `observe`, en una sola llamada por aviso.
 *
 * - Producto creado o cambiado: el ítem, sus variantes y su stock, en ese
 *   orden y en el mismo lote. SalesPilot los aplica en orden dentro de una
 *   transacción y arma una sola observación para Brain.
 * - Producto que ya no está en Shopify, o borrado: la baja del ítem, que
 *   arrastra variantes y stock.
 * - Stock: sólo la disponibilidad de esa variante. El `products/update` que
 *   Shopify manda después trae el resto, y lo que no cambió vuelve como
 *   `unchanged`.
 * - Colección: la categoría, o su baja.
 * - Orden: la orden entera, sin datos del comprador (la consulta no los pide).
 *
 * Lo repetido no genera trabajo: sin revisión del proveedor, SalesPilot compara
 * el contenido y lo igual vuelve como `unchanged`.
 */

export interface WebhookDeps {
  admin: Pick<ShopifyAdmin, "query">;
  ctx: CatalogContext;
  observe: (observations: ObservationInput[]) => Promise<ObserveResult>;
}

export interface WebhookOutcome {
  topic: string;
  /** El id numérico del recurso que cambió (producto, ítem de inventario, colección u orden). */
  resource: string;
  action: "upsert" | "delete" | "ignored";
  sent: number;
  result?: { accepted: number; unchanged: number; stale: number; quarantined: number };
  /** Motivos de cuarentena: nombran campos, nunca valores. */
  reasons?: string[];
  note?: string;
}

const gid = (type: string, id: string) => `gid://shopify/${type}/${id}`;

/** El id del cuerpo del aviso, sólo si es un número entero positivo. */
function payloadId(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown> | null)?.[field];
  const id = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  return /^[1-9]\d{0,19}$/.test(id) ? id : "";
}

export async function processWebhook(
  topic: string,
  payload: unknown,
  deps: WebhookDeps,
): Promise<WebhookOutcome> {
  switch (topic) {
    case "products/create":
    case "products/update":
      return product(topic, payloadId(payload, "id"), deps);
    case "products/delete":
      return remove(topic, "item", payloadId(payload, "id"), deps);
    case "inventory_levels/update":
      return inventory(topic, payloadId(payload, "inventory_item_id"), deps);
    case "collections/create":
    case "collections/update":
      return collection(topic, payloadId(payload, "id"), deps);
    case "collections/delete":
      return remove(topic, "taxonomy_node", payloadId(payload, "id"), deps);
    case "orders/create":
    case "orders/updated":
      return order(topic, payloadId(payload, "id"), deps);
    default:
      return { topic, resource: "", action: "ignored", sent: 0, note: "topic sin manejo" };
  }
}

function ignored(topic: string, resource: string, note: string): WebhookOutcome {
  return { topic, resource, action: "ignored", sent: 0, note };
}

async function send(
  topic: string,
  resource: string,
  action: "upsert" | "delete",
  observations: ObservationInput[],
  deps: WebhookDeps,
  note?: string,
): Promise<WebhookOutcome> {
  const result = await deps.observe(observations);
  const reasons = [...new Set(result.quarantined.map((outcome) => outcome.reason ?? "sin motivo"))];
  return {
    topic,
    resource,
    action,
    sent: observations.length,
    result: {
      accepted: result.accepted,
      unchanged: result.unchanged,
      stale: result.stale,
      quarantined: result.quarantined.length,
    },
    ...(reasons.length > 0 ? { reasons } : {}),
    ...(note ? { note } : {}),
  };
}

async function product(topic: string, id: string, deps: WebhookDeps): Promise<WebhookOutcome> {
  if (!id) return ignored(topic, "", "el aviso no trae un id de producto");
  const data = await deps.admin.query<{ product: ProductNode | null }>(PRODUCT_BY_ID, {
    id: gid("Product", id),
  });
  if (!data.product) {
    return send(topic, id, "delete", [deletion("item", id)], deps, "ya no está en Shopify");
  }
  // El producto de un combo de CrossUp (ADR 0035 de SalesPilot) no es catálogo.
  if (isOfferProductNode(data.product))
    return ignored(topic, id, "es el producto de un combo de CrossUp");
  const mapping = mapCatalog({ products: [data.product], collections: [] }, deps.ctx);
  const [item] = mapping.items;
  if (!item) return ignored(topic, id, "el producto no tiene un id numérico");
  const observations = [
    toObservation("item", item),
    ...mapping.variants.map((variant) => toObservation("variant", variant)),
    ...mapping.availability.map((availability) => toObservation("availability", availability)),
  ];
  const note =
    mapping.truncatedVariants.length > 0
      ? "más de 30 variantes: van las primeras 30, el resto en el snapshot"
      : undefined;
  return send(topic, id, "upsert", observations, deps, note);
}

async function inventory(
  topic: string,
  itemId: string,
  deps: WebhookDeps,
): Promise<WebhookOutcome> {
  if (!itemId) return ignored(topic, "", "el aviso no trae inventory_item_id");
  const data = await deps.admin.query<{
    inventoryItem: { variant: VariantWithProduct | null } | null;
  }>(VARIANT_BY_INVENTORY_ITEM, { id: gid("InventoryItem", itemId) });
  const variant = data.inventoryItem?.variant;
  if (!variant) return ignored(topic, itemId, "el ítem de inventario no tiene variante");
  const variantId = numericId(variant.id, "ProductVariant");
  if (!variantId) return ignored(topic, itemId, "la variante no tiene un id numérico");
  if (isOfferProductSku(variant.sku)) {
    return ignored(topic, itemId, "es el producto de un combo de CrossUp");
  }
  return send(
    topic,
    itemId,
    "upsert",
    [toObservation("availability", toAvailability(variant, variantId))],
    deps,
  );
}

async function collection(topic: string, id: string, deps: WebhookDeps): Promise<WebhookOutcome> {
  if (!id) return ignored(topic, "", "el aviso no trae un id de colección");
  const data = await deps.admin.query<{ collection: CollectionNode | null }>(COLLECTION_BY_ID, {
    id: gid("Collection", id),
  });
  if (!data.collection) {
    return send(
      topic,
      id,
      "delete",
      [deletion("taxonomy_node", id)],
      deps,
      "ya no está en Shopify",
    );
  }
  const node = toTaxonomyNode(data.collection, deps.ctx);
  if (!node) return ignored(topic, id, "la colección no tiene un id numérico");
  return send(topic, id, "upsert", [toObservation("taxonomy_node", node)], deps);
}

async function order(topic: string, id: string, deps: WebhookDeps): Promise<WebhookOutcome> {
  if (!id) return ignored(topic, "", "el aviso no trae un id de orden");
  const data = await deps.admin.query<{ order: OrderNode | null }>(ORDER_BY_ID, {
    id: gid("Order", id),
  });
  if (!data.order) return ignored(topic, id, "la orden no está en Shopify");
  if (data.order.lineItems.pageInfo.hasNextPage) await completeOrderLines(deps.admin, data.order);
  // Una orden que se pagó con el SKU de un combo sin desarmar (ADR 0035 §9 B de
  // SalesPilot): se marca para que la tienda despache los productos a mano.
  let note: string | undefined;
  if (
    topic === "orders/create" &&
    data.order.lineItems.nodes.some((line) => isOfferProductSku(line.sku))
  ) {
    note = (await tagUnsplitOrder(deps.admin, data.order.id))
      ? "combo sin desarmar: orden marcada"
      : "combo sin desarmar: no se pudo marcar la orden";
  }
  const mapped = toOrder(data.order, { currency: deps.ctx.currency });
  if (!mapped) return ignored(topic, id, "la orden no tiene un id numérico");
  return send(topic, id, "upsert", [toObservation("order", mapped)], deps, note);
}

async function remove(
  topic: string,
  entity: ObservationEntity,
  id: string,
  deps: WebhookDeps,
): Promise<WebhookOutcome> {
  if (!id) return ignored(topic, "", "el aviso no trae un id");
  return send(topic, id, "delete", [deletion(entity, id)], deps);
}

/** Una línea para el log: conteos e ids de recursos, nunca un cuerpo. */
export function describeOutcome(outcome: WebhookOutcome, ms: number, deferred: boolean): string {
  const head = `webhook ${outcome.topic}${outcome.resource ? ` ${outcome.resource}` : ""}`;
  const tail = `${ms} ms${deferred ? " · en segundo plano" : ""}`;
  if (!outcome.result) return `${head}: ignorado (${outcome.note ?? "sin motivo"}) · ${tail}`;
  const { accepted, unchanged, stale, quarantined } = outcome.result;
  const parts = [
    outcome.action === "delete"
      ? "baja"
      : `${outcome.sent} ${outcome.sent === 1 ? "observación" : "observaciones"}`,
    `aceptadas ${accepted}, sin cambios ${unchanged}, viejas ${stale}, cuarentena ${quarantined}`,
  ];
  if (outcome.reasons) parts.push(`motivos: ${outcome.reasons.join("; ")}`);
  if (outcome.note) parts.push(outcome.note);
  return `${head}: ${parts.join(" · ")} · ${tail}`;
}
