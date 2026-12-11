import { changes } from "../commands/changes";
import { orders } from "../commands/orders";
import { ensureWebhooks } from "../commands/webhooks";
import { crossupConfig, offersConfig, webhookConfig } from "../config";
import { registerOfferEndpoint } from "../offers/crossup";
import { describeSummary, reconcileOfferDiscounts } from "../offers/reconcile";
import { describeProductSummary, reconcileOfferProducts } from "../offers/reconcile-products";
import { changesSince, ordersSince } from "./cron";
import { type CronRequest, type CronResponse, runCron } from "./run";

/**
 * La corrida de cada hora, el camino incremental de la documentación: los
 * productos que cambiaron en las últimas dos horas (con sus variantes y su
 * stock) y las órdenes actualizadas desde ayer, por `observe`. Las ventanas se
 * pisan a propósito: lo repetido vuelve como `unchanged` y no se reescribe.
 *
 * Con webhooks prendidos (`SHOPIFY_WEBHOOKS=on`) esta corrida es la red: lo que
 * un aviso no trajo entra acá, y al final revisa que las suscripciones sigan
 * en Shopify. Si esa revisión falla, la corrida no falla por eso.
 *
 * Con los descuentos prendidos (`CROSSUP_OFFERS_SECRET`) también es su red:
 * vuelve a registrar a dónde te avisa CrossUp, deja Shopify como tiene que
 * estar y borra los códigos vencidos. Tampoco falla la corrida por eso.
 */
export default function handler(req: CronRequest, res: CronResponse): Promise<void> {
  return runCron(req, res, async (deps, now) => {
    await changes(deps, { send: true, since: changesSince(now) });
    await orders(deps, { send: true, since: ordersSince(now), by: "updated" });
    if (webhookConfig().enabled) {
      await ensureWebhooks(deps).catch((error: unknown) =>
        deps.log(
          `Webhooks: no se pudieron revisar (${error instanceof Error ? error.message : error})`,
        ),
      );
    }
    const offers = offersConfig();
    if (offers.enabled && offers.secret) {
      const crossup = crossupConfig();
      const secret = offers.secret;
      await (async () => {
        if (offers.url) await registerOfferEndpoint(crossup, { url: offers.url, secret });
        deps.log(
          describeSummary(
            await reconcileOfferDiscounts({ admin: deps.admin, crossup, mode: offers.mode }),
          ),
        );
      })().catch((error: unknown) =>
        deps.log(
          `Descuentos: no se pudieron revisar (${error instanceof Error ? error.message : error})`,
        ),
      );
      // El combo como producto de la tienda (ADR 0035 de SalesPilot): la misma red.
      await reconcileOfferProducts({
        admin: deps.admin,
        crossup,
        publicationId: offers.publicationId,
      })
        .then((summary) => deps.log(describeProductSummary(summary)))
        .catch((error: unknown) =>
          deps.log(
            `Combos como producto: no se pudieron revisar (${error instanceof Error ? error.message : error})`,
          ),
        );
    }
  });
}
