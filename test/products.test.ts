import { describe, expect, test } from "bun:test";
import { offersConfig } from "../src/config";
import {
  archiveOfferProducts,
  collectionTarget,
  forgetOnlineStorePublication,
  isOfferProductSku,
  productFingerprint,
  productSetInput,
  storeHostedImage,
  UNSPLIT_ORDER_TAG,
} from "../src/offers/products";
import { type OfferProductEvent, parseProductEvent, sign } from "../src/offers/protocol";
import { handleOfferRequest } from "../src/offers/receive";
import { describeProductSummary, reconcileOfferProducts } from "../src/offers/reconcile-products";
import type { ProductNode } from "../src/shopify/types";
import { isOfferProductNode } from "../src/sync";

const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-11T15:00:00Z");
const nowSeconds = Math.floor(NOW.getTime() / 1000);
const encoder = new TextEncoder();
const OFFER_ID = "6b0f59d13c554b9850527b8d";
const SKU = `CROSSUP-${OFFER_ID}`;

function productEvent(overrides: Partial<OfferProductEvent> = {}): OfferProductEvent {
  return {
    event: "offer_product.upsert",
    delivery_id: "odl_1",
    connection_id: "cn_test",
    offer: { kind: "bundle", id: OFFER_ID, title: "Combo Cocina" },
    product: {
      sku: SKU,
      title: "Combo Cocina",
      collection_id: "661188182325",
      members: [
        { product_id: "111", variant_id: "1111", quantity: 1 },
        { product_id: "222", variant_id: "2222", quantity: 1 },
      ],
      images: ["https://cdn.example.com/combo.png"],
      price: 112,
      compare_at_price: 140,
      currency: "ARS",
      visible: true,
    },
    provider_refs: [],
    sent_at: NOW.toISOString(),
    ...overrides,
  };
}

interface Call {
  query: string;
  variables: Record<string, unknown>;
}

/** Hace de Shopify: anota cada consulta y contesta lo que el test prepara. */
function fakeAdmin(reply: (call: Call) => unknown) {
  const calls: Call[] = [];
  return {
    calls,
    admin: {
      async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
        const call = { query, variables };
        calls.push(call);
        return reply(call) as T;
      },
    },
  };
}

const manualCollection = {
  collection: { id: "gid://shopify/Collection/661188182325", ruleSet: null },
};
const noProductBySku = { productVariants: { nodes: [] } };
const publications = {
  publications: {
    nodes: [
      { id: "gid://shopify/Publication/1", name: "Point of Sale" },
      { id: "gid://shopify/Publication/2", name: "Online Store" },
    ],
  },
};
const saved = {
  productSet: {
    product: {
      id: "gid://shopify/Product/9100000000001",
      status: "ACTIVE",
      variants: { nodes: [{ id: "gid://shopify/ProductVariant/4800000000001", sku: SKU }] },
    },
    userErrors: [],
  },
};

/** Shopify con una colección manual y sin el producto todavía. */
function shopify(call: Call, overrides: Record<string, unknown> = {}) {
  for (const [needle, answer] of Object.entries(overrides))
    if (call.query.includes(needle)) return answer;
  if (call.query.includes("CrossupOfferProductBySku")) return noProductBySku;
  if (call.query.includes("CrossupOfferProduct(")) return { product: null };
  if (call.query.includes("CrossupCollection")) return manualCollection;
  if (call.query.includes("CrossupProductSet")) return saved;
  if (call.query.includes("CrossupPublications")) return publications;
  if (call.query.includes("CrossupPublish")) return { publishablePublish: { userErrors: [] } };
  if (call.query.includes("CrossupProductArchive")) {
    return { productUpdate: { product: { id: "x", status: "ARCHIVED" }, userErrors: [] } };
  }
  throw new Error(`consulta inesperada: ${call.query.slice(0, 60)}`);
}

function signedRequest(event: unknown, secret = SECRET, at = nowSeconds) {
  const rawBody = encoder.encode(JSON.stringify(event));
  return { method: "POST", headers: { "x-crossup-signature": sign(secret, at, rawBody) }, rawBody };
}

const deps = { secret: SECRET, connectionId: "cn_test", mode: "code" as const, now: () => NOW };

