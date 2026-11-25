import { describe, expect, test } from "bun:test";
import { validate } from "@crossup/connector";
import { cartIdOf, orderStatuses, ownedAttributes, toOrder } from "../src/mapping/orders";
import { order } from "./fixtures";

describe("órdenes sin datos del comprador", () => {
  test("sólo pasan los atributos de CrossUp", () => {
    const mapped = toOrder(order(), { currency: "ARS" });
    const serialized = JSON.stringify(mapped);
    expect(serialized).not.toContain("SINTETICO-NO-DEBE-PASAR");
    expect(mapped?.document.custom_attributes).toEqual({
      __cu_cart: "cu-cart-123",
      _cu_decision: "dec-9",
    });
    expect(mapped?.document.lines?.[0]?.custom_attributes).toEqual({
      _cu_bundle: "b-1",
      sku: "SKU-1",
    });
  });

  test("el documento no tiene contacto, comprador ni direcciones", () => {
    const document = toOrder(order(), { currency: "ARS" })?.document ?? {};
    for (const field of ["contact", "shopper", "billing", "shipping", "payments", "fulfillments"]) {
      expect(document).not.toHaveProperty(field);
    }
  });

  test("ownedAttributes descarta cualquier clave ajena", () => {
    expect(
      ownedAttributes([
        { key: "email", value: "x" },
        { key: "cu_casi", value: "x" },
      ]),
    ).toBeUndefined();
  });
});

describe("cart_id", () => {
  test("el atributo del storefront de CrossUp gana", () => {
    expect(cartIdOf(order())).toBe("cu-cart-123");
  });
  test("sin atributo, el cartToken de Shopify", () => {
    expect(cartIdOf(order({ customAttributes: [] }))).toBe("shopify-cart-token");
  });
  test("va a external_references", () => {
    const document = toOrder(order(), { currency: "ARS" })?.document;
    expect(document?.external_references).toEqual({
      cart_id: "cu-cart-123",
      cart_token: "shopify-cart-token",
    });
  });
});

describe("estados y líneas", () => {
  test("estados normalizados en minúsculas y los de Shopify aparte", () => {
    expect(orderStatuses(order())).toEqual({
      order: "open",
      payment: "paid",
      fulfillment: "unfulfilled",
      source_order: "OPEN",
      source_payment: "PAID",
      source_fulfillment: "UNFULFILLED",
    });
    expect(orderStatuses(order({ cancelledAt: "2026-11-11T00:00:00Z" })).order).toBe("cancelled");
    expect(orderStatuses(order({ displayFinancialStatus: null })).payment).toBe("unknown");
  });

  test("una línea sin precio se descarta y se cuenta", () => {
    const mapped = toOrder(order(), { currency: "ARS" });
    expect(mapped?.document.lines).toHaveLength(1);
    expect(mapped?.skippedLines).toBe(1);
    expect(mapped?.document.lines?.[0]).toMatchObject({
      line_id: "16000000000001",
      item_external_id: "10000000000001",
      variant_external_id: "44000000000001",
      quantity: "2",
    });
  });

  test("pasa la validación local del SDK", () => {
    const mapped = toOrder(order(), { currency: "ARS" });
    expect(mapped).toBeDefined();
    if (mapped)
      expect(validate("order", mapped.document, mapped.external_id)).toEqual({ ok: true });
  });
});
