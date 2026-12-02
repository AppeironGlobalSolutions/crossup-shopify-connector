import { describe, expect, test } from "bun:test";
import { offersConfig } from "../src/config";
import { type OfferDiscountEvent, sign, verifySignature } from "../src/offers/protocol";
import { handleOfferRequest } from "../src/offers/receive";
import { describeSummary, reconcileOfferDiscounts } from "../src/offers/reconcile";
import { automaticGid, basicInputs, bxgyInput, productGid } from "../src/offers/shopify";

const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-01T21:00:00Z");
const nowSeconds = Math.floor(NOW.getTime() / 1000);
const encoder = new TextEncoder();

function suggestionEvent(overrides: Partial<OfferDiscountEvent> = {}): OfferDiscountEvent {
  return {
    event: "offer_discount.upsert",
    delivery_id: "odl_1",
    connection_id: "cn_test",
    offer: { kind: "suggestion", id: "6b0f59d13c554b9850527b8d", title: "Llevá la tapa" },
    discount: {
      type: "buy_x_get_y",
      percentage: 10,
      buy_product_ids: ["111"],
      get_product_ids: ["222", "333"],
    },
    provider_refs: [],
    sent_at: NOW.toISOString(),
    ...overrides,
  };
}

function bundleEvent(): OfferDiscountEvent {
  return suggestionEvent({
    offer: { kind: "bundle", id: "b1", title: "Combo parrillero" },
    discount: {
      type: "bundle",
      product_ids: ["1", "2", "3"],
      tiers: [
        { min_quantity: 3, percentage: 20 },
        { min_quantity: 2, percentage: 10 },
      ],
      ends_at: "2026-12-31T03:00:00Z",
    },
  });
}

interface Call {
  query: string;
  variables: Record<string, unknown>;
}

/** Hace de Shopify: anota cada consulta y contesta lo que el test prepara. */
function fakeAdmin(reply: (call: Call, index: number) => unknown) {
  const calls: Call[] = [];
  return {
    calls,
    admin: {
      async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
        const call = { query, variables };
        calls.push(call);
        return reply(call, calls.length - 1) as T;
      },
    },
  };
}

let nextId = 100;
function created(field: "discountAutomaticBxgyCreate" | "discountAutomaticBasicCreate") {
  nextId++;
  return {
    [field]: {
      automaticDiscountNode: { id: `gid://shopify/DiscountAutomaticNode/${nextId}` },
      userErrors: [],
    },
  };
}

const deleted = { discountAutomaticDelete: { deletedAutomaticDiscountId: "x", userErrors: [] } };

function shopify(call: Call) {
  if (call.query.includes("discountAutomaticBxgyCreate"))
    return created("discountAutomaticBxgyCreate");
  if (call.query.includes("discountAutomaticBasicCreate"))
    return created("discountAutomaticBasicCreate");
  if (call.query.includes("discountAutomaticDelete")) return deleted;
  throw new Error(`consulta inesperada: ${call.query.slice(0, 40)}`);
}

function signedRequest(event: unknown, secret = SECRET, at = nowSeconds) {
  const rawBody = encoder.encode(JSON.stringify(event));
  return { method: "POST", headers: { "x-crossup-signature": sign(secret, at, rawBody) }, rawBody };
}

describe("la firma", () => {
  test("es la misma que calcula SalesPilot (vector compartido con forwarder_test.go)", () => {
    expect(sign("secret", 1700000000, encoder.encode("{}"))).toBe(
      "t=1700000000,v1=b8569b78799ff9e3cbff0fc2d63a33a2b57f3282abd07c37ae5e8e7d79a5f163",
    );
  });

  test("verifica los bytes exactos, el secreto y el reloj", () => {
    const body = encoder.encode('{"a":1}');
    const header = sign(SECRET, nowSeconds, body);
    expect(verifySignature(header, body, SECRET, nowSeconds)).toBe(true);
    expect(verifySignature(header, encoder.encode('{"a":2}'), SECRET, nowSeconds)).toBe(false);
    expect(verifySignature(header, body, "otro".repeat(10), nowSeconds)).toBe(false);
    expect(verifySignature(header, body, SECRET, nowSeconds + 301)).toBe(false);
    expect(verifySignature("t=1,v1=zz", body, SECRET, nowSeconds)).toBe(false);
    expect(verifySignature(undefined, body, SECRET, nowSeconds)).toBe(false);
  });
});

