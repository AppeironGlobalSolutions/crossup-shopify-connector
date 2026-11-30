import { webhookConfig } from "../config";
import type { Deps } from "./deps";
import { orders } from "./orders";
import { snapshot } from "./snapshot";
import { ensureWebhooks, webhooks } from "./webhooks";

/** Las partes de la carga inicial, en el orden en que corren. */
export const INITIAL_PARTS = ["catalog", "orders", "webhooks"] as const;
export type InitialPart = (typeof INITIAL_PARTS)[number];

export interface InitialFlags {
  send: boolean;
  /** AAAA-MM-DD: desde cuándo van las órdenes, por fecha de creación. Por defecto, un año atrás. */
  since?: string;
  /** Qué partes correr. Por defecto, todas. */
  parts?: readonly InitialPart[];
}

/** Lo que hace cada parte. Se inyecta para poder testear el orden sin red. */
export interface InitialSteps {
  catalog: (deps: Deps, send: boolean) => Promise<void>;
  orders: (deps: Deps, send: boolean, since: string) => Promise<void>;
  webhooks: (deps: Deps, send: boolean) => Promise<void>;
}

const DEFAULT_STEPS: InitialSteps = {
  catalog: (deps, send) => snapshot(deps, { send }),
  orders: (deps, send, since) => orders(deps, { send, since, by: "created" }),
  webhooks: async (deps, send) => {
    const config = webhookConfig();
    if (!config.enabled) {
      deps.log(
        "Webhooks: apagados (SHOPIFY_WEBHOOKS). Los cambios entran por la corrida de cada hora.",
      );
      return;
    }
    if (!config.url) {
      deps.log(
        "Webhooks: SHOPIFY_WEBHOOKS=on pero no hay URL del receptor (SHOPIFY_WEBHOOK_URL o " +
          "VERCEL_PROJECT_PRODUCTION_URL). Los registra la corrida de cada hora del deploy.",
      );
      return;
    }
    if (send) await ensureWebhooks(deps);
    else await webhooks(deps, { apply: false, remove: false, url: config.url });
  },
};

const LABELS: Record<InitialPart, (since: string) => string> = {
  catalog: () => "el catálogo entero: categorías, ítems, variantes y stock",
  orders: (since) => `las órdenes creadas desde ${since}`,
  webhooks: () => "los avisos de Shopify",
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * La carga inicial, una vez, después de conectar la tienda:
 *
 * 1. el catálogo entero, por snapshot;
 * 2. las órdenes del último año, por `observe`: con ellas CrossUp sabe desde
 *    el primer día qué se compra con qué;
 * 3. con `SHOPIFY_WEBHOOKS=on`, los avisos de Shopify, para no esperar a la
 *    corrida de cada hora.
 *
 * Repetirla no rompe nada: el snapshot deja el catálogo igual al de Shopify y
 * lo que ya estaba vuelve como `unchanged`. Si el catálogo o las órdenes
 * fallan, lo que sigue no corre: se arregla y se vuelve a correr esa parte.
 * Los avisos no cortan la carga: si no se registran, lo hace la corrida de
 * cada hora.
 */
export async function initial(
  deps: Deps,
  flags: InitialFlags,
  steps: InitialSteps = DEFAULT_STEPS,
): Promise<void> {
  const since = flags.since ?? initialOrdersSince(new Date());
  if (!DATE.test(since)) throw new Error("since tiene que ser AAAA-MM-DD.");
  const wanted = new Set<InitialPart>(flags.parts ?? INITIAL_PARTS);
  const parts = INITIAL_PARTS.filter((part) => wanted.has(part));
  let step = 0;
  for (const part of parts) {
    step += 1;
    deps.log(`Carga inicial ${step}/${parts.length} · ${LABELS[part](since)}`);
    if (part === "catalog") {
      await steps.catalog(deps, flags.send);
    } else if (part === "orders") {
      await warnOldOrders(deps, since);
      await steps.orders(deps, flags.send, since);
    } else {
      try {
        await steps.webhooks(deps, flags.send);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.log(
          `Webhooks: no se pudieron registrar (${message}). Los registra la corrida de cada hora.`,
        );
      }
    }
  }
  deps.log(
    flags.send
      ? "Carga inicial: lista."
      : "Carga inicial en seco: no se mandó nada a SalesPilot. Para mandar: --send",
  );
}

/** Un año atrás, en UTC: la ventana de órdenes de la carga inicial. */
export function initialOrdersSince(now: Date, days = 365): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * `catalog,orders,webhooks` → las partes, en el orden de la carga y sin
 * repetir. Vacío o sin valor: todas.
 */
export function parseParts(value: string | undefined): InitialPart[] | undefined {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) return undefined;
  for (const name of names) {
    if (!(INITIAL_PARTS as readonly string[]).includes(name)) {
      throw new Error(`parts: «${name}» no existe. Valen: ${INITIAL_PARTS.join(", ")}.`);
    }
  }
  return INITIAL_PARTS.filter((part) => names.includes(part));
}

/**
 * Shopify sólo devuelve órdenes de más de 60 días con `read_all_orders`. Sin
 * ese scope la carga no falla: trae menos. Se avisa antes de leer.
 */
async function warnOldOrders(deps: Deps, since: string): Promise<void> {
  const days = (Date.now() - Date.parse(`${since}T00:00:00Z`)) / 86_400_000;
  if (days <= 60) return;
  try {
    const token = await deps.tokens.get();
    if (!token.scopes.includes("read_all_orders")) {
      deps.log(
        "  AVISO: la app no tiene read_all_orders, así que Shopify sólo devuelve las órdenes " +
          "de los últimos 60 días. Sumalo en el Dev Dashboard para traer el año entero.",
      );
    }
  } catch {
    // Sin token no se puede saber; la lectura de órdenes va a fallar con su propio error.
  }
}
