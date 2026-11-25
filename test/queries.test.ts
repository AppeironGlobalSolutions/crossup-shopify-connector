import { describe, expect, test } from "bun:test";
import {
  COLLECTIONS_PAGE,
  FORBIDDEN_FIELDS,
  INSPECT,
  ORDER_LINES_PAGE,
  ORDERS_PAGE,
  PRODUCTS_PAGE,
  SHOP_CONTEXT,
} from "../src/shopify/queries";

const QUERIES = {
  INSPECT,
  SHOP_CONTEXT,
  PRODUCTS_PAGE,
  COLLECTIONS_PAGE,
  ORDERS_PAGE,
  ORDER_LINES_PAGE,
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
