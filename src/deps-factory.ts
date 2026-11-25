import type { Deps } from "./commands/deps";
import { readCredentials, shopifyConfig } from "./config";
import { ShopifyAdmin } from "./shopify/admin";
import { SHOP_CONTEXT } from "./shopify/queries";
import { TokenProvider } from "./shopify/token";

interface ShopContext {
  shop: { currencyCode: string; primaryDomain: { host: string } | null };
}

/**
 * Arma las dependencias de los comandos. La usan la CLI y las funciones de
 * Vercel: la diferencia entre las dos es sólo a dónde va lo que se imprime.
 *
 * La moneda y el dominio público salen de Shopify si no vienen en las
 * variables: así la plantilla anda en cualquier tienda sin configurarlos.
 */
export async function buildDeps(output: Pick<Deps, "log" | "progress">): Promise<Deps> {
  const config = shopifyConfig();
  const tokens = new TokenProvider(config.shop, readCredentials());
  const admin = new ShopifyAdmin({ shop: config.shop, apiVersion: config.apiVersion, tokens });
  let currency = config.currency;
  let storefrontDomain = config.storefrontDomain;
  if (!currency || !storefrontDomain) {
    const { shop } = await admin.query<ShopContext>(SHOP_CONTEXT);
    currency ??= shop.currencyCode;
    storefrontDomain ??= shop.primaryDomain?.host || `${config.shop}.myshopify.com`;
  }
  if (!currency) {
    throw new Error("No se pudo saber la moneda de la tienda: definí SHOPIFY_CURRENCY.");
  }
  return {
    tokens,
    admin,
    ctx: { language: config.language, currency, storefrontDomain },
    log: output.log,
    progress: output.progress,
  };
}
