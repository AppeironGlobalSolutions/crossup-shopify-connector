import { topicByName, verifyShopifyHmac } from "../shopify/webhooks";

/**
 * La decisión sobre un aviso, sin red ni Shopify, para poder testearla.
 *
 * En orden: sólo POST; la firma con la clave secreta de tu app (401 si no
 * cierra, y no se lee nada más); la tienda; el topic. Un aviso firmado de otra
 * tienda o de un topic que el conector no maneja se contesta 200 y se ignora:
 * un error haría que Shopify lo reintente y, tras varios, borre la suscripción.
 *
 * `X-Shopify-Shop-Domain` no está firmado, así que sólo sirve para descartar,
 * nunca para decidir de quién es un aviso: eso lo decide la firma, y el
 * recurso se relee de tu tienda.
 */

export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

export interface IncomingWebhook {
  method: string;
  /** Con los nombres en minúscula. */
  headers: Record<string, string | undefined>;
  rawBody: Uint8Array;
}

export interface ReceiveOptions {
  /** La clave secreta de tu app de Shopify (`SHOPIFY_CLIENT_SECRET`). */
  secret: string;
  /** `tu-tienda.myshopify.com`. */
  shopDomain: string;
}

export type Decision =
  | { status: 405 | 413 | 401 | 400; reason: string }
  | { status: 200; reason: "ignored"; topic: string; note: string }
  | {
      status: 200;
      reason: "accepted";
      topic: string;
      payload: unknown;
      /** Para rastrear una entrega en el log de Shopify. */
      webhookId?: string;
    };

export function decide(webhook: IncomingWebhook, options: ReceiveOptions): Decision {
  if (webhook.method.toUpperCase() !== "POST") return { status: 405, reason: "sólo POST" };
  if (webhook.rawBody.byteLength > MAX_WEBHOOK_BODY_BYTES) {
    return { status: 413, reason: "cuerpo demasiado grande" };
  }
  if (
    !verifyShopifyHmac(webhook.rawBody, webhook.headers["x-shopify-hmac-sha256"], options.secret)
  ) {
    return { status: 401, reason: "firma inválida" };
  }
  const topic = webhook.headers["x-shopify-topic"] ?? "";
  const shop = (webhook.headers["x-shopify-shop-domain"] ?? "").toLowerCase();
  if (shop && shop !== options.shopDomain.toLowerCase()) {
    return { status: 200, reason: "ignored", topic, note: "de otra tienda" };
  }
  if (!topicByName(topic)) {
    return { status: 200, reason: "ignored", topic, note: "topic sin manejo" };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8").decode(webhook.rawBody));
  } catch {
    return { status: 400, reason: "el cuerpo no es JSON" };
  }
  const webhookId = webhook.headers["x-shopify-webhook-id"];
  return {
    status: 200,
    reason: "accepted",
    topic,
    payload,
    ...(webhookId ? { webhookId } : {}),
  };
}
