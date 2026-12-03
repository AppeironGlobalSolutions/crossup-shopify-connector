import { describe, expect, test } from "bun:test";
import { offersConfig } from "../src/config";
import { type OfferDiscountEvent, parseEvent, sign, verifySignature } from "../src/offers/protocol";
import { handleOfferRequest } from "../src/offers/receive";
import { describeSummary, reconcileOfferDiscounts } from "../src/offers/reconcile";
import {
  automaticGid,
  basicInputs,
  bxgyInput,
  codeBasicInput,
  codeGid,
  codeVolumeInput,
  newOfferCode,
  productGid,
  tierFor,
} from "../src/offers/shopify";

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

function createdCode(field: "discountCodeBxgyCreate" | "discountCodeBasicCreate") {
  nextId++;
  return {
    [field]: {
      codeDiscountNode: { id: `gid://shopify/DiscountCodeNode/${nextId}` },
      userErrors: [],
    },
  };
}

const scopes = (handles: string[]) => ({
  currentAppInstallation: { accessScopes: handles.map((handle) => ({ handle })) },
});

function shopify(call: Call) {
  if (call.query.includes("discountAutomaticBxgyCreate"))
    return created("discountAutomaticBxgyCreate");
  if (call.query.includes("discountAutomaticBasicCreate"))
    return created("discountAutomaticBasicCreate");
  if (call.query.includes("discountAutomaticDelete")) return deleted;
  if (call.query.includes("discountCodeBxgyCreate")) return createdCode("discountCodeBxgyCreate");
  if (call.query.includes("discountCodeBasicCreate")) return createdCode("discountCodeBasicCreate");
  if (call.query.includes("discountCodeDelete"))
    return { discountCodeDelete: { deletedCodeDiscountId: "x", userErrors: [] } };
  if (call.query.includes("currentAppInstallation"))
    return scopes(["read_products", "write_discounts"]);
  if (call.query.includes("nodes(ids")) {
    return { nodes: (call.variables.ids as string[]).map((id) => ({ id })) };
  }
  if (call.query.includes("discountNodes")) {
    return { discountNodes: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
  }
  throw new Error(`consulta inesperada: ${call.query.slice(0, 40)}`);
}

/** Lo que devuelve la búsqueda de descuentos de Shopify. */
function discountNodes(
  nodes: Array<{ id: string; type: string; tags: string[]; createdAt?: string; endsAt?: string }>,
) {
  return {
    discountNodes: {
      nodes: nodes.map((node) => ({
        id: node.id,
        discount: {
          __typename: node.type,
          tags: node.tags,
          createdAt: node.createdAt,
          ...(node.endsAt === undefined ? {} : { endsAt: node.endsAt }),
        },
      })),
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  };
}

const automaticDeps = { secret: SECRET, connectionId: "cn_test", mode: "automatic" as const };
const codeDeps = { secret: SECRET, connectionId: "cn_test", mode: "code" as const };

function codeEvent(overrides: Partial<OfferDiscountEvent> = {}): OfferDiscountEvent {
  return {
    ...bundleEvent(),
    event: "offer_discount.code",
    code_request: { quantity: 3, expires_at: "2026-12-02T03:00:00Z" },
    ...overrides,
  };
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

describe("el receptor en modo automatic", () => {
  test("aplica una sugerencia, devuelve el id y recién después borra lo viejo", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const event = suggestionEvent({ provider_refs: ["gid://shopify/DiscountAutomaticNode/7"] });
    const response = await handleOfferRequest(signedRequest(event), {
      admin,
      ...automaticDeps,
      now: () => NOW,
    });
    expect(response.status).toBe(200);
    expect(response.body.mode).toBe("automatic");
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
      ...automaticDeps,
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
      ...automaticDeps,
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
      ...automaticDeps,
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
      ...automaticDeps,
      now: () => NOW,
    });
    expect(response.status).toBe(422);
    expect(response.body.code).toBe("product_not_found");
  });

  test("una baja borra los ids, busca los códigos de la oferta y contesta sin ids", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const event = suggestionEvent({
      event: "offer_discount.remove",
      discount: undefined,
      provider_refs: ["gid://shopify/DiscountAutomaticNode/7"],
    });
    const response = await handleOfferRequest(signedRequest(event), {
      admin,
      ...automaticDeps,
      now: () => NOW,
    });
    expect(response).toEqual({ status: 200, body: { provider_refs: [] } });
    expect(calls.map((call) => call.variables)).toEqual([
      { id: "gid://shopify/DiscountAutomaticNode/7" },
      { cursor: null, query: "tag:crossup-offer-suggestion-6b0f59d13c554b9850527b8d" },
    ]);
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

  test("en modo automatic repone lo que falta, termina las bajas y borra los huérfanos viejos", async () => {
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
      if (call.query.includes("discountNodes") && call.variables.query === "tag:crossup") {
        const automatic = (id: number, createdAt: string) => ({
          id: `gid://shopify/DiscountNode/${id}`,
          type: "DiscountAutomaticBasic",
          tags: ["crossup", `crossup-offer-bundle-x${id}`],
          createdAt,
        });
        return discountNodes([
          automatic(2, "2026-11-01T00:00:00Z"),
          automatic(3, "2026-11-01T00:00:00Z"),
          automatic(50, "2026-11-01T00:00:00Z"),
          automatic(51, "2026-12-01T20:58:00Z"),
          // De otra app, con una etiqueta parecida: no se toca.
          {
            id: "gid://shopify/DiscountNode/60",
            type: "DiscountAutomaticBasic",
            tags: ["crossup-promo"],
            createdAt: "2026-11-01T00:00:00Z",
          },
        ]);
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
      mode: "automatic",
      fetchImpl,
      now: () => NOW,
    });
    expect(summary).toEqual({
      wanted: 4,
      restored: 1,
      switched: 0,
      removed: 1,
      orphans: 1,
      expiredCodes: 0,
      failed: 0,
    });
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

describe("el modo code (ADR 0031)", () => {
  test("el código: CU- y ocho letras que se leen sin dudar", () => {
    const codes = new Set(Array.from({ length: 200 }, () => newOfferCode()));
    for (const code of codes) expect(code).toMatch(/^CU-[A-HJ-NP-Z2-9]{8}$/);
    expect(codes.size).toBe(200);
    expect(newOfferCode(() => new Uint8Array(8))).toBe("CU-AAAAAAAA");
  });

  test("el tramo: el más alto que alcanza la cantidad, y el primero si no alcanza o no viene", () => {
    const tiers = [
      { min_quantity: 3, percentage: 20 },
      { min_quantity: 2, percentage: 10 },
    ];
    expect(tierFor(tiers, 3)?.percentage).toBe(20);
    expect(tierFor(tiers, 5)?.percentage).toBe(20);
    expect(tierFor(tiers, 2)?.percentage).toBe(10);
    expect(tierFor(tiers, 1)?.percentage).toBe(10);
    expect(tierFor(tiers)?.percentage).toBe(10);
    expect(tierFor([], 3)).toBeUndefined();
  });

  test("el aviso de código pide discount y code_request bien formados", () => {
    expect(typeof parseEvent(codeEvent())).toBe("object");
    expect(parseEvent(codeEvent({ code_request: undefined }))).toBe(
      "un code necesita su code_request",
    );
    expect(parseEvent(codeEvent({ code_request: { expires_at: "mañana" } }))).toBe(
      "code_request.expires_at mal formado",
    );
    expect(
      parseEvent(
        codeEvent({ code_request: { quantity: 1.5, expires_at: "2026-12-02T03:00:00Z" } }),
      ),
    ).toBe("code_request.quantity mal formado");
    expect(parseEvent(codeEvent({ discount: undefined }))).toBe("un code necesita su discount");
  });

  test("un código de combo: un solo uso, el tramo que alcanzó, vence antes que la oferta y lleva sus etiquetas", () => {
    // biome-ignore lint/suspicious/noExplicitAny: el input de Shopify es JSON libre y el test lo recorre.
    const input = codeBasicInput(codeEvent(), NOW, "CU-ABCDEFGH") as Record<string, any>;
    expect(input.code).toBe("CU-ABCDEFGH");
    expect(input.title).toBe("Combo parrillero · CU-ABCDEFGH");
    expect(input.usageLimit).toBe(1);
    expect(input.appliesOncePerCustomer).toBe(true);
    expect(input.tags).toEqual(["crossup-code", "crossup-offer-bundle-b1"]);
    expect(input.context).toEqual({ all: "ALL" });
    // Arranca unos minutos antes: un reloj adelantado no lo deja programado.
    expect(Date.parse(input.startsAt)).toBeLessThan(NOW.getTime());
    expect(input.endsAt).toBe("2026-12-02T03:00:00Z");
    expect(input.minimumRequirement).toEqual({ quantity: { greaterThanOrEqualToQuantity: "3" } });
    expect(input.customerGets.value).toEqual({ percentage: 0.2 });
    // Si la oferta termina antes que el código, manda la oferta.
    const ending = codeEvent();
    ending.discount = { ...ending.discount, type: "bundle", ends_at: "2026-12-01T23:00:00Z" };
    // biome-ignore lint/suspicious/noExplicitAny: idem.
    expect((codeBasicInput(ending, NOW, "CU-ABCDEFGH") as Record<string, any>).endsAt).toBe(
      "2026-12-01T23:00:00Z",
    );
  });

  test("al guardar valida sin crear nada, saca lo automático de antes y contesta en modo code", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const event = bundleEvent();
    event.provider_refs = ["gid://shopify/DiscountAutomaticNode/7"];
    const response = await handleOfferRequest(signedRequest(event), {
      admin,
      ...codeDeps,
      now: () => NOW,
    });
    expect(response).toEqual({ status: 200, body: { provider_refs: [], mode: "code" } });
    expect(calls.some((call) => /Create\(/.test(call.query))).toBe(false);
    expect(
      calls.map(
        (call) =>
          call.query.match(/(currentAppInstallation|nodes\(ids|discountAutomaticDelete)/)?.[1],
      ),
    ).toEqual(["currentAppInstallation", "nodes(ids", "discountAutomaticDelete"]);
    expect(calls[1]?.variables).toEqual({
      ids: ["gid://shopify/Product/1", "gid://shopify/Product/2", "gid://shopify/Product/3"],
    });
  });

  test("al guardar sin write_discounts, o con un producto que no existe, contesta el motivo y no borra nada", async () => {
    const noScope = fakeAdmin((call) =>
      call.query.includes("currentAppInstallation") ? scopes(["read_products"]) : shopify(call),
    );
    const missingProduct = fakeAdmin((call) =>
      call.query.includes("nodes(ids")
        ? {
            nodes: (call.variables.ids as string[]).map((id) =>
              id.endsWith("/2") ? null : { id },
            ),
          }
        : shopify(call),
    );
    const event = bundleEvent();
    event.provider_refs = ["gid://shopify/DiscountAutomaticNode/7"];
    const first = await handleOfferRequest(signedRequest(event), {
      admin: noScope.admin,
      ...codeDeps,
      now: () => NOW,
    });
    expect(first.status).toBe(403);
    expect(first.body.code).toBe("provider_scope_missing");
    const second = await handleOfferRequest(signedRequest(event), {
      admin: missingProduct.admin,
      ...codeDeps,
      now: () => NOW,
    });
    expect(second.status).toBe(422);
    expect(second.body.code).toBe("product_not_found");
    for (const { calls } of [noScope, missingProduct]) {
      expect(calls.some((call) => call.query.includes("Delete"))).toBe(false);
    }
  });

  test("al canjear un combo crea el código del carrito y contesta código e id", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const response = await handleOfferRequest(signedRequest(codeEvent()), {
      admin,
      ...codeDeps,
      now: () => NOW,
    });
    expect(response.status).toBe(200);
    expect(response.body.mode).toBe("code");
    expect(response.body.code).toMatch(/^CU-[A-HJ-NP-Z2-9]{8}$/);
    expect(response.body.provider_refs as string[]).toHaveLength(1);
    expect((response.body.provider_refs as string[])[0]).toMatch(
      /^gid:\/\/shopify\/DiscountCodeNode\/\d+$/,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toContain("discountCodeBasicCreate");
    // biome-ignore lint/suspicious/noExplicitAny: el input de Shopify es JSON libre y el test lo recorre.
    const input = calls[0]?.variables.input as Record<string, any>;
    expect(input.code).toBe(response.body.code);
    expect(input.usageLimit).toBe(1);
  });

  test("al canjear una sugerencia crea un «comprá X y llevate Y» con código", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const event = suggestionEvent({
      event: "offer_discount.code",
      code_request: { expires_at: "2026-12-02T03:00:00Z" },
    });
    const response = await handleOfferRequest(signedRequest(event), {
      admin,
      ...codeDeps,
      now: () => NOW,
    });
    expect(response.status).toBe(200);
    expect(calls[0]?.query).toContain("discountCodeBxgyCreate");
    // biome-ignore lint/suspicious/noExplicitAny: idem.
    const input = calls[0]?.variables.input as Record<string, any>;
    expect(input.tags).toEqual([
      "crossup-code",
      "crossup-offer-suggestion-6b0f59d13c554b9850527b8d",
    ]);
    expect(input.customerBuys.items.products.productsToAdd).toEqual(["gid://shopify/Product/111"]);
  });

  test("si el código ya existe en la tienda, prueba con otro", async () => {
    const { admin, calls } = fakeAdmin((call, index) => {
      if (index === 0) {
        return {
          discountCodeBasicCreate: {
            codeDiscountNode: null,
            userErrors: [
              {
                field: ["basicCodeDiscount", "code"],
                message: "Code must be unique. Please try a different code.",
                code: "TAKEN",
              },
            ],
          },
        };
      }
      return shopify(call);
    });
    const response = await handleOfferRequest(signedRequest(codeEvent()), {
      admin,
      ...codeDeps,
      now: () => NOW,
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.variables.input).not.toEqual(calls[1]?.variables.input);
  });

  test("un código vencido o un conector en modo automatic no crean nada", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const expired = await handleOfferRequest(
      signedRequest(
        codeEvent({ code_request: { quantity: 2, expires_at: "2026-12-01T20:00:00Z" } }),
      ),
      { admin, ...codeDeps, now: () => NOW },
    );
    expect(expired.status).toBe(400);
    const automatic = await handleOfferRequest(signedRequest(codeEvent()), {
      admin,
      ...automaticDeps,
      now: () => NOW,
    });
    expect(automatic.status).toBe(422);
    expect(automatic.body.code).toBe("unsupported_discount");
    expect(calls).toHaveLength(0);
  });

  test("la baja borra sólo los códigos de esa oferta, con la etiqueta exacta", async () => {
    const { admin, calls } = fakeAdmin((call) => {
      if (call.query.includes("discountNodes")) {
        return discountNodes([
          {
            id: "gid://shopify/DiscountNode/80",
            type: "DiscountCodeBasic",
            tags: ["crossup-code", "crossup-offer-bundle-b1"],
          },
          // La búsqueda puede traer de más: otra oferta y un automático.
          {
            id: "gid://shopify/DiscountNode/81",
            type: "DiscountCodeBasic",
            tags: ["crossup-code", "crossup-offer-bundle-b10"],
          },
          {
            id: "gid://shopify/DiscountNode/82",
            type: "DiscountAutomaticBasic",
            tags: ["crossup", "crossup-offer-bundle-b1"],
          },
        ]);
      }
      return shopify(call);
    });
    const event = bundleEvent();
    event.event = "offer_discount.remove";
    event.discount = undefined;
    const response = await handleOfferRequest(signedRequest(event), {
      admin,
      ...codeDeps,
      now: () => NOW,
    });
    expect(response).toEqual({ status: 200, body: { provider_refs: [] } });
    const codeDeletes = calls
      .filter((call) => call.query.includes("discountCodeDelete"))
      .map((call) => call.variables.id);
    expect(codeDeletes).toEqual(["gid://shopify/DiscountCodeNode/80"]);
    expect(calls.some((call) => call.query.includes("discountAutomaticDelete"))).toBe(false);
  });

  test("la red no repone automáticos: pasa a código los de antes, borra huérfanos y códigos vencidos", async () => {
    const wanted = [
      {
        offer_kind: "bundle",
        offer_id: "b1",
        title: "Combo en código",
        discount: bundleEvent().discount,
        state: "synced",
        mode: "code",
        provider_refs: [],
      },
      {
        offer_kind: "suggestion",
        offer_id: "s1",
        title: "Automático de antes",
        discount: suggestionEvent().discount,
        state: "synced",
        mode: "automatic",
        provider_refs: ["gid://shopify/DiscountAutomaticNode/1"],
      },
    ];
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
    const { admin, calls } = fakeAdmin((call) => {
      if (call.query.includes("discountNodes") && call.variables.query === "tag:crossup") {
        return discountNodes([
          {
            id: "gid://shopify/DiscountNode/1",
            type: "DiscountAutomaticBxgy",
            tags: ["crossup", "crossup-offer-suggestion-s1"],
            createdAt: "2026-11-01T00:00:00Z",
          },
          {
            id: "gid://shopify/DiscountNode/9",
            type: "DiscountAutomaticBasic",
            tags: ["crossup", "crossup-offer-bundle-b9"],
            createdAt: "2026-11-01T00:00:00Z",
          },
        ]);
      }
      if (call.query.includes("discountNodes") && call.variables.query === "tag:crossup-code") {
        return discountNodes([
          {
            id: "gid://shopify/DiscountNode/70",
            type: "DiscountCodeBasic",
            tags: ["crossup-code", "crossup-offer-bundle-b1"],
            createdAt: "2026-12-01T10:00:00Z",
            endsAt: "2026-12-01T16:00:00Z",
          },
          {
            id: "gid://shopify/DiscountNode/71",
            type: "DiscountCodeBasic",
            tags: ["crossup-code", "crossup-offer-bundle-b1"],
            createdAt: "2026-12-01T20:00:00Z",
            endsAt: "2026-12-02T02:00:00Z",
          },
        ]);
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
      mode: "code",
      fetchImpl,
      now: () => NOW,
    });
    expect(summary).toEqual({
      wanted: 2,
      restored: 0,
      switched: 1,
      removed: 0,
      orphans: 2,
      expiredCodes: 1,
      failed: 0,
    });
    expect(reports).toEqual([
      {
        path: "/offer-discounts/suggestion/s1/provider-refs",
        body: { state: "synced", mode: "code", provider_refs: [] },
      },
    ]);
    expect(
      calls.some((call) =>
        /discountAutomatic(Basic|Bxgy)Create|discountCode(Basic|Bxgy)Create/.test(call.query),
      ),
    ).toBe(false);
    expect(
      calls
        .filter((call) => call.query.includes("discountCodeDelete"))
        .map((call) => call.variables.id),
    ).toEqual(["gid://shopify/DiscountCodeNode/70"]);
    expect(codeGid("gid://shopify/DiscountNode/70")).toBe("gid://shopify/DiscountCodeNode/70");
    expect(describeSummary(summary)).toContain("1 pasados a código");
  });
});

describe("el volumen (ADR 0032)", () => {
  function volumeEvent(overrides: Partial<OfferDiscountEvent> = {}): OfferDiscountEvent {
    return suggestionEvent({
      offer: { kind: "volume", id: "6b0f00000000000000000abc", title: "Llevá más, pagá menos" },
      discount: {
        type: "volume",
        product_ids: ["555"],
        tiers: [
          { min_quantity: 3, pay_quantity: 2 },
          { min_quantity: 2, percentage: 10 },
        ],
      },
      ...overrides,
    });
  }
  function volumeCode(quantity: number, product = "555"): OfferDiscountEvent {
    return volumeEvent({
      event: "offer_discount.code",
      code_request: { quantity, expires_at: "2026-12-02T03:00:00Z", product_id: product },
    });
  }

  test("un código de volumen pide el producto del pack", () => {
    const withoutProduct = volumeEvent({
      event: "offer_discount.code",
      code_request: { quantity: 2, expires_at: "2026-12-02T03:00:00Z" },
    });
    expect(parseEvent(withoutProduct)).toBe("un code de volumen necesita code_request.product_id");
    expect(typeof parseEvent(volumeCode(2))).toBe("object");
  });

  test("un pack con porcentaje es un «monto en productos» sobre ese producto desde N unidades", () => {
    const { mutation, input } = codeVolumeInput(volumeCode(2), NOW, "CU-ABCDEFGH");
    expect(mutation).toBe("basic");
    // biome-ignore lint/suspicious/noExplicitAny: el input de Shopify es JSON libre y el test lo recorre.
    const basic = input as Record<string, any>;
    expect(basic.usageLimit).toBe(1);
    expect(basic.tags).toEqual(["crossup-code", "crossup-offer-volume-6b0f00000000000000000abc"]);
    expect(basic.minimumRequirement).toEqual({ quantity: { greaterThanOrEqualToQuantity: "2" } });
    expect(basic.customerGets).toEqual({
      value: { percentage: 0.1 },
      items: { products: { productsToAdd: ["gid://shopify/Product/555"] } },
    });
  });

  test("un «llevá 3, pagá 2» es un «comprá 2, llevate 1 gratis» del mismo producto, una vez por pedido", () => {
    const { mutation, input } = codeVolumeInput(volumeCode(3), NOW, "CU-ABCDEFGH");
    expect(mutation).toBe("bxgy");
    // biome-ignore lint/suspicious/noExplicitAny: idem.
    const bxgy = input as Record<string, any>;
    const items = { products: { productsToAdd: ["gid://shopify/Product/555"] } };
    expect(bxgy.usesPerOrderLimit).toBe(1);
    expect(bxgy.customerBuys).toEqual({ value: { quantity: "2" }, items });
    expect(bxgy.customerGets).toEqual({
      value: { discountOnQuantity: { quantity: "1", effect: { percentage: 1 } } },
      items,
    });
  });

  test("un pack que la campaña no tiene, o un producto de afuera, no crean nada", () => {
    expect(() => codeVolumeInput(volumeCode(5), NOW, "CU-ABCDEFGH")).toThrow();
    expect(() => codeVolumeInput(volumeCode(2, "999"), NOW, "CU-ABCDEFGH")).toThrow();
  });

  test("al guardar valida en modo code aunque el conector esté en automatic", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const response = await handleOfferRequest(signedRequest(volumeEvent()), {
      admin,
      ...automaticDeps,
      now: () => NOW,
    });
    expect(response).toEqual({ status: 200, body: { provider_refs: [], mode: "code" } });
    expect(calls.some((call) => /Create\(/.test(call.query))).toBe(false);
    expect(calls[1]?.variables).toEqual({ ids: ["gid://shopify/Product/555"] });
  });

  test("al guardar, un pack sin descuento o que paga todas sus unidades no tiene forma", async () => {
    for (const tiers of [
      [{ min_quantity: 3 }],
      [{ min_quantity: 3, pay_quantity: 3 }],
      [{ min_quantity: 1, percentage: 10 }],
    ]) {
      const { admin } = fakeAdmin(shopify);
      const event = volumeEvent();
      event.discount = { type: "volume", product_ids: ["555"], tiers };
      const response = await handleOfferRequest(signedRequest(event), {
        admin,
        ...codeDeps,
        now: () => NOW,
      });
      expect(response.status).toBe(422);
      expect(response.body.code).toBe("unsupported_discount");
    }
  });

  test("al canjear un pack crea su código y contesta código e id", async () => {
    const { admin, calls } = fakeAdmin(shopify);
    const response = await handleOfferRequest(signedRequest(volumeCode(3)), {
      admin,
      ...codeDeps,
      now: () => NOW,
    });
    expect(response.status).toBe(200);
    expect(response.body.code).toMatch(/^CU-[A-HJ-NP-Z2-9]{8}$/);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toContain("discountCodeBxgyCreate");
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
      mode: "code",
      secret: SECRET,
      url: "https://conector.vercel.app/api/crossup/offers",
    });
    expect(
      offersConfig({ CROSSUP_OFFERS_SECRET: SECRET, CROSSUP_OFFERS_MODE: "Automatic" }).mode,
    ).toBe("automatic");
    expect(() =>
      offersConfig({ CROSSUP_OFFERS_SECRET: SECRET, CROSSUP_OFFERS_MODE: "a veces" }),
    ).toThrow();
    expect(() => offersConfig({ CROSSUP_OFFERS_SECRET: "corto" })).toThrow();
    expect(() =>
      offersConfig({
        CROSSUP_OFFERS_SECRET: SECRET,
        CROSSUP_OFFERS_URL: "http://conector.example.com/x",
      }),
    ).toThrow();
  });
});
