import type { ShopifyAdmin } from "../shopify/admin";
import { asOfferError, OfferError } from "./errors";
import {
  MAX_OFFER_BODY_BYTES,
  type OfferDiscountEvent,
  type OfferDiscountMode,
  parseEvent,
  SIGNATURE_HEADER,
  verifySignature,
} from "./protocol";
import {
  issueOfferCode,
  prepareCodeMode,
  removeOfferCodes,
  removeOfferDiscount,
  upsertOfferDiscount,
} from "./shopify";

/**
 * El receptor del aviso de descuentos, sin red ni Vercel, para poder testearlo:
 * sólo POST, la firma con tu secreto (401 si no cierra, y no se lee nada más),
 * el aviso, y recién ahí Shopify. Contesta lo que CrossUp espera: `200
 * {provider_refs, mode}` (con `code` en un `offer_discount.code`) o un error
 * `{code, detail}`.
 */

export interface OfferRequest {
  method: string;
  /** Con los nombres en minúscula. */
  headers: Record<string, string | undefined>;
  rawBody: Uint8Array;
}

export interface OfferResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface OfferDeps {
  admin: Pick<ShopifyAdmin, "query">;
  /** `CROSSUP_OFFERS_SECRET`: el mismo que registraste en CrossUp. */
  secret: string;
  /** `CROSSUP_CONNECTION_ID`: un aviso de otra conexión no se aplica. */
  connectionId: string;
  /** `CROSSUP_OFFERS_MODE`: `code` (por defecto) o `automatic`. */
  mode?: OfferDiscountMode;
  now?: () => Date;
}

function failure(error: OfferError): OfferResponse {
  return { status: error.status, body: { code: error.code, detail: error.message } };
}

export async function handleOfferRequest(
  request: OfferRequest,
  deps: OfferDeps,
): Promise<OfferResponse> {
  if (request.method.toUpperCase() !== "POST") {
    return { status: 405, body: { code: "method_not_allowed" } };
  }
  if (request.rawBody.byteLength > MAX_OFFER_BODY_BYTES) {
    return { status: 413, body: { code: "body_too_large" } };
  }
  const now = deps.now?.() ?? new Date();
  if (
    !verifySignature(
      request.headers[SIGNATURE_HEADER],
      request.rawBody,
      deps.secret,
      Math.floor(now.getTime() / 1000),
    )
  ) {
    return failure(
      new OfferError("invalid_signature", "La firma no corresponde a tu secreto o venció."),
    );
  }
  let parsed: OfferDiscountEvent | string;
  try {
    parsed = parseEvent(JSON.parse(new TextDecoder().decode(request.rawBody)));
  } catch {
    parsed = "el cuerpo no es JSON";
  }
  if (typeof parsed === "string") return failure(new OfferError("invalid_event", parsed));
  if (parsed.connection_id !== deps.connectionId) {
    return failure(new OfferError("invalid_event", "El aviso es de otra conexión."));
  }
  // Un volumen va siempre con código (ADR 0032): uno automático lo recibiría
  // cualquier carrito con esas unidades.
  const mode = parsed.offer.kind === "volume" ? "code" : (deps.mode ?? "code");
  try {
    if (parsed.event === "offer_discount.remove") {
      // Lo automático por sus ids y los códigos que sigan vivos por la
      // etiqueta de la oferta, sea cual sea el modo de ahora: puede haber de
      // los dos si el modo cambió.
      await removeOfferDiscount(deps.admin, parsed.provider_refs);
      await removeOfferCodes(deps.admin, parsed.offer);
      return { status: 200, body: { provider_refs: [] } };
    }
    if (parsed.event === "offer_discount.code") {
      if (mode !== "code") {
        throw new OfferError(
          "unsupported_discount",
          "El conector aplica los descuentos en modo automatic: no emite códigos.",
        );
      }
      const issued = await issueOfferCode(deps.admin, parsed, now);
      return { status: 200, body: { provider_refs: [issued.ref], mode, code: issued.code } };
    }
    if (mode === "code") {
      await prepareCodeMode(deps.admin, parsed, now);
      return { status: 200, body: { provider_refs: [], mode } };
    }
    const refs = await upsertOfferDiscount(deps.admin, parsed, now);
    return { status: 200, body: { provider_refs: refs, mode } };
  } catch (error) {
    return failure(asOfferError(error));
  }
}
