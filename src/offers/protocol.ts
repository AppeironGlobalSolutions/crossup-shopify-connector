import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * El aviso de descuentos de CrossUp (ADRs 0030 y 0031 de SalesPilot).
 *
 * Cuando el merchant guarda en el panel una oferta con descuento, CrossUp le
 * manda al conector un `POST` firmado con lo que hay que aplicar. En modo
 * `code` el conector lo valida y contesta sin crear nada; cuando un comprador
 * toma la oferta, CrossUp vuelve a avisar (`offer_discount.code`) y el conector
 * crea un código de un solo uso para ese carrito. Si no puede, contesta el
 * motivo y CrossUp apaga el descuento en el panel.
 */

export type OfferKind = "suggestion" | "bundle" | "volume";

/**
 * Un tramo. En un combo, desde `min_quantity` unidades entre sus productos,
 * `percentage`. En un volumen (ADR 0032), un pack de `min_quantity` unidades de
 * un producto con `percentage` o pagando `pay_quantity` de ellas.
 */
export interface OfferDiscountTier {
  min_quantity: number;
  percentage?: number;
  pay_quantity?: number;
}

/**
 * El descuento en términos de CrossUp, con los ids de producto de tu tienda
 * (los numéricos de Shopify, los mismos que manda el conector).
 *
 * - `buy_x_get_y`: `percentage` sobre `get_product_ids` al llevar alguno de
 *   `buy_product_ids` (una sugerencia manual).
 * - `bundle`: el mejor tramo que alcance el carrito sobre `product_ids` (un
 *   combo).
 * - `volume`: packs de un producto (una campaña por volumen, ADR 0032). Sólo
 *   en modo `code`: el código es del producto del canje.
 */
export interface OfferDiscount {
  type: "buy_x_get_y" | "bundle" | "volume";
  percentage?: number;
  buy_product_ids?: string[];
  get_product_ids?: string[];
  product_ids?: string[];
  tiers?: OfferDiscountTier[];
  starts_at?: string;
  ends_at?: string;
}

/**
 * Cómo aplica la tienda el descuento (ADR 0031 de SalesPilot).
 *
 * - `code`: al guardar sólo se valida. Cuando un comprador toma la oferta,
 *   CrossUp pide un código de un solo uso para su carrito
 *   (`offer_discount.code`), y lo recibe sólo él.
 * - `automatic`: un descuento automático de Shopify, que recibe cualquiera que
 *   lleve esos productos (ADR 0030).
 */
export type OfferDiscountMode = "code" | "automatic";

export type OfferEventName =
  | "offer_discount.upsert"
  | "offer_discount.remove"
  | "offer_discount.code";

/** Lo que pide CrossUp en un `offer_discount.code`. */
export interface OfferCodeRequest {
  /** Cuántas unidades de la oferta sumó el comprador: elige el tramo de un combo o el pack de un volumen. */
  quantity?: number;
  /** Hasta cuándo vale el código (RFC 3339). */
  expires_at: string;
  /** Sólo en un volumen: el producto del pack. El código es de ese producto. */
  product_id?: string;
}

export interface OfferDiscountEvent {
  event: OfferEventName;
  delivery_id: string;
  connection_id: string;
  offer: { kind: OfferKind; id: string; title?: string };
  discount?: OfferDiscount;
  /** Los ids que CrossUp sabe vivos en la tienda. */
  provider_refs: string[];
  /** Sólo en `offer_discount.code`. */
  code_request?: OfferCodeRequest;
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

const KINDS = new Set(["suggestion", "bundle", "volume"]);
const DISCOUNT_TYPES = new Set(["buy_x_get_y", "bundle", "volume"]);
const EVENTS = new Set<string>([
  "offer_discount.upsert",
  "offer_discount.remove",
  "offer_discount.code",
]);
/** Lo más que puede pedir un canje: lo mismo que acepta SalesPilot. */
const MAX_CODE_QUANTITY = 1000;
const OFFER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Lee el aviso, o dice qué tiene mal. No valida el descuento a fondo: eso ya lo hizo CrossUp. */
export function parseEvent(raw: unknown): OfferDiscountEvent | string {
  if (!raw || typeof raw !== "object") return "el cuerpo no es un objeto";
  const event = raw as Partial<OfferDiscountEvent>;
  if (typeof event.event !== "string" || !EVENTS.has(event.event)) return "event desconocido";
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
  if (event.event === "offer_discount.upsert" || event.event === "offer_discount.code") {
    const discount = event.discount;
    if (!discount || !DISCOUNT_TYPES.has(discount.type)) {
      return event.event === "offer_discount.upsert"
        ? "un upsert necesita su discount"
        : "un code necesita su discount";
    }
  }
  if (event.event === "offer_discount.code") {
    const request = event.code_request;
    if (!request || typeof request !== "object") return "un code necesita su code_request";
    if (
      typeof request.expires_at !== "string" ||
      !Number.isFinite(Date.parse(request.expires_at))
    ) {
      return "code_request.expires_at mal formado";
    }
    if (
      request.quantity !== undefined &&
      (!Number.isInteger(request.quantity) ||
        request.quantity < 0 ||
        request.quantity > MAX_CODE_QUANTITY)
    ) {
      return "code_request.quantity mal formado";
    }
    if (
      event.offer.kind === "volume" &&
      (typeof request.product_id !== "string" || !/^\d{1,20}$/.test(request.product_id))
    ) {
      return "un code de volumen necesita code_request.product_id";
    }
  }
  return event as OfferDiscountEvent;
}