describe("el aviso de producto (ADR 0035)", () => {
  test("pide un SKU de la oferta, una colección, precio, miembros y visible", () => {
    expect(parseProductEvent(productEvent())).not.toBeTypeOf("string");
    const remove = productEvent({ event: "offer_product.remove", product: { sku: SKU } });
    expect(parseProductEvent(remove)).not.toBeTypeOf("string");
    const broken: Array<[string, Partial<OfferProductEvent["product"]>]> = [
      ["sku de otra oferta", { sku: "CROSSUP-otro" }],
      ["sku ajeno", { sku: "REMERA-M" }],
      ["sin colección", { collection_id: "" }],
      ["sin precio", { price: 0 }],
      ["comparación menor", { compare_at_price: 100 }],
      ["un solo miembro", { members: [{ product_id: "111", quantity: 1 }] }],
      ["imagen http", { images: ["http://cdn.example.com/a.png"] }],
      ["sin visible", { visible: undefined }],
    ];
    for (const [name, product] of broken) {
      const event = productEvent();
      expect(
        parseProductEvent({ ...event, product: { ...event.product, ...product } }),
        name,
      ).toBeTypeOf("string");
    }
  });

  test("crea el producto: una variante con el SKU, el precio del combo, la colección, las etiquetas y la tienda online", async () => {
    forgetOnlineStorePublication();
    const { admin, calls } = fakeAdmin((call) => shopify(call));
    const response = await handleOfferRequest(signedRequest(productEvent()), { ...deps, admin });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      provider_refs: ["gid://shopify/Product/9100000000001"],
      product_id: "9100000000001",
      variant_id: "4800000000001",
    });
    const set = calls.find((call) => call.query.includes("CrossupProductSet"));
    expect(set?.variables.identifier).toBeUndefined();
    const input = set?.variables.input as Record<string, unknown>;
    expect(input.title).toBe("Combo Cocina");
    expect(input.status).toBe("ACTIVE");
    expect(input.tags).toEqual(["crossup", `crossup-bundle-${OFFER_ID}`]);
    expect(input.collections).toEqual(["gid://shopify/Collection/661188182325"]);
    const [variant] = input.variants as Array<Record<string, unknown>>;
    expect(variant).toMatchObject({
      sku: SKU,
      price: "112.00",
      compareAtPrice: "140.00",
      inventoryPolicy: "CONTINUE",
      inventoryItem: { tracked: false },
    });
    expect(input.files).toEqual([
      {
        originalSource: "https://cdn.example.com/combo.png",
        contentType: "IMAGE",
        alt: "Combo Cocina",
      },
    ]);
    const [metafield] = input.metafields as Array<{
      namespace: string;
      key: string;
      value: string;
    }>;
    expect(metafield?.namespace).toBe("crossup");
    expect(JSON.parse(metafield?.value ?? "{}").fingerprint).toBe(
      productFingerprint(productEvent().product),
    );
    const publish = calls.find((call) => call.query.includes("CrossupPublish("));
    expect(publish?.variables).toEqual({
      id: "gid://shopify/Product/9100000000001",
      input: [{ publicationId: "gid://shopify/Publication/2" }],
    });
  });

  test("si ya está como se pidió no lo cambia (sólo lo publica), y si cambió lo cambia sin volver a subir imágenes", async () => {
    forgetOnlineStorePublication();
    const fingerprint = productFingerprint(productEvent().product);
    const existing = (value: string, status = "ACTIVE") => ({
      product: {
        id: "gid://shopify/Product/9100000000001",
        status,
        variants: { nodes: [{ id: "gid://shopify/ProductVariant/4800000000001", sku: SKU }] },
        media: { nodes: [{ id: "gid://shopify/MediaImage/1" }] },
        metafield: { value: JSON.stringify({ fingerprint: value }) },
      },
    });
    const refs = { provider_refs: ["gid://shopify/Product/9100000000001"] };

    const same = fakeAdmin((call) =>
      shopify(call, { "CrossupOfferProduct(": existing(fingerprint) }),
    );
    const unchanged = await handleOfferRequest(signedRequest(productEvent(refs)), {
      ...deps,
      admin: same.admin,
    });
    expect(unchanged.body).toMatchObject({
      product_id: "9100000000001",
      variant_id: "4800000000001",
    });
    expect(same.calls.map((call) => call.query.match(/Crossup\w+/)?.[0])).toEqual([
      "CrossupOfferProduct",
      "CrossupPublications",
      "CrossupPublish",
    ]);

    const changed = fakeAdmin((call) =>
      shopify(call, { "CrossupOfferProduct(": existing("otra") }),
    );
    await handleOfferRequest(signedRequest(productEvent(refs)), { ...deps, admin: changed.admin });
    const set = changed.calls.find((call) => call.query.includes("CrossupProductSet"));
    expect(set?.variables.identifier).toEqual({ id: "gid://shopify/Product/9100000000001" });
    const input = set?.variables.input as Record<string, unknown>;
    expect(input.files).toBeUndefined();
    expect((input.variants as Array<Record<string, unknown>>)[0]?.id).toBe(
      "gid://shopify/ProductVariant/4800000000001",
    );

    // Archivado, aunque la huella sea la misma, se vuelve a dejar activo.
    const archived = fakeAdmin((call) =>
      shopify(call, { "CrossupOfferProduct(": existing(fingerprint, "ARCHIVED") }),
    );
    await handleOfferRequest(signedRequest(productEvent(refs)), { ...deps, admin: archived.admin });
    expect(archived.calls.some((call) => call.query.includes("CrossupProductSet"))).toBeTrue();
  });

  test("sin descuento aplicado va sin tachado, y un combo incompleto queda como borrador sin publicar", async () => {
    const event = productEvent();
    event.product.compare_at_price = undefined;
    event.product.price = 140;
    event.product.visible = false;
    const { admin, calls } = fakeAdmin((call) => shopify(call));
    await handleOfferRequest(signedRequest(event), { ...deps, admin });
    const input = calls.find((call) => call.query.includes("CrossupProductSet"))?.variables
      .input as Record<string, unknown>;
    expect(input.status).toBe("DRAFT");
    expect((input.variants as Array<Record<string, unknown>>)[0]).toMatchObject({
      price: "140.00",
      compareAtPrice: null,
    });
    expect(calls.some((call) => call.query.includes("CrossupPublish("))).toBeFalse();
  });

  test("una colección automática entra por su etiqueta, o se rechaza si no alcanza con una", async () => {
    const tagRule = (rules: unknown[], disjunctive = false) => ({
      collection: {
        id: "gid://shopify/Collection/1",
        ruleSet: { appliedDisjunctively: disjunctive, rules },
      },
    });
    const byTag = fakeAdmin(() =>
      tagRule([{ column: "TAG", relation: "EQUALS", condition: "combo" }]),
    );
    expect(await collectionTarget(byTag.admin, "1")).toEqual({ mode: "tag", tag: "combo" });
    const either = fakeAdmin(() =>
      tagRule(
        [
          { column: "TITLE", relation: "CONTAINS", condition: "Combo" },
          { column: "TAG", relation: "EQUALS", condition: "combo" },
        ],
        true,
      ),
    );
    expect(await collectionTarget(either.admin, "1")).toEqual({ mode: "tag", tag: "combo" });
    const both = fakeAdmin(() =>
      tagRule([
        { column: "TITLE", relation: "CONTAINS", condition: "Combo" },
        { column: "TAG", relation: "EQUALS", condition: "combo" },
      ]),
    );
    await expect(collectionTarget(both.admin, "1")).rejects.toMatchObject({
      code: "collection_not_manual",
    });
    const missing = fakeAdmin(() => ({ collection: null }));
    await expect(collectionTarget(missing.admin, "1")).rejects.toMatchObject({
      code: "collection_not_found",
    });

    const { admin, calls } = fakeAdmin((call) =>
      shopify(call, {
        CrossupCollection: tagRule([{ column: "TAG", relation: "EQUALS", condition: "combo" }]),
      }),
    );
    await handleOfferRequest(signedRequest(productEvent()), { ...deps, admin });
    const input = calls.find((call) => call.query.includes("CrossupProductSet"))?.variables
      .input as Record<string, unknown>;
    expect(input.tags).toEqual(["crossup", `crossup-bundle-${OFFER_ID}`, "combo"]);
    expect(input.collections).toEqual([]);

    const rejected = fakeAdmin((call) =>
      shopify(call, { CrossupCollection: { collection: null } }),
    );
    const response = await handleOfferRequest(signedRequest(productEvent()), {
      ...deps,
      admin: rejected.admin,
    });
    expect(response.status).toBe(422);
    expect(response.body.code).toBe("collection_not_found");
  });

  test("sin la tienda online entre las publicaciones, o sin permiso, contesta el motivo", async () => {
    forgetOnlineStorePublication();
    const unnamed = fakeAdmin((call) =>
      shopify(call, {
        CrossupPublications: { publications: { nodes: [{ id: "x", name: "Shop" }] } },
      }),
    );
    const response = await handleOfferRequest(signedRequest(productEvent()), {
      ...deps,
      admin: unnamed.admin,
    });
    expect(response.body.code).toBe("online_store_not_found");

    forgetOnlineStorePublication();
    const configured = fakeAdmin((call) => shopify(call));
    await handleOfferRequest(signedRequest(productEvent()), {
      ...deps,
      admin: configured.admin,
      publicationId: "gid://shopify/Publication/9",
    });
    expect(configured.calls.some((call) => call.query.includes("CrossupPublications"))).toBeFalse();
    expect(
      configured.calls.find((call) => call.query.includes("CrossupPublish("))?.variables.input,
    ).toEqual([{ publicationId: "gid://shopify/Publication/9" }]);

    const denied = fakeAdmin((call) => {
      if (call.query.includes("CrossupProductSet")) {
        throw new Error(
          "GraphQL: Access denied for productSet field. Required access: `write_products` access scope.",
        );
      }
      return shopify(call);
    });
    const scope = await handleOfferRequest(signedRequest(productEvent()), {
      ...deps,
      admin: denied.admin,
    });
    expect(scope.status).toBe(403);
    expect(scope.body.code).toBe("provider_scope_missing");
  });

  test("la baja archiva el producto y contesta sin ids; otra conexión o una firma mala no tocan Shopify", async () => {
    const { admin, calls } = fakeAdmin((call) => shopify(call));
    const remove = productEvent({
      event: "offer_product.remove",
      product: { sku: SKU },
      provider_refs: ["gid://shopify/Product/9100000000001"],
    });
    const response = await handleOfferRequest(signedRequest(remove), { ...deps, admin });
    expect(response).toEqual({ status: 200, body: { provider_refs: [] } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.variables).toEqual({
      product: { id: "gid://shopify/Product/9100000000001", status: "ARCHIVED" },
    });

    // Sin ids (el alta no contestó), la baja lo busca por el SKU.
    const bySku = fakeAdmin((call) =>
      shopify(call, {
        CrossupOfferProductBySku: {
          productVariants: {
            nodes: [
              {
                id: "gid://shopify/ProductVariant/4800000000002",
                sku: SKU,
                product: {
                  id: "gid://shopify/Product/9100000000002",
                  status: "ACTIVE",
                  variants: {
                    nodes: [{ id: "gid://shopify/ProductVariant/4800000000002", sku: SKU }],
                  },
                  media: { nodes: [] },
                  metafield: null,
                },
              },
            ],
          },
        },
      }),
    );
    const orphan = productEvent({ event: "offer_product.remove", product: { sku: SKU } });
    expect(
      await handleOfferRequest(signedRequest(orphan), { ...deps, admin: bySku.admin }),
    ).toEqual({
      status: 200,
      body: { provider_refs: [] },
    });
    expect(bySku.calls.at(-1)?.variables).toEqual({
      product: { id: "gid://shopify/Product/9100000000002", status: "ARCHIVED" },
    });

    const other = fakeAdmin((call) => shopify(call));
    expect(
      (
        await handleOfferRequest(signedRequest(productEvent({ connection_id: "cn_otra" })), {
          ...deps,
          admin: other.admin,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await handleOfferRequest(signedRequest(productEvent(), "x".repeat(40)), {
          ...deps,
          admin: other.admin,
        })
      ).status,
    ).toBe(401);
    expect(other.calls).toHaveLength(0);

    // Un producto que ya no está no es un error de la baja.
    const gone = fakeAdmin(() => ({
      productUpdate: {
        product: null,
        userErrors: [{ field: ["id"], message: "Product does not exist" }],
      },
    }));
    await expect(archiveOfferProducts(gone.admin, ["9100000000001"])).resolves.toBeUndefined();
  });
});

describe("la red de cada hora del producto (ADR 0035)", () => {
  function fakeCrossup(wanted: unknown[]) {
    const reports: Array<{ path: string; body: unknown }> = [];
    const fetchImpl = async (input: string, init?: RequestInit) => {
      if (init?.method === "GET")
        return new Response(JSON.stringify({ offer_products: wanted }), { status: 200 });
      reports.push({
        path: input.replace(/^.*\/connections\/cn_test/, ""),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(null, { status: 204 });
    };
    return { fetchImpl, reports };
  }
  const crossup = { baseUrl: "https://crossup.test", connectionId: "cn_test", token: "cct_test" };
  const wantedProduct = (
    offerId: string,
    state: string,
    refs: string[] = [],
    ids: Record<string, string> = {},
  ) => {
    const { sku: _sku, ...product } = productEvent().product;
    return {
      offer_kind: "bundle",
      offer_id: offerId,
      sku: `CROSSUP-${offerId}`,
      product,
      state,
      provider_refs: refs,
      ...ids,
    };
  };

  test("repone lo que falta, reintenta lo fallido, termina las bajas y archiva los huérfanos viejos", async () => {
    forgetOnlineStorePublication();
    const fingerprint = productFingerprint(productEvent().product);
    const { fetchImpl, reports } = fakeCrossup([
      // Aplicado y como se pidió: no se escribe ni se informa.
      wantedProduct("b1", "synced", ["gid://shopify/Product/11"], {
        product_id: "11",
        variant_id: "21",
      }),
      // Fallido: se reintenta y se informa aplicado.
      wantedProduct("b2", "failed"),
      // Baja pendiente: se archiva y se informa.
      wantedProduct("b3", "removing", ["gid://shopify/Product/13"]),
    ]);
    const { admin, calls } = fakeAdmin((call) => {
      if (call.query.includes("CrossupOfferProduct(")) {
        return {
          product: {
            id: "gid://shopify/Product/11",
            status: "ACTIVE",
            variants: { nodes: [{ id: "gid://shopify/ProductVariant/21", sku: "CROSSUP-b1" }] },
            media: { nodes: [] },
            metafield: { value: JSON.stringify({ fingerprint }) },
          },
        };
      }
      if (call.query.includes("CrossupTaggedProducts")) {
        return {
          products: {
            nodes: [
              {
                id: "gid://shopify/Product/11",
                status: "ACTIVE",
                tags: ["crossup", "crossup-bundle-b1"],
                createdAt: "2026-12-01T00:00:00Z",
              },
              {
                id: "gid://shopify/Product/99",
                status: "ACTIVE",
                tags: ["crossup", "crossup-bundle-viejo"],
                createdAt: "2026-12-01T00:00:00Z",
              },
              {
                id: "gid://shopify/Product/98",
                status: "ACTIVE",
                tags: ["crossup", "crossup-bundle-nuevo"],
                createdAt: "2026-12-11T14:59:00Z",
              },
              {
                id: "gid://shopify/Product/97",
                status: "ARCHIVED",
                tags: ["crossup", "crossup-bundle-ya"],
                createdAt: "2026-12-01T00:00:00Z",
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }
      return shopify(call);
    });

    const summary = await reconcileOfferProducts({ admin, crossup, fetchImpl, now: () => NOW });
    expect(summary).toEqual({
      wanted: 3,
      restored: 1,
      unchanged: 1,
      removed: 1,
      orphans: 1,
      failed: 0,
    });
    expect(reports).toEqual([
      {
        path: "/offer-products/bundle/b2/provider-refs",
        body: {
          state: "synced",
          provider_refs: ["gid://shopify/Product/9100000000001"],
          product_id: "9100000000001",
          variant_id: "4800000000001",
        },
      },
      {
        path: "/offer-products/bundle/b3/provider-refs",
        body: { state: "removed", provider_refs: [] },
      },
    ]);
    const archived = calls
      .filter((call) => call.query.includes("CrossupProductArchive"))
      .map((call) => (call.variables.product as { id: string }).id);
    expect(archived).toEqual(["gid://shopify/Product/13", "gid://shopify/Product/99"]);
    expect(describeProductSummary(summary)).toContain("1 huérfanos archivados");
  });

  test("un pedido que no se puede cumplir se informa como fallido y su producto no es huérfano", async () => {
    const { fetchImpl, reports } = fakeCrossup([
      wantedProduct("b4", "synced", ["gid://shopify/Product/14"], {
        product_id: "14",
        variant_id: "24",
      }),
    ]);
    const { admin, calls } = fakeAdmin((call) => {
      if (call.query.includes("CrossupCollection")) return { collection: null };
      if (call.query.includes("CrossupTaggedProducts")) {
        return {
          products: {
            nodes: [
              {
                id: "gid://shopify/Product/14",
                status: "ACTIVE",
                tags: ["crossup-bundle-b4"],
                createdAt: "2026-12-01T00:00:00Z",
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }
      return shopify(call);
    });
    const summary = await reconcileOfferProducts({ admin, crossup, fetchImpl, now: () => NOW });
    expect(summary.failed).toBe(1);
    expect(reports[0]?.body).toMatchObject({ state: "failed", provider_refs: [] });
    expect(String((reports[0]?.body as { error: string }).error)).toStartWith(
      "collection_not_found",
    );
    expect(calls.some((call) => call.query.includes("CrossupProductArchive"))).toBeFalse();
  });
});

describe("el catálogo y las órdenes (ADR 0035)", () => {
  const node = (tags: string[], sku: string | null) =>
    ({
      tags,
      variants: { nodes: [{ sku }], pageInfo: { hasNextPage: false } },
    }) as unknown as ProductNode;

  test("el producto de un combo no es catálogo: por la etiqueta o por el SKU", () => {
    expect(isOfferProductNode(node(["crossup", "crossup-bundle-b1"], null))).toBeTrue();
    expect(isOfferProductNode(node([], "CROSSUP-b1"))).toBeTrue();
    expect(isOfferProductNode(node(["crossup"], "REMERA-M"))).toBeFalse();
    expect(isOfferProductSku("CROSSUP-6b0f59d13c554b9850527b8d")).toBeTrue();
    expect(isOfferProductSku("crossup-b1")).toBeFalse();
    expect(UNSPLIT_ORDER_TAG).toBe("crossup-combo-sin-desarmar");
  });

  test("SHOPIFY_ONLINE_STORE_PUBLICATION_ID viaja con la configuración de los descuentos", () => {
    const config = offersConfig({
      CROSSUP_OFFERS_SECRET: SECRET,
      SHOPIFY_ONLINE_STORE_PUBLICATION_ID: " gid://shopify/Publication/9 ",
    });
    expect(config.publicationId).toBe("gid://shopify/Publication/9");
    expect(offersConfig({ CROSSUP_OFFERS_SECRET: SECRET }).publicationId).toBeUndefined();
  });
});

describe("las fotos del combo", () => {
  test("una foto que ya está en la tienda va sin alt: Shopify reusa el archivo y le pisaría el texto", () => {
    const event = productEvent();
    event.product.images = [
      "https://cdn.shopify.com/s/files/1/0950/8198/8405/files/olla.png?v=1",
      "https://verden.com.ar/cdn/shop/files/canasta.png",
      "https://cdn.example.com/combo.png",
    ];
    const input = productSetInput(
      event,
      { mode: "manual", gid: "gid://shopify/Collection/1" },
      undefined,
      "f",
    );
    expect(input.files).toEqual([
      {
        originalSource: "https://cdn.shopify.com/s/files/1/0950/8198/8405/files/olla.png?v=1",
        contentType: "IMAGE",
      },
      { originalSource: "https://verden.com.ar/cdn/shop/files/canasta.png", contentType: "IMAGE" },
      {
        originalSource: "https://cdn.example.com/combo.png",
        contentType: "IMAGE",
        alt: "Combo Cocina",
      },
    ]);
  });

  test("storeHostedImage reconoce el CDN de Shopify y nada más", () => {
    expect(storeHostedImage("https://cdn.shopify.com/s/files/1/x.png")).toBe(true);
    expect(storeHostedImage("https://tienda.com/cdn/shop/files/x.png")).toBe(true);
    expect(storeHostedImage("https://storage.googleapis.com/crossup/x.png")).toBe(false);
    expect(storeHostedImage("no es una url")).toBe(false);
  });
});
