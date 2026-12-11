/**
 * Lo que el conector le contesta a CrossUp cuando no puede: un status y un
 * código que CrossUp le muestra al merchant (`connector_rejected: <código>`).
 */
export type OfferErrorCode =
  | "invalid_signature"
  | "invalid_event"
  | "unsupported_discount"
  | "product_not_found"
  | "provider_scope_missing"
  | "provider_limit"
  | "provider_error"
  | "collection_not_found"
  | "collection_not_manual"
  | "online_store_not_found";

const STATUS: Record<OfferErrorCode, number> = {
  invalid_signature: 401,
  invalid_event: 400,
  unsupported_discount: 422,
  product_not_found: 422,
  provider_scope_missing: 403,
  provider_limit: 409,
  provider_error: 502,
  collection_not_found: 422,
  collection_not_manual: 422,
  online_store_not_found: 422,
};

export class OfferError extends Error {
  readonly code: OfferErrorCode;
  readonly status: number;

  constructor(code: OfferErrorCode, message: string) {
    super(message);
    this.name = "OfferError";
    this.code = code;
    this.status = STATUS[code];
  }
}

/** Un error cualquiera de Shopify, traducido. Nunca lleva el token. */
export function asOfferError(error: unknown): OfferError {
  if (error instanceof OfferError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/write_publications|read_publications/i.test(message)) {
    return new OfferError(
      "provider_scope_missing",
      "La app de Shopify no tiene el permiso write_publications.",
    );
  }
  if (/write_products/i.test(message)) {
    return new OfferError(
      "provider_scope_missing",
      "La app de Shopify no tiene el permiso write_products.",
    );
  }
  if (/access denied|write_discounts|ACCESS_DENIED/i.test(message)) {
    return new OfferError(
      "provider_scope_missing",
      "La app de Shopify no tiene el permiso write_discounts.",
    );
  }
  return new OfferError("provider_error", message.slice(0, 240));
}
