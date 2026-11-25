import type { Deps } from "../commands/deps";
import { buildDeps } from "../deps-factory";
import { authorized } from "./cron";

export interface CronRequest {
  headers: Record<string, string | string[] | undefined>;
}

export interface CronResponse {
  status(code: number): { json(body: unknown): void };
}

/**
 * Lo común a las corridas programadas: sólo con el `Bearer` de CRON_SECRET,
 * las dependencias de siempre y, en la respuesta, las mismas líneas que se
 * imprimen. Son sólo conteos: ninguna orden ni dato del comprador sale a los
 * logs.
 */
export async function runCron(
  req: CronRequest,
  res: CronResponse,
  job: (deps: Deps, now: Date) => Promise<void>,
): Promise<void> {
  if (!authorized(req.headers.authorization, process.env.CRON_SECRET)) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return;
  }
  const lines: string[] = [];
  const started = Date.now();
  try {
    const deps = await buildDeps({
      log: (line) => {
        lines.push(line);
        console.log(line);
      },
      progress: () => undefined,
    });
    await job(deps, new Date(started));
    res.status(200).json({ ok: true, ms: Date.now() - started, lines });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    res.status(500).json({ ok: false, ms: Date.now() - started, error: message, lines });
  }
}
