import { webhookConfig } from "../config";
import {
  applyPlan,
  listSubscriptions,
  planSubscriptions,
  removeOwnSubscriptions,
  WEBHOOK_TOPICS,
} from "../shopify/webhooks";
import type { Deps } from "./deps";

export interface WebhooksFlags {
  /** Crea lo que falta y borra lo que sobra. Sin esto, sólo muestra el plan. */
  apply: boolean;
  /** Borra todas las suscripciones de este conector. */
  remove: boolean;
  /** La URL del receptor. Por defecto, la de `webhookConfig()`. */
  url?: string;
}

/**
 * Las suscripciones de webhook de tu app en tu tienda, contra el receptor
 * (`/api/webhooks/shopify` del deploy). En seco muestra qué hay y qué haría;
 * con `--apply` lo deja como tiene que estar; con `--remove` lo saca.
 */
export async function webhooks(deps: Deps, flags: WebhooksFlags): Promise<void> {
  const url = flags.url ?? webhookConfig().url;
  if (!url) {
    throw new Error(
      "Falta la URL del receptor: SHOPIFY_WEBHOOK_URL=https://<tu-proyecto>.vercel.app/api/webhooks/shopify",
    );
  }
  const existing = await listSubscriptions(deps.admin);
  if (flags.remove) {
    const result = await removeOwnSubscriptions(deps.admin, existing, url);
    deps.log(`Webhooks: borradas ${result.removed.length}`);
    for (const failure of result.failed)
      deps.log(`  no se pudo borrar ${failure.topic}: ${failure.message}`);
    return;
  }
  const plan = planSubscriptions(existing, url);
  deps.log(`Webhooks contra ${url}`);
  deps.log(
    `  bien ${plan.keep.length}/${WEBHOOK_TOPICS.length} · faltan ${plan.create.length} · sobran ${plan.remove.length}` +
      (plan.foreign.length > 0 ? ` · de otra ruta ${plan.foreign.length} (no se tocan)` : ""),
  );
  for (const topic of plan.create) deps.log(`  falta ${topic.name}`);
  for (const subscription of plan.remove)
    deps.log(`  sobra ${subscription.topic} → ${subscription.uri}`);
  if (!flags.apply) {
    if (plan.create.length + plan.remove.length > 0) {
      deps.log("Modo seco: no se tocó nada en Shopify. Para aplicarlo: --apply");
    }
    return;
  }
  await applyAndLog(deps, plan, url);
}

/**
 * Lo que corre cada hora con `SHOPIFY_WEBHOOKS=on`: Shopify borra una
 * suscripción cuyas entregas fallan seguidas, y esto la vuelve a crear. Si ya
 * están todas, es una sola consulta.
 */
export async function ensureWebhooks(deps: Deps): Promise<void> {
  const { url } = webhookConfig();
  if (!url) {
    deps.log(
      "Webhooks: SHOPIFY_WEBHOOKS=on pero no hay URL (ni SHOPIFY_WEBHOOK_URL ni VERCEL_PROJECT_PRODUCTION_URL).",
    );
    return;
  }
  const plan = planSubscriptions(await listSubscriptions(deps.admin), url);
  if (plan.create.length + plan.remove.length === 0) {
    deps.log(`Webhooks: ${plan.keep.length}/${WEBHOOK_TOPICS.length} al día`);
    return;
  }
  await applyAndLog(deps, plan, url);
}

async function applyAndLog(
  deps: Deps,
  plan: ReturnType<typeof planSubscriptions>,
  url: string,
): Promise<void> {
  const result = await applyPlan(deps.admin, plan, url);
  deps.log(
    `Webhooks: creadas ${result.created.length}, borradas ${result.removed.length}, ` +
      `con error ${result.failed.length}`,
  );
  for (const failure of result.failed) {
    deps.log(`  ${failure.topic}: ${failure.message}`);
  }
  if (result.failed.some((failure) => failure.topic.startsWith("orders/"))) {
    deps.log(
      "  Las órdenes por webhook piden acceso a datos protegidos de clientes (nivel 1). " +
        "Sin eso siguen por la corrida de cada hora.",
    );
  }
}
