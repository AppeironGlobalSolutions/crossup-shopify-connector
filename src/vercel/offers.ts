import type { IncomingMessage, ServerResponse } from "node:http";
import { crossupConfig, type OffersMode, offersConfig } from "../config";
import { buildDeps } from "../deps-factory";
import { MAX_OFFER_BODY_BYTES } from "../offers/protocol";
import { handleOfferRequest } from "../offers/receive";
import type { ShopifyAdmin } from "../shopify/admin";

/**
 * El receptor de los avisos de descuento de CrossUp: `POST /api/crossup/offers`.
 *
 * CrossUp espera la respuesta (hasta 8 segundos) para decirle al panel si el
 * descuento quedó aplicado, o para darle el código al comprador que tomó la
 * oferta, así que acá se trabaja y después se contesta, al revés que con los
 * webhooks de Shopify.
 */

let cachedAdmin: Promise<ShopifyAdmin> | undefined;

/** El cliente de Shopify se arma una vez por instancia: el token dura 24 h. */
function admin(): Promise<ShopifyAdmin> {
  cachedAdmin ??= buildDeps({ log: (line) => console.log(line), progress: () => undefined }).then(
    (deps) => deps.admin,
  );
  cachedAdmin.catch(() => {
    cachedAdmin = undefined;
  });
  return cachedAdmin;
}

function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on("end", () => resolve(size > limit ? undefined : new Uint8Array(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}

function headersOf(req: IncomingMessage): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

function respond(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const started = Date.now();
  let secret: string;
  let connectionId: string;
  let mode: OffersMode;
  let publicationId: string | undefined;
  try {
    const offers = offersConfig();
    if (!offers.enabled || !offers.secret) {
      respond(res, 404, { code: "offers_disabled" });
      return;
    }
    secret = offers.secret;
    mode = offers.mode;
    publicationId = offers.publicationId;
    connectionId = crossupConfig().connectionId;
  } catch (error) {
    console.error(`descuentos: configuración incompleta: ${(error as Error).message}`);
    respond(res, 500, { code: "connector_misconfigured" });
    return;
  }
  const rawBody = await readBody(req, MAX_OFFER_BODY_BYTES);
  if (!rawBody) {
    respond(res, 413, { code: "body_too_large" });
    return;
  }
  const delivery = headersOf(req)["x-crossup-delivery"] ?? "sin id";
  try {
    const result = await handleOfferRequest(
      { method: req.method ?? "GET", headers: headersOf(req), rawBody },
      { admin: await admin(), secret, connectionId, mode, publicationId },
    );
    // En el 200 de un `offer_discount.code`, `code` es el código de descuento
    // del comprador: no va al log. Sólo se loguea el código de un error.
    const outcome = result.status >= 400 ? String(result.body.code ?? "error") : "ok";
    console.log(
      `descuentos ${delivery}: ${result.status} ${outcome} en ${Date.now() - started} ms`,
    );
    respond(res, result.status, result.body);
  } catch (error) {
    console.error(`descuentos ${delivery}: ${(error as Error).message}`);
    respond(res, 502, { code: "provider_error", detail: "No se pudo hablar con Shopify." });
  }
}
