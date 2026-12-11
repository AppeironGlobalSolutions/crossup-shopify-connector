import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { ObservationInput, ObserveResult } from "@crossup/connector";
import type { Deps } from "../src/commands/deps";
import { ensureWebhooks, webhooks } from "../src/commands/webhooks";
import { webhookConfig } from "../src/config";
import {
  COLLECTION_BY_ID,
  ORDER_BY_ID,
  ORDER_LINES_PAGE,
  PRODUCT_BY_ID,
  VARIANT_BY_INVENTORY_ITEM,
  WEBHOOK_SUBSCRIPTION_CREATE,
  WEBHOOK_SUBSCRIPTION_DELETE,
} from "../src/shopify/queries";
import type { WebhookSubscriptionNode } from "../src/shopify/types";
import {
  applyPlan,
  planSubscriptions,
  removeOwnSubscriptions,
  topicByName,
  verifyShopifyHmac,
  WEBHOOK_TOPICS,
} from "../src/shopify/webhooks";
import { describeOutcome, processWebhook, type WebhookDeps } from "../src/webhooks/process";
import { decide } from "../src/webhooks/receive";
import { collection, ctx, order, product, variant } from "./fixtures";

const SECRET = "clave-de-prueba";
const SHOP = "tienda-ejemplo.myshopify.com";
const encoder = new TextEncoder();

function sign(body: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(body).digest("base64");
}

function webhook(topic: string, body: string, headers: Record<string, string> = {}) {
  return {
    method: "POST",
    rawBody: encoder.encode(body),
    headers: {
      "x-shopify-topic": topic,
      "x-shopify-hmac-sha256": sign(body),
      "x-shopify-shop-domain": SHOP,
      "x-shopify-webhook-id": "w-1",
      ...headers,
    },
  };
}

describe("verifyShopifyHmac", () => {
  const body = encoder.encode('{"id":10000000000001,"updated_at":"2026-11-30T10:04:14-03:00"}');

  test("acepta la firma de la clave secreta sobre los bytes crudos", () => {
    expect(
      verifyShopifyHmac(body, createHmac("sha256", SECRET).update(body).digest("base64"), SECRET),
    ).toBe(true);
  });

  test("rechaza un cuerpo tocado, otra clave, o sin firma", () => {
    const signature = createHmac("sha256", SECRET).update(body).digest("base64");
    expect(
      verifyShopifyHmac(encoder.encode(`${new TextDecoder().decode(body)} `), signature, SECRET),
    ).toBe(false);
    expect(
      verifyShopifyHmac(body, createHmac("sha256", "otra").update(body).digest("base64"), SECRET),
    ).toBe(false);
    expect(verifyShopifyHmac(body, undefined, SECRET)).toBe(false);
    expect(verifyShopifyHmac(body, "no-es-base64-ni-firma", SECRET)).toBe(false);
    expect(verifyShopifyHmac(body, signature, "")).toBe(false);
  });
});

describe("decide", () => {
  const options = { secret: SECRET, shopDomain: SHOP };

  test("un aviso firmado de un topic conocido se acepta con su cuerpo", () => {
    const decision = decide(webhook("products/update", '{"id":1}'), options);
    expect(decision).toEqual({
      status: 200,
      reason: "accepted",
      topic: "products/update",
      payload: { id: 1 },
      webhookId: "w-1",
    });
  });

  test("sin firma válida es 401 y no se mira nada más", () => {
    const bad = webhook("products/update", '{"id":1}', { "x-shopify-hmac-sha256": sign("otro") });
    expect(decide(bad, options).status).toBe(401);
  });

  test("sólo POST", () => {
    expect(decide({ ...webhook("products/update", "{}"), method: "GET" }, options).status).toBe(
      405,
    );
  });

  test("de otra tienda o de un topic sin manejo: 200 y se ignora, para que Shopify no reintente", () => {
    const foreign = decide(
      webhook("products/update", "{}", { "x-shopify-shop-domain": "otra.myshopify.com" }),
      options,
    );
    expect(foreign).toMatchObject({ status: 200, reason: "ignored", note: "de otra tienda" });
    const unknown = decide(webhook("customers/create", "{}"), options);
    expect(unknown).toMatchObject({ status: 200, reason: "ignored", note: "topic sin manejo" });
  });

  test("un cuerpo firmado que no es JSON es 400", () => {
    expect(decide(webhook("products/update", "no json"), options).status).toBe(400);
  });
});

