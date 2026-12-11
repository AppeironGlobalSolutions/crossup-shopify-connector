import { crossupConfig, offersConfig } from "../config";
import { listWantedDiscounts, listWantedProducts, registerOfferEndpoint } from "../offers/crossup";
import { taggedOfferProducts } from "../offers/products";
import { describeSummary, reconcileOfferDiscounts } from "../offers/reconcile";
import { describeProductSummary, reconcileOfferProducts } from "../offers/reconcile-products";
import { taggedCodes, taggedDiscounts } from "../offers/shopify";
import type { Deps } from "./deps";

export interface OffersFlags {
  /** Registra la URL en CrossUp y corre la red. Sin esto, sólo muestra el estado. */
  apply: boolean;
}

/**
 * Los descuentos de las ofertas (ADRs 0030 y 0031 de SalesPilot). En seco muestra qué
 * pide CrossUp y qué descuentos de CrossUp hay en Shopify; con `--apply`
 * registra a dónde te avisa CrossUp y deja Shopify como tiene que estar, igual
 * que la corrida de cada hora.
 */
export async function offers(deps: Deps, flags: OffersFlags): Promise<void> {
  const config = offersConfig();
  if (!config.enabled || !config.secret) {
    throw new Error(
      "Los descuentos están apagados: definí CROSSUP_OFFERS_SECRET (openssl rand -hex 32).",
    );
  }
  const crossup = crossupConfig();
  if (!flags.apply) {
    const wanted = await listWantedDiscounts(crossup);
    const tagged = await taggedDiscounts(deps.admin);
    const codes = await taggedCodes(deps.admin);
    const byState = wanted.reduce<Record<string, number>>((counts, item) => {
      counts[item.state] = (counts[item.state] ?? 0) + 1;
      return counts;
    }, {});
    deps.log(`URL de los avisos: ${config.url ?? "(falta CROSSUP_OFFERS_URL)"}`);
    deps.log(
      `Modo: ${config.mode}${config.mode === "code" ? " (un código por carrito, para quien toma la oferta)" : " (automático: lo recibe cualquiera)"}`,
    );
    deps.log(
      `CrossUp pide: ${wanted.length} (${
        Object.entries(byState)
          .map(([state, n]) => `${state} ${n}`)
          .join(" · ") || "ninguno"
      })`,
    );
    deps.log(`En Shopify, automáticos con la etiqueta crossup: ${tagged.length}`);
    deps.log(`En Shopify, códigos de un solo uso (crossup-code): ${codes.length}`);
    // El combo como producto de la tienda (ADR 0035 de SalesPilot).
    const products = await listWantedProducts(crossup).catch(() => []);
    const productsInStore = await taggedOfferProducts(deps.admin).catch(() => []);
    deps.log(
      `Combos como producto: CrossUp pide ${products.length}, en Shopify hay ${productsInStore.length} sin archivar`,
    );
    deps.log("Con --apply se registra la URL y se corre la red.");
    return;
  }
  if (!config.url) {
    throw new Error(
      "Falta la URL de los avisos: CROSSUP_OFFERS_URL=https://<tu-proyecto>.vercel.app/api/crossup/offers",
    );
  }
  await registerOfferEndpoint(crossup, { url: config.url, secret: config.secret });
  deps.log(`Registrado: CrossUp avisa a ${config.url}`);
  deps.log(
    describeSummary(
      await reconcileOfferDiscounts({ admin: deps.admin, crossup, mode: config.mode }),
    ),
  );
  deps.log(
    describeProductSummary(
      await reconcileOfferProducts({
        admin: deps.admin,
        crossup,
        publicationId: config.publicationId,
      }),
    ),
  );
}
