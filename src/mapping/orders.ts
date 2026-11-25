import type { OrderDocument, OrderLine, OrderStatuses } from "@crossup/connector";
import type { AttributeNode, LineItemNode, MoneyBag, OrderNode } from "../shopify/types";
import type { Mapped } from "./catalog";
import { numericId } from "./ids";
import { money, text } from "./text";

/**
 * Shopify → orden del conector custom, SIN datos del comprador.
 *
 * Sigue a `normalize_order.go` de la app nativa (develop, SH-2-22):
 * - sólo pasan los atributos de CrossUp (`__cu_`, `_cu_`); el resto de los
 *   atributos del carrito y de las líneas los define el merchant y pueden
 *   traer datos personales (un DNI, un nombre para grabar), así que se
 *   descartan acá, antes de cualquier otra cosa;
 * - `cart_id` es el atributo `__cu_cart` que deja el storefront de CrossUp
 *   si la tienda lo usa y, si falta, el `cartToken` de Shopify, que es el
 *   mismo token que el snippet del tema manda como `cartId`;
 * - los tres estados normalizados van en minúsculas y los de Shopify en
 *   `source_*`.
 */

export const OWNED_ATTRIBUTE_PREFIXES = ["__cu_", "_cu_"] as const;
export const CART_ATTRIBUTE = "__cu_cart";
const MAX_CART_ID_LENGTH = 256;

export interface OrderContext {
  currency: string;
}

export interface MappedOrder extends Mapped<OrderDocument> {
  cartId: string;
  skippedLines: number;
}

export function toOrder(order: OrderNode, ctx: OrderContext): MappedOrder | undefined {
  const externalId = numericId(order.id, "Order");
  if (!externalId) return undefined;
  const currency = text(order.currencyCode).toUpperCase() || ctx.currency;
  const { lines, skipped } = orderLines(order.lineItems.nodes, currency);
  const cartId = cartIdOf(order);

  const document: OrderDocument = { currency, lines, statuses: orderStatuses(order) };
  const number = text(order.name).replace(/^#/, "");
  if (number) document.number = number;
  const origin = text(order.sourceName);
  if (origin) document.origin = origin;
  const subtotal = shopMoney(order.subtotalPriceSet, currency);
  if (subtotal) document.subtotal = subtotal;
  const total = shopMoney(order.totalPriceSet, currency);
  if (total) document.total = total;
  const discount = shopMoney(order.totalDiscountsSet, currency);
  if (discount && Number(discount.amount) > 0) {
    const code = order.discountCodes
      .map((value) => text(value))
      .filter(Boolean)
      .join(", ");
    document.discounts = [code ? { code, amount: discount } : { amount: discount }];
  }
  const attributes = ownedAttributes(order.customAttributes);
  if (attributes) document.custom_attributes = attributes;
  const createdAt = text(order.createdAt);
  if (createdAt) document.created_at = createdAt;
  const updatedAt = text(order.updatedAt);
  if (updatedAt) document.updated_at = updatedAt;

  const references: Record<string, string> = {};
  if (cartId) references.cart_id = cartId;
  const cartToken = text(order.cartToken);
  if (cartToken && cartToken.length <= MAX_CART_ID_LENGTH) references.cart_token = cartToken;
  if (Object.keys(references).length > 0) document.external_references = references;

  const mapped: MappedOrder = { external_id: externalId, document, cartId, skippedLines: skipped };
  return updatedAt ? { ...mapped, source_updated_at: updatedAt } : mapped;
}

/** Sólo los atributos de CrossUp. Cualquier otro se tira sin mirarlo. */
export function ownedAttributes(attributes: AttributeNode[]): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const attribute of attributes) {
    const key = text(attribute.key);
    if (!OWNED_ATTRIBUTE_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    const value = text(attribute.value);
    if (value && value.length <= MAX_CART_ID_LENGTH) result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function cartIdOf(order: Pick<OrderNode, "customAttributes" | "cartToken">): string {
  for (const attribute of order.customAttributes) {
    if (text(attribute.key) !== CART_ATTRIBUTE) continue;
    const value = text(attribute.value);
    if (value && value.length <= MAX_CART_ID_LENGTH) return value;
  }
  const token = text(order.cartToken);
  return token.length <= MAX_CART_ID_LENGTH ? token : "";
}

function orderLines(
  items: LineItemNode[],
  currency: string,
): { lines: OrderLine[]; skipped: number } {
  const lines: OrderLine[] = [];
  let skipped = 0;
  for (const item of items) {
    const lineId = numericId(item.id, "LineItem");
    const unitPrice = shopMoney(item.originalUnitPriceSet, currency);
    if (!lineId || !unitPrice) {
      skipped++;
      continue;
    }
    const quantity = typeof item.quantity === "number" ? Math.trunc(item.quantity) : 0;
    const subtotal =
      shopMoney(item.originalTotalSet, currency) ??
      money(String(Number(unitPrice.amount) * quantity), unitPrice.currency) ??
      unitPrice;
    const line: OrderLine = {
      line_id: lineId,
      name: text(item.name),
      quantity: String(quantity),
      unit_price: unitPrice,
      subtotal,
    };
    const itemId = numericId(item.product?.id, "Product");
    if (itemId) line.item_external_id = itemId;
    const variantId = numericId(item.variant?.id, "ProductVariant");
    if (variantId) line.variant_external_id = variantId;
    const attributes = ownedAttributes(item.customAttributes) ?? {};
    const sku = text(item.sku);
    if (sku) attributes.sku = sku;
    if (Object.keys(attributes).length > 0) line.custom_attributes = attributes;
    lines.push(line);
  }
  return { lines, skipped };
}

function shopMoney(bag: MoneyBag | null, currency: string) {
  const value = bag?.shopMoney;
  if (!value) return undefined;
  return money(value.amount, text(value.currencyCode) || currency);
}

/**
 * Shopify no tiene UN estado de orden: se deriva de `cancelledAt` y
 * `closedAt`. Lo que no viene se declara UNKNOWN porque el contrato pide los
 * seis campos.
 */
export function orderStatuses(
  order: Pick<
    OrderNode,
    "cancelledAt" | "closedAt" | "displayFinancialStatus" | "displayFulfillmentStatus"
  >,
): OrderStatuses {
  let state = "OPEN";
  if (text(order.cancelledAt)) state = "CANCELLED";
  else if (text(order.closedAt)) state = "CLOSED";
  const payment = text(order.displayFinancialStatus) || "UNKNOWN";
  const fulfillment = text(order.displayFulfillmentStatus) || "UNKNOWN";
  return {
    order: state.toLowerCase(),
    payment: payment.toLowerCase(),
    fulfillment: fulfillment.toLowerCase(),
    source_order: state,
    source_payment: payment,
    source_fulfillment: fulfillment,
  };
}
