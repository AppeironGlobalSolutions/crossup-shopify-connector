import { snapshot } from "../commands/snapshot";
import { type CronRequest, type CronResponse, runCron } from "./run";

/**
 * La corrida diaria: el catálogo entero por snapshot. Da de baja lo que se
 * borró en Shopify y pone al día lo que el camino incremental no haya visto.
 */
export default function handler(req: CronRequest, res: CronResponse): Promise<void> {
  return runCron(req, res, (deps) => snapshot(deps, { send: true }));
}
