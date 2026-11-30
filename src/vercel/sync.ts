import { changes } from "../commands/changes";
import { orders } from "../commands/orders";
import { ensureWebhooks } from "../commands/webhooks";
import { webhookConfig } from "../config";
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
  });
}
