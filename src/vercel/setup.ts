import { type InitialPart, initial, parseParts } from "../commands/initial";
import { authorized } from "./cron";
import { type CronResponse, runCron } from "./run";

export interface SetupRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * La carga inicial en el deploy: `POST /api/setup` con el `Bearer` de
 * CRON_SECRET, una vez después de desplegar. Corre lo mismo que
 * `bun run initial -- --send`: el catálogo entero, las órdenes del último año
 * y, con `SHOPIFY_WEBHOOKS=on`, los avisos de Shopify.
 *
 * - `?parts=catalog,orders,webhooks` corre sólo esas partes;
 * - `?since=AAAA-MM-DD` cambia desde cuándo van las órdenes.
 *
 * Tiene 300 segundos. Si una tienda grande no entra, se corre por partes, o
 * desde la máquina con `bun run initial -- --send`, que no tiene tope.
 */
export default async function handler(req: SetupRequest, res: CronResponse): Promise<void> {
  if ((req.method ?? "GET").toUpperCase() !== "POST") {
    res.status(405).json({ ok: false, error: "method_not_allowed" });
    return;
  }
  if (!authorized(req.headers.authorization, process.env.CRON_SECRET)) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return;
  }
  let flags: SetupFlags;
  try {
    flags = setupFlags(req.url);
  } catch (error) {
    res
      .status(400)
      .json({ ok: false, error: error instanceof Error ? error.message : "bad_request" });
    return;
  }
  await runCron(req, res, (deps) => initial(deps, { send: true, ...flags }));
}

export interface SetupFlags {
  parts?: InitialPart[];
  since?: string;
}

/** Los parámetros de la URL: `parts` y `since`. Un valor inválido es un 400. */
export function setupFlags(url: string | undefined): SetupFlags {
  const params = new URL(url ?? "/", "http://localhost").searchParams;
  const parts = parseParts(params.get("parts") ?? undefined);
  const since = params.get("since") ?? undefined;
  if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    throw new Error("since tiene que ser AAAA-MM-DD.");
  }
  return { ...(parts ? { parts } : {}), ...(since ? { since } : {}) };
}
