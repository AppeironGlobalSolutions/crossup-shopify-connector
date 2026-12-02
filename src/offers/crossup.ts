import type { CrossupConfig } from "../config";
import type { FetchLike } from "../shopify/token";
import type { OfferDiscount, OfferDiscountMode, OfferKind } from "./protocol";

/**
 * Las tres llamadas del conector a CrossUp para los descuentos, con el token
 * de tu conexión (`cct_…`): registrar a dónde avisarle, leer lo que la tienda
 * tiene que tener e informar lo que hizo la red de cada hora.
 */

export interface WantedDiscount {
  offer_kind: OfferKind;
  offer_id: string;
  title: string;
  discount: OfferDiscount;
  /** `synced`: tiene que estar. `removing`: tiene que salir. `failed`: no está ni tiene que estar. */
  state: "synced" | "failed" | "removing";
  /** Cómo lo aplica la tienda (ADR 0031). Sin él, `automatic`. */
  mode?: OfferDiscountMode;
  provider_refs: string[];
}

export interface ProviderRefsReport {
  state: "synced" | "removed" | "failed";
  /** En un `synced`: `code` va sin refs (la red pasó a código un automático de antes). */
  mode?: OfferDiscountMode;
  provider_refs: string[];
  error?: string;
}

async function call(
  config: CrossupConfig,
  method: string,
  path: string,
  body: unknown,
  fetchImpl: FetchLike,
): Promise<Response> {
  const response = await fetchImpl(
    `${config.baseUrl.replace(/\/+$/, "")}/internal/v1/connections/${config.connectionId}${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  if (!response.ok) {
    let code = "";
    try {
      code = ((await response.json()) as { code?: string }).code ?? "";
    } catch {
      // Sin cuerpo: alcanza con el status.
    }
    throw new Error(
      `CrossUp respondió ${response.status}${code ? ` (${code})` : ""} a ${method} …${path}`,
    );
  }
  return response;
}

/** Registra (o reemplaza) la URL y el secreto. El secreto no se imprime nunca. */
export async function registerOfferEndpoint(
  config: CrossupConfig,
  endpoint: { url: string; secret: string },
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  await call(config, "PUT", "/offer-endpoint", endpoint, fetchImpl);
}

export async function listWantedDiscounts(
  config: CrossupConfig,
  fetchImpl: FetchLike = fetch,
): Promise<WantedDiscount[]> {
  const response = await call(config, "GET", "/offer-discounts", undefined, fetchImpl);
  const body = (await response.json()) as { offer_discounts?: WantedDiscount[] };
  return body.offer_discounts ?? [];
}

export async function reportOfferDiscount(
  config: CrossupConfig,
  wanted: Pick<WantedDiscount, "offer_kind" | "offer_id">,
  report: ProviderRefsReport,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  await call(
    config,
    "PUT",
    `/offer-discounts/${wanted.offer_kind}/${encodeURIComponent(wanted.offer_id)}/provider-refs`,
    report,
    fetchImpl,
  );
}
