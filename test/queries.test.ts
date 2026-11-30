import { describe, expect, test } from "bun:test";
import {
  COLLECTION_BY_ID,
  COLLECTIONS_PAGE,
  FORBIDDEN_FIELDS,
  INSPECT,
  ORDER_BY_ID,
  ORDER_LINES_PAGE,
  ORDERS_PAGE,
  PRODUCT_BY_ID,
  PRODUCTS_PAGE,
  SHOP_CONTEXT,
  VARIANT_BY_INVENTORY_ITEM,
  WEBHOOK_SUBSCRIPTION_CREATE,
  WEBHOOK_SUBSCRIPTION_DELETE,
  WEBHOOK_SUBSCRIPTIONS,
} from "../src/shopify/queries";
import { WEBHOOK_TOPICS } from "../src/shopify/webhooks";

const QUERIES = {
  INSPECT,
  SHOP_CONTEXT,
  PRODUCTS_PAGE,
  COLLECTIONS_PAGE,
  ORDERS_PAGE,
  ORDER_LINES_PAGE,
  PRODUCT_BY_ID,
  VARIANT_BY_INVENTORY_ITEM,
  COLLECTION_BY_ID,
  ORDER_BY_ID,
  WEBHOOK_SUBSCRIPTIONS,
  WEBHOOK_SUBSCRIPTION_CREATE,
  WEBHOOK_SUBSCRIPTION_DELETE,
};

describe("ninguna consulta pide datos de compradores", () => {
  for (const [name, query] of Object.entries(QUERIES)) {
    for (const field of FORBIDDEN_FIELDS) {
      test(`${name} no pide ${field}`, () => {
        expect(new RegExp(`\\b${field}\\b`, "i").test(query)).toBe(false);
      });
    }
  }
});

describe("los avisos de Shopify llegan cortos", () => {
  test("cada topic pide sólo ids y fechas: ningún aviso trae un documento entero", () => {
    for (const topic of WEBHOOK_TOPICS) {
      expect(topic.includeFields.length).toBeGreaterThan(0);
      for (const field of topic.includeFields) {
        expect(field).toMatch(/^(id|updated_at|inventory_item_id|location_id)$/);
      }
    }
  });

  test("la relectura de un producto trae categorías y stock, como la página de productos", () => {
    const flat = (query: string) => query.replace(/\s+/g, " ");
    for (const piece of [
      "collections(first: 20)",
      "variants(first: 30)",
      "inventoryQuantity",
      "inventoryPolicy",
    ]) {
      expect(flat(PRODUCT_BY_ID)).toContain(piece);
      expect(flat(PRODUCTS_PAGE)).toContain(piece);
    }
  });
});