describe("lo que se crea en Shopify", () => {
  test("una sugerencia es un «comprá X y llevate Y» de una unidad", () => {
    // biome-ignore lint/suspicious/noExplicitAny: el input de Shopify es JSON libre y el test lo recorre.
    const input = bxgyInput(suggestionEvent(), NOW) as Record<string, any>;
    expect(input.title).toBe("Llevá la tapa");
    expect(input.startsAt).toBe(NOW.toISOString());
    expect(input.endsAt).toBeNull();
    expect(input.tags).toEqual(["crossup", "crossup-offer-suggestion-6b0f59d13c554b9850527b8d"]);
    expect(input.context).toEqual({ all: "ALL" });
    expect(input.combinesWith).toEqual({
      productDiscounts: true,
      orderDiscounts: true,
      shippingDiscounts: true,
    });
    expect(input.customerBuys).toEqual({
      value: { quantity: "1" },
      items: { products: { productsToAdd: ["gid://shopify/Product/111"] } },
    });
    expect(input.customerGets.value).toEqual({
      discountOnQuantity: { quantity: "1", effect: { percentage: 0.1 } },
    });
    expect(input.customerGets.items.products.productsToAdd).toEqual([
      "gid://shopify/Product/222",
      "gid://shopify/Product/333",
    ]);
  });

  test("un combo es un «monto en productos» por tramo, del menor al mayor", () => {
    // biome-ignore lint/suspicious/noExplicitAny: el input de Shopify es JSON libre y el test lo recorre.
    const inputs = basicInputs(bundleEvent(), NOW) as Array<Record<string, any>>;
    expect(inputs).toHaveLength(2);
    expect(inputs[0]?.title).toBe("Combo parrillero · 2+");
    expect(inputs[0]?.minimumRequirement).toEqual({
      quantity: { greaterThanOrEqualToQuantity: "2" },
    });
    expect(inputs[0]?.customerGets.value).toEqual({ percentage: 0.1 });
    expect(inputs[1]?.customerGets.value).toEqual({ percentage: 0.2 });
    expect(inputs[1]?.endsAt).toBe("2026-12-31T03:00:00Z");
    expect(inputs[1]?.customerGets.items.products.productsToAdd).toHaveLength(3);
  });

  test("ids: numérico a GID, y los dos tipos de GID de un descuento son el mismo", () => {
    expect(productGid("123")).toBe("gid://shopify/Product/123");
    expect(() => productGid("abc")).toThrow();
    expect(automaticGid("gid://shopify/DiscountNode/9")).toBe(
      "gid://shopify/DiscountAutomaticNode/9",
    );
  });
});

