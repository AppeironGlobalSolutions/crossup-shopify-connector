import { createHmac, timingSafeEqual } from "node:crypto";
import { WEBHOOK_PATH } from "../config";
import type { ShopifyAdmin } from "./admin";
import {
  WEBHOOK_SUBSCRIPTION_CREATE,
  WEBHOOK_SUBSCRIPTION_DELETE,
  WEBHOOK_SUBSCRIPTIONS,
  WEBHOOK_SUBSCRIPTIONS_PAGE_SIZE,
} from "./queries";
import type { PagedConnection, UserError, WebhookSubscriptionNode } from "./types";

/**
 * Los avisos que el conector pide a Shopify, por tienda y contra una sola URL
 * (el topic viaja en `X-Shopify-Topic`).
 *
 * Todos van cortos (`includeFields`): el aviso dice qué cambió y el conector
 * relee el recurso por GraphQL. Así ningún aviso trae datos del comprador, el
 * documento sale igual que en la corrida de cada hora (con categorías, que el
 * cuerpo de `products/update` no trae) y un aviso viejo que llega tarde relee
 * el estado de ahora. `updated_at` va siempre que el topic lo tiene: Shopify
 * descarta un aviso corto idéntico a otro reciente, y con la fecha dos cambios
 * seguidos no se confunden.
 *
 * Afuera, a propósito:
 * - `app/uninstalled`: su cuerpo es la ficha de la tienda, y si la app se
 *   desinstala la corrida de cada hora ya falla con 401 y se ve en los logs;
 * - `orders/paid` y `orders/cancelled`: `orders/updated` los cubre;
 * - `refunds/create`: también llega como `orders/updated`.
 */
export interface WebhookTopic {
  /** Como llega en `X-Shopify-Topic`. */
  name: string;
  /** Como lo nombra el enum `WebhookSubscriptionTopic`. */
  enumValue: string;
  includeFields: string[];
}

export const WEBHOOK_TOPICS: readonly WebhookTopic[] = [
  { name: "products/create", enumValue: "PRODUCTS_CREATE", includeFields: ["id", "updated_at"] },
  { name: "products/update", enumValue: "PRODUCTS_UPDATE", includeFields: ["id", "updated_at"] },
  { name: "products/delete", enumValue: "PRODUCTS_DELETE", includeFields: ["id"] },
  {
    name: "inventory_levels/update",
    enumValue: "INVENTORY_LEVELS_UPDATE",
    includeFields: ["inventory_item_id", "location_id", "updated_at"],
  },
  {
    name: "collections/create",
    enumValue: "COLLECTIONS_CREATE",
    includeFields: ["id", "updated_at"],
  },
  {
    name: "collections/update",
    enumValue: "COLLECTIONS_UPDATE",
    includeFields: ["id", "updated_at"],
  },
  { name: "collections/delete", enumValue: "COLLECTIONS_DELETE", includeFields: ["id"] },
  { name: "orders/create", enumValue: "ORDERS_CREATE", includeFields: ["id", "updated_at"] },
  { name: "orders/updated", enumValue: "ORDERS_UPDATED", includeFields: ["id", "updated_at"] },
];

export function topicByName(name: string | undefined): WebhookTopic | undefined {
  return WEBHOOK_TOPICS.find((topic) => topic.name === name);
}

/**
 * La firma de Shopify: HMAC-SHA256 de los bytes crudos del cuerpo con la clave
 * secreta de tu app, en base64, en `X-Shopify-Hmac-Sha256`. Se compara en
 * tiempo constante. El cuerpo re-serializado no sirve: un espacio de más
 * cambia la firma.
 */
