/**
 * Datos sintéticos con la forma de las respuestas de Shopify. Nada viene de la
 * tienda real.
 */
import type { CollectionNode, OrderNode, ProductNode, VariantNode } from "../src/shopify/types";

export const ctx = { language: "es", currency: "ARS", storefrontDomain: "tienda-ejemplo.com" };

export function variant(overrides: Partial<VariantNode> = {}): VariantNode {
  return {
    id: "gid://shopify/ProductVariant/44000000000001",
    title: "Default Title",
    sku: "SKU-1",
    price: "15000.00",
    compareAtPrice: null,
    availableForSale: true,
    inventoryPolicy: "DENY",
    inventoryQuantity: 4,
    selectedOptions: [{ name: "Title", value: "Default Title" }],
    inventoryItem: {
      tracked: true,
      unitCost: null,
      measurement: { weight: { value: 0, unit: "KILOGRAMS" } },
    },
    media: { nodes: [] },
    ...overrides,
  };
}

export function product(overrides: Partial<ProductNode> = {}): ProductNode {
  return {
    id: "gid://shopify/Product/10000000000001",
    title: "Bandeja de prueba",
    description: "Una bandeja.",
    handle: "bandeja-de-prueba",
    onlineStoreUrl: "https://tienda-ejemplo.com/products/bandeja-de-prueba",
    status: "ACTIVE",
    vendor: "Marca X",
    tags: ["cocina", " cocina ", "regalo"],
    updatedAt: "2026-11-17T13:58:16Z",
    collections: { nodes: [{ id: "gid://shopify/Collection/300000000001" }] },
    media: { nodes: [{ image: { url: "https://cdn.shopify.com/a.jpg", altText: "Bandeja" } }, {}] },
    variants: { pageInfo: { hasNextPage: false }, nodes: [variant()] },
    ...overrides,
  };
}

export function collection(overrides: Partial<CollectionNode> = {}): CollectionNode {
  return {
    id: "gid://shopify/Collection/300000000001",
    title: "Cocina",
    handle: "cocina",
    description: "",
    updatedAt: "2026-11-01T00:00:00Z",
    ...overrides,
  };
}

export function order(overrides: Partial<OrderNode> = {}): OrderNode {
  return {
    id: "gid://shopify/Order/6000000000001",
    name: "#1042",
    createdAt: "2026-11-10T12:00:00Z",
    updatedAt: "2026-11-10T12:05:00Z",
    cancelledAt: null,
    closedAt: null,
    currencyCode: "ARS",
    sourceName: "web",
    cartToken: "shopify-cart-token",
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "UNFULFILLED",
    discountCodes: ["BIENVENIDA"],
    customAttributes: [
      { key: "__cu_cart", value: "cu-cart-123" },
      { key: "_cu_decision", value: "dec-9" },
      { key: "dni", value: "SINTETICO-NO-DEBE-PASAR" },
      { key: "Factura A", value: "SINTETICO-NO-DEBE-PASAR" },
    ],
    subtotalPriceSet: { shopMoney: { amount: "30000.00", currencyCode: "ARS" } },
    totalPriceSet: { shopMoney: { amount: "28500.00", currencyCode: "ARS" } },
    totalDiscountsSet: { shopMoney: { amount: "1500.00", currencyCode: "ARS" } },
    lineItems: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: "gid://shopify/LineItem/16000000000001",
          name: "Bandeja de prueba",
          quantity: 2,
          sku: "SKU-1",
          product: { id: "gid://shopify/Product/10000000000001" },
          variant: { id: "gid://shopify/ProductVariant/44000000000001" },
          originalUnitPriceSet: { shopMoney: { amount: "15000.00", currencyCode: "ARS" } },
          originalTotalSet: { shopMoney: { amount: "30000.00", currencyCode: "ARS" } },
          customAttributes: [
            { key: "Grabado", value: "SINTETICO-NO-DEBE-PASAR" },
            { key: "_cu_bundle", value: "b-1" },
          ],
        },
        {
          id: "gid://shopify/LineItem/16000000000002",
          name: "Línea sin precio",
          quantity: 1,
          sku: null,
          product: null,
          variant: null,
          originalUnitPriceSet: null,
          originalTotalSet: null,
          customAttributes: [],
        },
      ],
    },
    ...overrides,
  };
}