describe("el receptor", () => {
  test("aplica una sugerencia, devuelve el id y recién después borra lo viejo", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const event = suggestionEvent({ provider_refs: ["gid://shopify/DiscountAutomaticNode/7"] });
    const response = await handleOfferRequest(signedRequest(event), {
      admin,
      secret: SECRET,
      connectionId: "cn_test",
      now: () => NOW,
    });
    expect(response.status).toBe(200);
    expect((response.body.provider_refs as string[])[0]).toMatch(
      /^gid:\/\/shopify\/DiscountAutomaticNode\/\d+$/,
    );
    expect(calls.map((call) => (call.query.includes("Delete") ? "delete" : "create"))).toEqual([
      "create",
      "delete",
    ]);
    expect(calls[1]?.variables).toEqual({ id: "gid://shopify/DiscountAutomaticNode/7" });
  });

  test("un combo progresivo crea un descuento por tramo", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const response = await handleOfferRequest(signedRequest(bundleEvent()), {
      admin,
      secret: SECRET,
      connectionId: "cn_test",
      now: () => NOW,
    });
    expect(response.status).toBe(200);
    expect(response.body.provider_refs as string[]).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  test("si falla un tramo, deshace lo creado y contesta el motivo", async () => {
    const { admin, calls } = fakeAdmin((call, index) => {
      if (call.query.includes("discountAutomaticBasicCreate") && index === 1) {
        return {
          discountAutomaticBasicCreate: {
            automaticDiscountNode: null,
            userErrors: [
              { field: ["automaticBasicDiscount"], message: "Too many", code: "MAX_APP_DISCOUNTS" },
            ],
          },
        };
      }
      return shopify(call);
    });
    const response = await handleOfferRequest(signedRequest(bundleEvent()), {
      admin,
      secret: SECRET,
      connectionId: "cn_test",
      now: () => NOW,
    });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe("provider_limit");
    expect(calls.at(-1)?.query).toContain("discountAutomaticDelete");
  });

  test("sin el permiso write_discounts contesta provider_scope_missing", async () => {
    const { admin } = fakeAdmin(() => {
      throw new Error(
        "GraphQL: Access denied for discountAutomaticBxgyCreate field. Required access: `write_discounts` access scope.",
      );
    });
    const response = await handleOfferRequest(signedRequest(suggestionEvent()), {
      admin,
      secret: SECRET,
      connectionId: "cn_test",
      now: () => NOW,
    });
    expect(response).toEqual({
      status: 403,
      body: {
        code: "provider_scope_missing",
        detail: "La app de Shopify no tiene el permiso write_discounts.",
      },
    });
  });

  test("un producto que no existe es product_not_found", async () => {
    const { admin } = fakeAdmin(() => ({
      discountAutomaticBxgyCreate: {
        automaticDiscountNode: null,
        userErrors: [
          {
            field: ["automaticBxgyDiscount", "customerGets", "items", "products", "productsToAdd"],
            message: "Product does not exist",
            code: "INVALID",
          },
        ],
      },
    }));
    const response = await handleOfferRequest(signedRequest(suggestionEvent()), {
      admin,
      secret: SECRET,
      connectionId: "cn_test",
      now: () => NOW,
    });
    expect(response.status).toBe(422);
    expect(response.body.code).toBe("product_not_found");
  });

  test("una baja borra los ids y contesta sin ids", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const event = suggestionEvent({
      event: "offer_discount.remove",
      discount: undefined,
      provider_refs: ["gid://shopify/DiscountAutomaticNode/7"],
    });
    const response = await handleOfferRequest(signedRequest(event), {
      admin,
      secret: SECRET,
      connectionId: "cn_test",
      now: () => NOW,
    });
    expect(response).toEqual({ status: 200, body: { provider_refs: [] } });
    expect(calls).toHaveLength(1);
  });

  test("rechaza la firma mala, el método, otra conexión y un aviso mal formado sin tocar Shopify", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const deps = { admin, secret: SECRET, connectionId: "cn_test", now: () => NOW };
    expect(
      (await handleOfferRequest(signedRequest(suggestionEvent(), "x".repeat(40)), deps)).status,
    ).toBe(401);
    expect(
      (await handleOfferRequest(signedRequest(suggestionEvent(), SECRET, nowSeconds - 3600), deps))
        .status,
    ).toBe(401);
    expect(
      (await handleOfferRequest({ ...signedRequest(suggestionEvent()), method: "GET" }, deps))
        .status,
    ).toBe(405);
    expect(
      (
        await handleOfferRequest(
          signedRequest(suggestionEvent({ connection_id: "cn_other" })),
          deps,
        )
      ).status,
    ).toBe(400);
    expect(
      (await handleOfferRequest(signedRequest({ event: "offer_discount.upsert" }), deps)).status,
    ).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("la red de cada hora", () => {
  function fakeCrossup(wanted: unknown[]) {
    const reports: Array<{ path: string; body: unknown }> = [];
    const fetchImpl = async (input: string, init?: RequestInit) => {
      if (init?.method === "GET")
        return new Response(JSON.stringify({ offer_discounts: wanted }), { status: 200 });
      reports.push({
        path: input.replace(/^.*\/connections\/cn_test/, ""),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(null, { status: 204 });
    };
    return { fetchImpl, reports };
  }

  test("repone lo que falta, termina las bajas y borra los huérfanos viejos", async () => {
    const wanted = [
      {
        offer_kind: "suggestion",
        offer_id: "s1",
        title: "Tapa",
        discount: suggestionEvent().discount,
        state: "synced",
        provider_refs: ["gid://shopify/DiscountAutomaticNode/1"],
      },
      {
        offer_kind: "bundle",
        offer_id: "b1",
        title: "Combo",
        discount: bundleEvent().discount,
        state: "synced",
        provider_refs: [
          "gid://shopify/DiscountAutomaticNode/2",
          "gid://shopify/DiscountAutomaticNode/3",
        ],
      },
      {
        offer_kind: "bundle",
        offer_id: "b2",
        title: "Viejo",
        discount: bundleEvent().discount,
        state: "removing",
        provider_refs: ["gid://shopify/DiscountAutomaticNode/4"],
      },
      {
        offer_kind: "suggestion",
        offer_id: "s2",
        title: "Fallida",
        discount: suggestionEvent().discount,
        state: "failed",
        provider_refs: [],
      },
    ];
    const { fetchImpl, reports } = fakeCrossup(wanted);
    const { admin, calls } = fakeAdmin((call) => {
      if (call.query.includes("nodes(ids")) {
        const ids = call.variables.ids as string[];
        // La 1 la borraron a mano; la 2 y la 3 siguen.
        return { nodes: ids.map((id) => (id.endsWith("/1") ? null : { id })) };
      }
      if (call.query.includes("discountNodes")) {
        return {
          discountNodes: {
            nodes: [
              {
                id: "gid://shopify/DiscountNode/2",
                discount: { createdAt: "2026-11-01T00:00:00Z" },
              },
              {
                id: "gid://shopify/DiscountNode/3",
                discount: { createdAt: "2026-11-01T00:00:00Z" },
              },
              {
                id: "gid://shopify/DiscountNode/50",
                discount: { createdAt: "2026-11-01T00:00:00Z" },
              },
              {
                id: "gid://shopify/DiscountNode/51",
                discount: { createdAt: "2026-12-01T20:58:00Z" },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }
      return shopify(call);
    });

    const summary = await reconcileOfferDiscounts({
      admin,
      crossup: {
        baseUrl: "https://salespilot.example.com",
        connectionId: "cn_test",
        token: "cct_test",
      },
      fetchImpl,
      now: () => NOW,
    });
    expect(summary).toEqual({ wanted: 4, restored: 1, removed: 1, orphans: 1, failed: 0 });
    expect(
      reports.map((report) => [report.path, (report.body as { state: string }).state]),
    ).toEqual([
      ["/offer-discounts/suggestion/s1/provider-refs", "synced"],
      ["/offer-discounts/bundle/b2/provider-refs", "removed"],
    ]);
    const deletedIds = calls
      .filter((call) => call.query.includes("discountAutomaticDelete"))
      .map((call) => call.variables.id);
    // La baja pendiente (4) y el huérfano viejo (50); el nuevo (51) se respeta.
    expect(deletedIds).toEqual([
      "gid://shopify/DiscountAutomaticNode/4",
      "gid://shopify/DiscountAutomaticNode/50",
    ]);
    expect(describeSummary(summary)).toContain("1 repuestos");
  });
});

describe("la configuración", () => {
  test("se prende con el secreto y la URL sale del dominio de Vercel", () => {
    expect(offersConfig({}).enabled).toBe(false);
    expect(
      offersConfig({
        CROSSUP_OFFERS_SECRET: SECRET,
        VERCEL_PROJECT_PRODUCTION_URL: "conector.vercel.app",
      }),
    ).toEqual({
      enabled: true,
      secret: SECRET,
      url: "https://conector.vercel.app/api/crossup/offers",
    });
    expect(() => offersConfig({ CROSSUP_OFFERS_SECRET: "corto" })).toThrow();
    expect(() =>
      offersConfig({
        CROSSUP_OFFERS_SECRET: SECRET,
        CROSSUP_OFFERS_URL: "http://conector.example.com/x",
      }),
    ).toThrow();
  });
});
