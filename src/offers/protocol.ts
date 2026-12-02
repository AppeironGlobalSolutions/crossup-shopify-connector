import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * El aviso de descuentos de CrossUp (ADR 0030 de SalesPilot).
 *
 * Cuando el merchant guarda en el panel una oferta con descuento, CrossUp le
 * manda al conector un `POST` firmado con lo que hay que aplicar. El conector
 * lo crea en la tienda y contesta con los ids; si no puede, contesta el motivo
 * y CrossUp apaga el descuento en el panel.
 */

export type OfferKind = "suggestion" | "bundle";

export interface OfferDiscountTier {
  min_quantity: number;
  percentage: number;
}

/**
 * El descuento en términos de CrossUp, con los ids de producto de tu tienda
 * (los numéricos de Shopify, los mismos que manda el conector).
 *
 * - `buy_x_get_y`: `percentage` sobre `get_product_ids` al llevar alguno de
 *   `buy_product_ids` (una sugerencia manual).
 * - `bundle`: el mejor tramo que alcance el carrito sobre `product_ids` (un
 *   combo).
 */
export interface OfferDiscount {
  type: "buy_x_get_y" | "bundle";
  percentage?: number;
  buy_product_ids?: string[];
  get_product_ids?: string[];
  product_ids?: string[];
  tiers?: OfferDiscountTier[];
  starts_at?: string;
  ends_at?: string;
}

export interface OfferDiscountEvent {
  event: "offer_discount.upsert" | "offer_discount.remove";
  delivery_id: string;
  connection_id: string;
  offer: { kind: OfferKind; id: string; title?: string };
  discount?: OfferDiscount;
  /** Los ids que CrossUp sabe vivos en la tienda. */
  provider_refs: string[];
  sent_at: string;
}

export const SIGNATURE_HEADER = "x-crossup-signature";
/** Una firma más vieja que esto se rechaza. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;
/** Tope del cuerpo de un aviso. */
export const MAX_OFFER_BODY_BYTES = 64 * 1024;

/** `t=<unix>,v1=<hex>`: HMAC-SHA256 del secreto sobre `<t>.<cuerpo crudo>`. */
export function sign(secret: string, timestamp: number, rawBody: Uint8Array): string {
  return `t=${timestamp},v1=${digest(secret, timestamp, rawBody)}`;
}

function digest(secret: string, timestamp: number, rawBody: Uint8Array): string {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
}

/**
 * Verifica la firma sobre los bytes que llegaron, con una tolerancia de reloj.
 * Compara en tiempo constante. Cualquier cosa rara es `false`.
 */
export function verifySignature(
  header: string | undefined,
  rawBody: Uint8Array,
  secret: string,
  nowSeconds: number,
  toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS,
): boolean {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(
    header.split(",").map((part) => {
      const index = part.indexOf("=");
      return index < 0
        ? [part.trim(), ""]
        : [part.slice(0, index).trim(), part.slice(index + 1).trim()];
    }),
  );
  const timestamp = Number(parts.t);
  const received = parts.v1 ?? "";
  if (!Number.isInteger(timestamp) || !/^[0-9a-f]{64}$/.test(received)) return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(digest(secret, timestamp, rawBody), "hex");
  const actual = Buffer.from(received, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const KINDS = new Set(["suggestion", "bundle"]);
const OFFER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Lee el aviso, o dice qué tiene mal. No valida el descuento a fondo: eso ya lo hizo CrossUp. */
export function parseEvent(raw: unknown): OfferDiscountEvent | string {
  if (!raw || typeof raw !== "object") return "el cuerpo no es un objeto";
  const event = raw as Partial<OfferDiscountEvent>;
  if (event.event !== "offer_discount.upsert" && event.event !== "offer_discount.remove") {
    return "event desconocido";
  }
  if (!event.offer || !KINDS.has(event.offer.kind) || !OFFER_ID.test(event.offer.id ?? "")) {
    return "offer mal formada";
  }
  if (typeof event.connection_id !== "string" || !event.connection_id) return "falta connection_id";
  if (
    !Array.isArray(event.provider_refs) ||
    event.provider_refs.some((ref) => typeof ref !== "string")
  ) {
    return "provider_refs mal formado";
  }
  if (event.event === "offer_discount.upsert") {
    const discount = event.discount;
    if (!discount || (discount.type !== "buy_x_get_y" && discount.type !== "bundle")) {
      return "un upsert necesita su discount";
    }
  }
  return event as OfferDiscountEvent;
}
