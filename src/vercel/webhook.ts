import type { IncomingMessage, ServerResponse } from "node:http";
import { createConnector } from "@crossup/connector";
import { crossupConfig, readCredentials, shopifyConfig } from "../config";
import { buildDeps } from "../deps-factory";
import { describeOutcome, processWebhook, type WebhookDeps } from "../webhooks/process";
import { decide, MAX_WEBHOOK_BODY_BYTES } from "../webhooks/receive";

/**
 * El receptor de webhooks de Shopify: `POST /api/webhooks/shopify`.
 *
 * Shopify corta a los 5 s y, si las entregas fallan seguidas, borra la
 * suscripción. Por eso, con la firma verificada, se contesta 200 enseguida y
 * el trabajo (releer y mandar) sigue en segundo plano con el `waitUntil` de
 * Vercel. Fuera de Vercel no hay `waitUntil`: se trabaja y después se contesta.
 *
 * Si el trabajo falla, se loguea y no se reintenta acá: la corrida de cada hora
 * relee lo que cambió en las últimas dos horas y lo levanta.
 */

let cached: Promise<WebhookDeps> | undefined;

/** Las dependencias se arman una vez por instancia: el token de Shopify dura 24 h. */
function webhookDeps(): Promise<WebhookDeps> {
  cached ??= buildDeps({ log: (line) => console.log(line), progress: () => undefined }).then(
    (deps) => {
      const connector = createConnector(crossupConfig());
      return { admin: deps.admin, ctx: deps.ctx, observe: (list) => connector.observe(list) };
    },
  );
  cached.catch(() => {
    cached = undefined;
  });
  return cached;
}

interface RequestContext {
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * El contexto de la invocación que expone Vercel. Es lo mismo que hace
 * `waitUntil` de `@vercel/functions` (lee `Symbol.for("@vercel/request-context")`),
 * sin sumar el paquete entero.
 */
function requestContext(): RequestContext | undefined {
  const holder = (globalThis as Record<symbol, unknown>)[Symbol.for("@vercel/request-context")] as
    | { get?: () => RequestContext | undefined }
    | undefined;
  return holder?.get?.();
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

function respond(res: ServerResponse, status: number): void {
  res.statusCode = status;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.end(status === 200 ? "ok" : "");
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const started = Date.now();
  let secret: string;
  let shopDomain: string;
  try {
    secret = readCredentials().clientSecret;
    shopDomain = `${shopifyConfig().shop}.myshopify.com`;
  } catch (error) {
    console.error(`webhook: configuración incompleta: ${(error as Error).message}`);
    respond(res, 500);
    return;
  }
  const rawBody = await readBody(req, MAX_WEBHOOK_BODY_BYTES);
  if (!rawBody) {
    respond(res, 413);
    return;
  }
  const decision = decide(
    { method: req.method ?? "GET", headers: headersOf(req), rawBody },
    { secret, shopDomain },
  );
  if (decision.status !== 200) {
    console.warn(`webhook rechazado: ${decision.status} ${decision.reason}`);
    respond(res, decision.status);
    return;
  }
  if (decision.reason === "ignored") {
    console.log(`webhook ${decision.topic || "sin topic"}: ignorado (${decision.note})`);
    respond(res, 200);
    return;
  }

  const context = requestContext();
  const deferred = typeof context?.waitUntil === "function";
  const work = webhookDeps()
    .then((deps) => processWebhook(decision.topic, decision.payload, deps))
    .then((outcome) => console.log(describeOutcome(outcome, Date.now() - started, deferred)))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `webhook ${decision.topic} falló (${decision.webhookId ?? "sin id"}): ${message}. Lo levanta la corrida de cada hora.`,
      );
    });
  if (deferred) {
    context?.waitUntil?.(work);
    respond(res, 200);
    return;
  }
  await work;
  respond(res, 200);
}
