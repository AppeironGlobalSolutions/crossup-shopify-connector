/** Lo que el conector necesita saber de la tienda. Nada de esto es secreto. */
export interface ShopifyConfig {
  /** El handle de `<handle>.myshopify.com`. */
  shop: string;
  apiVersion: string;
  /** Dominio público de la tienda. Si falta, sale de Shopify (`primaryDomain`). */
  storefrontDomain?: string;
  /** Idioma de los textos: Shopify manda uno solo por respuesta. */
  language: string;
  /** Moneda de la tienda. Si falta, sale de Shopify (`currencyCode`). */
  currency?: string;
}

type Env = Record<string, string | undefined>;

export function shopifyConfig(env: Env = process.env): ShopifyConfig {
  const shop = (env.SHOPIFY_SHOP ?? "").trim().replace(/\.myshopify\.com$/, "");
  if (!shop) {
    throw new Error("Falta SHOPIFY_SHOP: el handle de tu-tienda.myshopify.com.");
  }
  return {
    shop,
    apiVersion: env.SHOPIFY_API_VERSION?.trim() || "2026-10",
    storefrontDomain: env.SHOPIFY_STOREFRONT_DOMAIN?.trim() || undefined,
    language: env.SHOPIFY_LANGUAGE?.trim() || "es",
    currency: env.SHOPIFY_CURRENCY?.trim().toUpperCase() || undefined,
  };
}

export interface Credentials {
  clientId: string;
  clientSecret: string;
}

/**
 * Las credenciales de tu app de Shopify (la del Dev Dashboard de tu
 * organización). Salen de las variables y nunca se imprimen.
 */
export function readCredentials(env: Env = process.env): Credentials {
  const clientId = env.SHOPIFY_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.SHOPIFY_CLIENT_SECRET?.trim() ?? "";
  if (!clientId || !clientSecret) {
    throw new Error(
      "Faltan SHOPIFY_CLIENT_ID y SHOPIFY_CLIENT_SECRET: el client ID y la clave secreta de tu app.",
    );
  }
  return { clientId, clientSecret };
}

/** La ruta del receptor de webhooks en el deploy de Vercel. */
export const WEBHOOK_PATH = "/api/webhooks/shopify";

export interface WebhookConfig {
  /** `SHOPIFY_WEBHOOKS=on`: la corrida de cada hora mantiene las suscripciones. */
  enabled: boolean;
  /** La URL a la que Shopify manda los avisos. */
  url?: string;
}

const ON = new Set(["1", "true", "on", "yes", "si", "sí"]);

/**
 * Los webhooks son opcionales. La URL sale de `SHOPIFY_WEBHOOK_URL` o, en
 * Vercel, del dominio de producción del proyecto
 * (`VERCEL_PROJECT_PRODUCTION_URL`, que Vercel expone solo). Tiene que ser
 * HTTPS: Shopify no manda a otra cosa.
 */
export function webhookConfig(env: Env = process.env): WebhookConfig {
  const enabled = ON.has((env.SHOPIFY_WEBHOOKS ?? "").trim().toLowerCase());
  const explicit = env.SHOPIFY_WEBHOOK_URL?.trim();
  const host = env.VERCEL_PROJECT_PRODUCTION_URL?.trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const url = explicit || (host ? `https://${host}${WEBHOOK_PATH}` : undefined);
  if (url && !/^https:\/\/[^\s/]+\/\S*$/.test(url)) {
    throw new Error("SHOPIFY_WEBHOOK_URL tiene que ser una URL https://… completa.");
  }
  return url ? { enabled, url } : { enabled };
}

/** La conexión custom en CrossUp. Sólo hace falta para mandar (`--send`). */
export interface CrossupConfig {
  baseUrl: string;
  connectionId: string;
  token: string;
}

/** La URL pública del conector custom de CrossUp. */
export const DEFAULT_CROSSUP_BASE_URL = "https://salespilot.crossup.ai";

