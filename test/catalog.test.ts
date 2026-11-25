import { describe, expect, test } from "bun:test";
import { validate } from "@crossup/connector";
import {
  prices,
  productPublished,
  toAvailability,
  toItem,
  toTaxonomyNode,
  toVariant,
} from "../src/mapping/catalog";
import { numericId } from "../src/mapping/ids";
import { mapCatalog } from "../src/sync";
import { collection, ctx, product, variant } from "./fixtures";

describe("ids", () => {
  test("toma la parte numérica sólo si el GID es del tipo pedido", () => {
    expect(numericId("gid://shopify/Product/10000000000001", "Product")).toBe("10000000000001");
    expect(numericId("gid://shopify/ProductVariant/1", "Product")).toBe("");
    expect(numericId("gid://shopify/Product/0123", "Product")).toBe("");
    expect(numericId("cualquier cosa", "Product")).toBe("");
    expect(numericId(null, "Product")).toBe("");
  });
});

describe("precios", () => {
  test("compareAtPrice mayor al precio: lista + promocional", () => {
    expect(prices("12000.00", "15000.00", "ARS")).toEqual({
      price: { amount: "15000.00", currency: "ARS" },
      promotional_price: { amount: "12000.00", currency: "ARS" },
    });
  });
  test("compareAtPrice menor o igual: se ignora", () => {
    expect(prices("15000.00", "15000.00", "ARS")).toEqual({
      price: { amount: "15000.00", currency: "ARS" },
    });
    expect(prices("15000.00", "9000.00", "ARS")).toEqual({
      price: { amount: "15000.00", currency: "ARS" },
    });
  });
});

describe("publicado", () => {
  test("ACTIVE y en la tienda online", () => {
    expect(
      productPublished({
        status: "ACTIVE",
        onlineStoreUrl: "https://tienda-ejemplo.com/products/x",
      }),
    ).toBe(true);
    expect(productPublished({ status: "ACTIVE", onlineStoreUrl: null })).toBe(false);
    expect(
      productPublished({
        status: "DRAFT",
        onlineStoreUrl: "https://tienda-ejemplo.com/products/x",
      }),
    ).toBe(false);
    expect(productPublished({ status: null, onlineStoreUrl: null })).toBeUndefined();
  });
});

describe("disponibilidad", () => {
  test("sin seguimiento es stock infinito", () => {
    const doc = toAvailability(
      variant({ inventoryItem: { tracked: false, unitCost: null, measurement: null } }),
      "1",
    ).document;
    expect(doc.stock_mode).toBe("unlimited");
    expect(doc.sellability).toBe("sellable");
  });
  test("CONTINUE vende aunque no haya stock", () => {
    const doc = toAvailability(
      variant({ inventoryPolicy: "CONTINUE", inventoryQuantity: -1 }),
      "1",
    ).document;
    expect(doc).toMatchObject({ stock_mode: "tracked", quantity: "-1", sellability: "sellable" });
  });
  test("DENY sin stock no se vende", () => {
    const doc = toAvailability(variant({ inventoryQuantity: 0 }), "1").document;
    expect(doc).toMatchObject({ stock_mode: "tracked", quantity: "0", sellability: "unsellable" });
  });
  test("va bajo el id de la variante", () => {
    const mapped = toAvailability(variant(), "44000000000001");
    expect(mapped.external_id).toBe("44000000000001");
    expect(mapped.document.variant_id).toBe("44000000000001");
  });
});

describe("ítems y variantes", () => {
  test("el ítem lleva categorías, etiquetas únicas, imagen y URL", () => {
    const item = toItem(product(), ctx);
    expect(item?.external_id).toBe("10000000000001");
    expect(item?.document).toMatchObject({
      title: { es: "Bandeja de prueba" },
      published: true,
      brand: "Marca X",
      tags: ["cocina", "regalo"],
      taxonomy_ids: ["300000000001"],
      urls: { es: "https://tienda-ejemplo.com/products/bandeja-de-prueba" },
    });
    expect(item?.document.media).toEqual([
      { url: "https://cdn.shopify.com/a.jpg", alt: { es: "Bandeja" } },
    ]);
  });
  test("sin onlineStoreUrl arma la URL con el dominio público", () => {
    const item = toItem(product({ onlineStoreUrl: null }), ctx);
    expect(item?.document.urls).toEqual({
      es: "https://tienda-ejemplo.com/products/bandeja-de-prueba",
    });
    expect(item?.document.published).toBe(false);
  });
  test("la variante por defecto no lleva título ni atributos", () => {
    const mapped = toVariant(variant(), "10000000000001", ctx);
    expect(mapped?.document.title).toBeUndefined();
    expect(mapped?.document.attributes).toBeUndefined();
    expect(mapped?.document.shipping).toBeUndefined();
  });
  test("una variante con opciones las copia como atributos", () => {
    const mapped = toVariant(
      variant({ title: "Grande", selectedOptions: [{ name: "Tamaños", value: "Grande" }] }),
      "10000000000001",
      ctx,
    );
    expect(mapped?.document.attributes).toEqual([
      { name: { es: "Tamaños" }, value: { es: "Grande" } },
    ]);
  });
});

describe("validación del SDK", () => {
  test("todo lo que sale del mapeo pasa la validación local", () => {
    const mapping = mapCatalog(
      {
        collections: [collection()],
        products: [
          product(),
          product({
            id: "gid://shopify/Product/10000000000002",
            status: "DRAFT",
            variants: {
              pageInfo: { hasNextPage: false },
              nodes: [
                variant({
                  id: "gid://shopify/ProductVariant/44000000000002",
                  compareAtPrice: "20000.00",
                }),
                variant({
                  id: "gid://shopify/ProductVariant/44000000000003",
                  inventoryPolicy: "CONTINUE",
                  inventoryQuantity: -1,
                }),
              ],
            },
          }),
        ],
      },
      ctx,
    );
    expect(mapping.items).toHaveLength(2);
    expect(mapping.variants).toHaveLength(3);
    for (const node of mapping.taxonomy)
      expect(validate("taxonomy_node", node.document, node.external_id)).toEqual({ ok: true });
    for (const item of mapping.items)
      expect(validate("item", item.document, item.external_id)).toEqual({ ok: true });
    for (const v of mapping.variants)
      expect(validate("variant", v.document, v.external_id)).toEqual({ ok: true });
    for (const a of mapping.availability)
      expect(validate("availability", a.document, a.external_id)).toEqual({ ok: true });
  });
  test("una colección sin id numérico se saltea", () => {
    expect(toTaxonomyNode(collection({ id: "otra-cosa" }), ctx)).toBeUndefined();
  });
});
