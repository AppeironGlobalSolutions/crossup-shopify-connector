import { changes } from "../commands/changes";
import { orders } from "../commands/orders";
import { changesSince, ordersSince } from "./cron";
import { type CronRequest, type CronResponse, runCron } from "./run";

/**
 * La corrida de cada hora, el camino incremental de la documentación: los
 * productos que cambiaron en las últimas dos horas (con sus variantes y su
 * stock) y las órdenes actualizadas desde ayer, por `observe`. Las ventanas se
 * pisan a propósito: lo repetido vuelve como `unchanged` y no se reescribe.
 */
export default function handler(req: CronRequest, res: CronResponse): Promise<void> {
  return runCron(req, res, async (deps, now) => {
    await changes(deps, { send: true, since: changesSince(now) });
    await orders(deps, { send: true, since: ordersSince(now), by: "updated" });
  });
}