/**
 * La conexión custom: el `cn_…` y el `cct_…` que emitiste en el admin de
 * CrossUp. El token nunca se imprime.
 */
export function crossupConfig(env: Env = process.env): CrossupConfig {
  const baseUrl = env.CROSSUP_BASE_URL?.trim() || DEFAULT_CROSSUP_BASE_URL;
  const connectionId = env.CROSSUP_CONNECTION_ID?.trim() ?? "";
  const token = env.CROSSUP_CONNECTOR_TOKEN?.trim() ?? "";
  const missing = [
    ["CROSSUP_CONNECTION_ID", connectionId],
    ["CROSSUP_CONNECTOR_TOKEN", token],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(`Para mandar a CrossUp faltan: ${missing.join(", ")}.`);
  }
  return { baseUrl, connectionId, token };
}

/** La ruta del receptor de los avisos de descuento en el deploy de Vercel. */
export const OFFERS_PATH = "/api/crossup/offers";

export type OffersMode = "code" | "automatic";

export interface OffersConfig {
  /** Con `CROSSUP_OFFERS_SECRET` cargado: el conector aplica los descuentos de CrossUp. */
  enabled: boolean;
  /**
   * `CROSSUP_OFFERS_MODE` (ADR 0031 de SalesPilot). `code`, por defecto: un
   * código de un solo uso para el carrito de quien toma la oferta.
   * `automatic`: un descuento automático que recibe cualquiera que lleve esos
   * productos.
   */
  mode: OffersMode;
  /** Con qué te firma CrossUp cada aviso. Secreto: nunca se imprime. */
  secret?: string;
  /** A dónde te avisa CrossUp. */
  url?: string;
  /**
   * `SHOPIFY_ONLINE_STORE_PUBLICATION_ID` (ADR 0035 de SalesPilot): la
   * publicación de la tienda online donde se publica el producto de un combo.
   * Sin ella se busca por nombre («Online Store», «Tienda online»).
   */
  publicationId?: string;
}

/**
 * Los descuentos de las ofertas son opcionales (ADRs 0030 y 0031 de
 * SalesPilot). Se prenden con `CROSSUP_OFFERS_SECRET`: entre 32 y 256
 * caracteres que elegís vos (`openssl rand -hex 32`). La URL sale de
 * `CROSSUP_OFFERS_URL` o, en Vercel, del dominio de producción del proyecto.
 * Tiene que ser https. El modo sale de `CROSSUP_OFFERS_MODE` (`code` si falta).
 */
export function offersConfig(env: Env = process.env): OffersConfig {
  const secret = env.CROSSUP_OFFERS_SECRET?.trim() ?? "";
  if (!secret) return { enabled: false, mode: "code" };
  if (secret.length < 32 || secret.length > 256) {
    throw new Error("CROSSUP_OFFERS_SECRET tiene que tener entre 32 y 256 caracteres.");
  }
  const mode = (env.CROSSUP_OFFERS_MODE?.trim().toLowerCase() || "code") as OffersMode;
  if (mode !== "code" && mode !== "automatic") {
    throw new Error("CROSSUP_OFFERS_MODE tiene que ser code o automatic.");
  }
  const explicit = env.CROSSUP_OFFERS_URL?.trim();
  const host = env.VERCEL_PROJECT_PRODUCTION_URL?.trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const url = explicit || (host ? `https://${host}${OFFERS_PATH}` : undefined);
  if (
    url &&
    !/^https:\/\/[^\s/]+\/\S*$/.test(url) &&
    !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/\S*$/.test(url)
  ) {
    throw new Error("CROSSUP_OFFERS_URL tiene que ser una URL https://… completa.");
  }
  const publicationId = env.SHOPIFY_ONLINE_STORE_PUBLICATION_ID?.trim() || undefined;
  return {
    enabled: true,
    mode,
    secret,
    ...(url ? { url } : {}),
    ...(publicationId ? { publicationId } : {}),
  };
}