export function verifyShopifyHmac(
  rawBody: Uint8Array,
  header: string | undefined,
  secret: string,
): boolean {
  if (!header || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const received = Buffer.from(header.trim(), "base64");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** Todas las suscripciones de tu app en la tienda, de cualquier URL. */
export async function listSubscriptions(
  admin: Pick<ShopifyAdmin, "query">,
): Promise<WebhookSubscriptionNode[]> {
  const all: WebhookSubscriptionNode[] = [];
  let after: string | null = null;
  for (let page = 0; page < 10; page++) {
    const data: { webhookSubscriptions: PagedConnection<WebhookSubscriptionNode> } =
      await admin.query(WEBHOOK_SUBSCRIPTIONS, { first: WEBHOOK_SUBSCRIPTIONS_PAGE_SIZE, after });
    all.push(...data.webhookSubscriptions.nodes);
    const info = data.webhookSubscriptions.pageInfo;
    if (!info.hasNextPage) return all;
    if (!info.endCursor || info.endCursor === after) break;
    after = info.endCursor;
  }
  throw new Error(
    "Más de 500 suscripciones de webhook: no es un estado que el conector sepa arreglar.",
  );
}

export interface SubscriptionPlan {
  /** Las que faltan. */
  create: WebhookTopic[];
  /** Las de este conector que sobran: otra URL (un deploy viejo), otros campos o repetidas. */
  remove: WebhookSubscriptionNode[];
  /** Las que ya están bien. */
  keep: WebhookSubscriptionNode[];
  /** Las de otra cosa (otra ruta): no se tocan. */
  foreign: WebhookSubscriptionNode[];
}

/** De este conector: la misma URL, o una URL que termina en la ruta del receptor. */
function isOwn(subscription: WebhookSubscriptionNode, url: string): boolean {
  const uri = subscription.uri ?? "";
  if (uri === url) return true;
  try {
    return new URL(uri).pathname.replace(/\/+$/, "") === WEBHOOK_PATH;
  } catch {
    return false;
  }
}

function sameFields(a: readonly string[] | null, b: readonly string[]): boolean {
  const left = [...(a ?? [])].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Qué hay que hacer para que la tienda tenga exactamente los avisos de
 * `WEBHOOK_TOPICS` contra `url`. No tiene red: se testea solo. Un cambio de
 * campos se hace borrando y creando, que es lo único que no depende de
 * `webhookSubscriptionUpdate`.
 */
export function planSubscriptions(
  existing: readonly WebhookSubscriptionNode[],
  url: string,
  topics: readonly WebhookTopic[] = WEBHOOK_TOPICS,
): SubscriptionPlan {
  const plan: SubscriptionPlan = { create: [], remove: [], keep: [], foreign: [] };
  const own = existing.filter((subscription) => {
    if (isOwn(subscription, url)) return true;
    plan.foreign.push(subscription);
    return false;
  });
  const claimed = new Set<string>();
  for (const topic of topics) {
    const match = own.find(
      (subscription) =>
        !claimed.has(subscription.id) &&
        subscription.topic === topic.enumValue &&
        subscription.uri === url &&
        sameFields(subscription.includeFields, topic.includeFields),
    );
    if (match) {
      claimed.add(match.id);
      plan.keep.push(match);
    } else {
      plan.create.push(topic);
    }
  }
  for (const subscription of own) {
    if (!claimed.has(subscription.id)) plan.remove.push(subscription);
  }
  return plan;
}

export interface ApplyResult {
  created: string[];
  removed: string[];
  /** Topic → el motivo de Shopify. Por ejemplo, órdenes sin acceso a datos protegidos. */
  failed: { topic: string; message: string }[];
}

/**
 * Ejecuta el plan: primero borra lo que sobra y después crea lo que falta. Un
 * topic que Shopify rechaza no frena a los demás: si las órdenes piden un
 * acceso que la app no tiene, el catálogo igual queda en tiempo real y las
 * órdenes siguen por la corrida de cada hora.
 */
export async function applyPlan(
  admin: Pick<ShopifyAdmin, "query">,
  plan: SubscriptionPlan,
  url: string,
): Promise<ApplyResult> {
  const result: ApplyResult = { created: [], removed: [], failed: [] };
  for (const subscription of plan.remove) {
    const data: { webhookSubscriptionDelete: { userErrors: UserError[] } } = await admin.query(
      WEBHOOK_SUBSCRIPTION_DELETE,
      { id: subscription.id },
    );
    const errors = data.webhookSubscriptionDelete.userErrors;
    if (errors.length > 0) {
      result.failed.push({ topic: subscription.topic, message: messages(errors) });
    } else {
      result.removed.push(subscription.topic);
    }
  }
  for (const topic of plan.create) {
    const data: { webhookSubscriptionCreate: { userErrors: UserError[] } } = await admin.query(
      WEBHOOK_SUBSCRIPTION_CREATE,
      {
        topic: topic.enumValue,
        webhookSubscription: { uri: url, format: "JSON", includeFields: topic.includeFields },
      },
    );
    const errors = data.webhookSubscriptionCreate.userErrors;
    if (errors.length > 0) {
      result.failed.push({ topic: topic.name, message: messages(errors) });
    } else {
      result.created.push(topic.name);
    }
  }
  return result;
}

/** Borra todas las suscripciones de este conector (las de otra ruta no). */
export async function removeOwnSubscriptions(
  admin: Pick<ShopifyAdmin, "query">,
  existing: readonly WebhookSubscriptionNode[],
  url: string,
): Promise<ApplyResult> {
  const own = existing.filter((subscription) => isOwn(subscription, url));
  return applyPlan(admin, { create: [], remove: own, keep: [], foreign: [] }, url);
}

function messages(errors: UserError[]): string {
  return errors.map((error) => error.message).join("; ");
}