interface Recorded {
  queries: { query: string; variables: Record<string, unknown> }[];
  observed: ObservationInput[][];
}

function fakeDeps(answers: Record<string, unknown>, result: Partial<ObserveResult> = {}) {
  const recorded: Recorded = { queries: [], observed: [] };
  const deps: WebhookDeps = {
    ctx,
    admin: {
      query: async <T>(query: string, variables: Record<string, unknown> = {}) => {
        recorded.queries.push({ query, variables });
        const answer = answers[query];
        return (typeof answer === "function" ? answer(variables) : answer) as T;
      },
    },
    observe: async (observations) => {
      recorded.observed.push(observations);
      return {
        results: [],
        quarantined: [],
        accepted: observations.length,
        unchanged: 0,
        stale: 0,
        ...result,
      };
    },
  };
  return { deps, recorded };
}

describe("processWebhook", () => {
  test("producto: relee por id y manda ítem, variantes y stock en una sola llamada, en orden", async () => {
    const twoVariants = product({
      variants: {
        pageInfo: { hasNextPage: false },
        nodes: [
          variant(),
          variant({ id: "gid://shopify/ProductVariant/44000000000002", title: "Grande" }),
        ],
      },
    });
    const { deps, recorded } = fakeDeps({ [PRODUCT_BY_ID]: { product: twoVariants } });
    const outcome = await processWebhook(
      "products/update",
      { id: 10000000000001, updated_at: "x" },
      deps,
    );
    expect(recorded.queries).toHaveLength(1);
    expect(recorded.queries[0]?.variables).toEqual({ id: "gid://shopify/Product/10000000000001" });
    expect(recorded.observed).toHaveLength(1);
    const sent = recorded.observed[0] ?? [];
    expect(sent.map((o) => o.entity)).toEqual([
      "item",
      "variant",
      "variant",
      "availability",
      "availability",
    ]);
    expect(sent.map((o) => o.external_id)).toEqual([
      "10000000000001",
      "44000000000001",
      "44000000000002",
      "44000000000001",
      "44000000000002",
    ]);
    expect(sent[0]).toMatchObject({ source_updated_at: "2026-11-17T13:58:16Z" });
    expect(outcome).toMatchObject({ action: "upsert", sent: 5, result: { accepted: 5 } });
  });

  test("producto que ya no está en Shopify: la baja del ítem", async () => {
    const { deps, recorded } = fakeDeps({ [PRODUCT_BY_ID]: { product: null } });
    const outcome = await processWebhook("products/update", { id: "10000000000001" }, deps);
    expect(recorded.observed[0]).toEqual([
      { entity: "item", external_id: "10000000000001", operation: "delete" },
    ]);
    expect(outcome.action).toBe("delete");
  });

  test("producto borrado: la baja sin releer", async () => {
    const { deps, recorded } = fakeDeps({});
    await processWebhook("products/delete", { id: 10000000000001 }, deps);
    expect(recorded.queries).toHaveLength(0);
    expect(recorded.observed[0]).toEqual([
      { entity: "item", external_id: "10000000000001", operation: "delete" },
    ]);
  });

  test("stock: relee la variante del ítem de inventario y manda sólo su disponibilidad", async () => {
    const { deps, recorded } = fakeDeps({
      [VARIANT_BY_INVENTORY_ITEM]: {
        inventoryItem: {
          variant: {
            ...variant({ inventoryQuantity: 0 }),
            product: { id: "gid://shopify/Product/10000000000001" },
          },
        },
      },
    });
    await processWebhook(
      "inventory_levels/update",
      { inventory_item_id: 52000000000001, location_id: 1 },
      deps,
    );
    expect(recorded.queries[0]?.variables).toEqual({
      id: "gid://shopify/InventoryItem/52000000000001",
    });
    expect(recorded.observed[0]).toEqual([
      {
        entity: "availability",
        external_id: "44000000000001",
        document: {
          variant_id: "44000000000001",
          location_metadata: "unresolved",
          stock_mode: "tracked",
          quantity: "0",
          sellability: "unsellable",
        },
      },
    ]);
  });

  test("stock del producto de un combo de CrossUp (ADR 0035): se ignora sin mandar nada", async () => {
    const { deps, recorded } = fakeDeps({
      [VARIANT_BY_INVENTORY_ITEM]: {
        inventoryItem: {
          variant: {
            ...variant({ sku: "CROSSUP-6b0f59d13c554b9850527b8d" }),
            product: { id: "gid://shopify/Product/10000000000009" },
          },
        },
      },
    });
    const outcome = await processWebhook(
      "inventory_levels/update",
      { inventory_item_id: 52000000000009 },
      deps,
    );
    expect(outcome.action).toBe("ignored");
    expect(recorded.observed).toHaveLength(0);
  });

  test("stock de un ítem sin variante: se ignora sin mandar nada", async () => {
    const { deps, recorded } = fakeDeps({
      [VARIANT_BY_INVENTORY_ITEM]: { inventoryItem: { variant: null } },
    });
    const outcome = await processWebhook(
      "inventory_levels/update",
      { inventory_item_id: 52000000000001 },
      deps,
    );
    expect(outcome.action).toBe("ignored");
    expect(recorded.observed).toHaveLength(0);
  });

  test("colección: la categoría, o su baja", async () => {
    const live = fakeDeps({ [COLLECTION_BY_ID]: { collection: collection() } });
    await processWebhook("collections/update", { id: 300000000001 }, live.deps);
    expect(live.recorded.observed[0]?.[0]).toMatchObject({
      entity: "taxonomy_node",
      external_id: "300000000001",
    });

    const gone = fakeDeps({});
    await processWebhook("collections/delete", { id: 300000000001 }, gone.deps);
    expect(gone.recorded.observed[0]).toEqual([
      { entity: "taxonomy_node", external_id: "300000000001", operation: "delete" },
    ]);
  });

  test("orden: relee sin datos del comprador y completa las líneas que no entraron", async () => {
    const long = order({
      lineItems: { ...order().lineItems, pageInfo: { hasNextPage: true, endCursor: "l1" } },
    });
    const { deps, recorded } = fakeDeps({
      [ORDER_BY_ID]: { order: long },
      [ORDER_LINES_PAGE]: {
        order: { lineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
      },
    });
    await processWebhook("orders/updated", { id: 6000000000001, updated_at: "x" }, deps);
    expect(recorded.queries.map((q) => q.query)).toEqual([ORDER_BY_ID, ORDER_LINES_PAGE]);
    const sent = recorded.observed[0]?.[0] as { entity: string; document: Record<string, unknown> };
    expect(sent.entity).toBe("order");
    const json = JSON.stringify(sent.document);
    expect(json).not.toContain("SINTETICO-NO-DEBE-PASAR");
    expect(sent.document.custom_attributes).toEqual({
      __cu_cart: "cu-cart-123",
      _cu_decision: "dec-9",
    });
  });

  test("un aviso sin id o de un topic sin manejo no hace nada", async () => {
    const { deps, recorded } = fakeDeps({});
    expect((await processWebhook("products/update", { id: "abc" }, deps)).action).toBe("ignored");
    expect((await processWebhook("customers/create", { id: 1 }, deps)).action).toBe("ignored");
    expect(recorded.queries).toHaveLength(0);
    expect(recorded.observed).toHaveLength(0);
  });

  test("la línea del log tiene conteos y motivos, nunca un documento", async () => {
    const { deps } = fakeDeps(
      { [PRODUCT_BY_ID]: { product: product() } },
      {
        accepted: 2,
        quarantined: [
          {
            index: 1,
            entity: "variant",
            external_id: "44000000000001",
            status: "quarantined",
            reason: "document.price: required",
          },
        ],
      },
    );
    const outcome = await processWebhook("products/update", { id: 10000000000001 }, deps);
    const line = describeOutcome(outcome, 812, true);
    expect(line).toBe(
      "webhook products/update 10000000000001: 3 observaciones · aceptadas 2, sin cambios 0, viejas 0, cuarentena 1 · motivos: document.price: required · 812 ms · en segundo plano",
    );
    expect(line).not.toContain("Bandeja");
  });
});

function subscription(
  topic: string,
  uri: string,
  includeFields: string[] | null,
  id = `gid://shopify/WebhookSubscription/${topic}`,
): WebhookSubscriptionNode {
  return { id, topic, uri, includeFields };
}

const URL_NOW = "https://conector.vercel.app/api/webhooks/shopify";

describe("planSubscriptions", () => {
  test("sin nada, crea los nueve avisos", () => {
    const plan = planSubscriptions([], URL_NOW);
    expect(plan.create.map((topic) => topic.name)).toEqual(
      WEBHOOK_TOPICS.map((topic) => topic.name),
    );
    expect(plan.remove).toHaveLength(0);
  });

  test("con todo bien, no toca nada", () => {
    const existing = WEBHOOK_TOPICS.map((topic) =>
      subscription(topic.enumValue, URL_NOW, [...topic.includeFields].reverse()),
    );
    const plan = planSubscriptions(existing, URL_NOW);
    expect(plan.keep).toHaveLength(WEBHOOK_TOPICS.length);
    expect(plan.create).toHaveLength(0);
    expect(plan.remove).toHaveLength(0);
  });

  test("un deploy viejo, otros campos o una repetida se borran y se crean de nuevo", () => {
    const products = topicByName("products/update");
    const orders = topicByName("orders/create");
    if (!products || !orders) throw new Error("faltan topics");
    const existing = [
      ...WEBHOOK_TOPICS.filter((topic) => topic !== products && topic !== orders).map((topic) =>
        subscription(topic.enumValue, URL_NOW, topic.includeFields),
      ),
      subscription(
        "PRODUCTS_UPDATE",
        "https://viejo.vercel.app/api/webhooks/shopify",
        ["id", "updated_at"],
        "old",
      ),
      subscription("ORDERS_CREATE", URL_NOW, null, "full"),
      subscription("PRODUCTS_DELETE", URL_NOW, ["id"], "dup"),
    ];
    const plan = planSubscriptions(existing, URL_NOW);
    expect(plan.create.map((topic) => topic.name).sort()).toEqual([
      "orders/create",
      "products/update",
    ]);
    expect(plan.remove.map((s) => s.id).sort()).toEqual(["dup", "full", "old"]);
  });

  test("las de otra ruta no se tocan", () => {
    const foreign = subscription("PRODUCTS_UPDATE", "https://otra-cosa.com/hooks", null, "foreign");
    const plan = planSubscriptions([foreign], URL_NOW);
    expect(plan.foreign).toEqual([foreign]);
    expect(plan.remove).toHaveLength(0);
  });
});

describe("applyPlan", () => {
  test("borra primero, crea después, y un topic rechazado no frena a los demás", async () => {
    const calls: string[] = [];
    const admin = {
      query: async <T>(query: string, variables: Record<string, unknown> = {}) => {
        if (query === WEBHOOK_SUBSCRIPTION_DELETE) {
          calls.push(`delete ${variables.id}`);
          return {
            webhookSubscriptionDelete: {
              deletedWebhookSubscriptionId: variables.id,
              userErrors: [],
            },
          } as T;
        }
        if (query === WEBHOOK_SUBSCRIPTION_CREATE) {
          calls.push(`create ${variables.topic}`);
          const input = variables.webhookSubscription as {
            uri: string;
            format: string;
            includeFields: string[];
          };
          expect(input.uri).toBe(URL_NOW);
          expect(input.format).toBe("JSON");
          const userErrors =
            variables.topic === "ORDERS_CREATE"
              ? [{ field: ["topic"], message: "This topic contains protected customer data." }]
              : [];
          return { webhookSubscriptionCreate: { webhookSubscription: null, userErrors } } as T;
        }
        throw new Error(`consulta inesperada: ${query}`);
      },
    };
    const plan = planSubscriptions(
      [subscription("ORDERS_CREATE", "https://viejo.vercel.app/api/webhooks/shopify", null, "old")],
      URL_NOW,
    );
    const result = await applyPlan(admin, plan, URL_NOW);
    expect(calls[0]).toBe("delete old");
    expect(result.created).toHaveLength(WEBHOOK_TOPICS.length - 1);
    expect(result.failed).toEqual([
      { topic: "orders/create", message: "This topic contains protected customer data." },
    ]);
  });

  test("--remove borra sólo las de este conector", async () => {
    const deleted: unknown[] = [];
    const admin = {
      query: async <T>(_query: string, variables: Record<string, unknown> = {}) => {
        deleted.push(variables.id);
        return { webhookSubscriptionDelete: { userErrors: [] } } as T;
      },
    };
    await removeOwnSubscriptions(
      admin,
      [
        subscription("PRODUCTS_UPDATE", URL_NOW, null, "mine"),
        subscription("PRODUCTS_UPDATE", "https://otra-cosa.com/hooks", null, "theirs"),
      ],
      URL_NOW,
    );
    expect(deleted).toEqual(["mine"]);
  });
});

describe("webhookConfig", () => {
  test("apagado por defecto", () => {
    expect(webhookConfig({})).toEqual({ enabled: false });
  });

  test("en Vercel, la URL sale del dominio de producción", () => {
    expect(
      webhookConfig({
        SHOPIFY_WEBHOOKS: "on",
        VERCEL_PROJECT_PRODUCTION_URL: "conector.vercel.app",
      }),
    ).toEqual({
      enabled: true,
      url: URL_NOW,
    });
  });

  test("SHOPIFY_WEBHOOK_URL manda, y tiene que ser https", () => {
    expect(
      webhookConfig({
        SHOPIFY_WEBHOOK_URL: "https://otro.com/x",
        VERCEL_PROJECT_PRODUCTION_URL: "a.vercel.app",
      }).url,
    ).toBe("https://otro.com/x");
    expect(() => webhookConfig({ SHOPIFY_WEBHOOK_URL: "http://otro.com/x" })).toThrow("https://");
  });
});

describe("el comando y la corrida de cada hora", () => {
  function depsWith(existing: WebhookSubscriptionNode[]) {
    const lines: string[] = [];
    const created: string[] = [];
    const deps = {
      ctx,
      tokens: {},
      log: (line: string) => lines.push(line),
      progress: () => undefined,
      admin: {
        query: async <T>(query: string, variables: Record<string, unknown> = {}) => {
          if (query === WEBHOOK_SUBSCRIPTION_CREATE) {
            created.push(String(variables.topic));
            return { webhookSubscriptionCreate: { userErrors: [] } } as T;
          }
          if (query === WEBHOOK_SUBSCRIPTION_DELETE) {
            return { webhookSubscriptionDelete: { userErrors: [] } } as T;
          }
          return {
            webhookSubscriptions: {
              nodes: existing,
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          } as T;
        },
      },
    } as unknown as Deps;
    return { deps, lines, created };
  }

  test("en seco muestra el plan y no toca Shopify", async () => {
    const { deps, lines, created } = depsWith([]);
    await webhooks(deps, { apply: false, remove: false, url: URL_NOW });
    expect(created).toHaveLength(0);
    expect(lines[1]).toBe(
      `  bien 0/${WEBHOOK_TOPICS.length} · faltan ${WEBHOOK_TOPICS.length} · sobran 0`,
    );
    expect(lines.at(-1)).toContain("Modo seco");
  });

  test("con --apply crea lo que falta", async () => {
    const { deps, created } = depsWith([]);
    await webhooks(deps, { apply: true, remove: false, url: URL_NOW });
    expect(created).toEqual(WEBHOOK_TOPICS.map((topic) => topic.enumValue));
  });

  test("la corrida de cada hora no hace nada si ya están todas", async () => {
    const existing = WEBHOOK_TOPICS.map((topic) =>
      subscription(topic.enumValue, URL_NOW, topic.includeFields),
    );
    const { deps, lines, created } = depsWith(existing);
    const previous = process.env.SHOPIFY_WEBHOOK_URL;
    process.env.SHOPIFY_WEBHOOK_URL = URL_NOW;
    try {
      await ensureWebhooks(deps);
    } finally {
      if (previous === undefined) delete process.env.SHOPIFY_WEBHOOK_URL;
      else process.env.SHOPIFY_WEBHOOK_URL = previous;
    }
    expect(created).toHaveLength(0);
    expect(lines).toEqual([`Webhooks: ${WEBHOOK_TOPICS.length}/${WEBHOOK_TOPICS.length} al día`]);
  });
});
