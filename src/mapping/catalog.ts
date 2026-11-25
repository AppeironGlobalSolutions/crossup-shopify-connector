import type {
  AvailabilityDocument,
  ItemDocument,
  Money,
  ShippingDimensions,
  TaxonomyNodeDocument,
  VariantAttribute,
  VariantDocument,
} from "@crossup/connector";
import type { CollectionNode, ProductNode, VariantNode } from "../shopify/types";
import { numericId } from "./ids";
import {
  compareDecimals,
  decimal,
  isAbsoluteUrl,
  localized,
  mediaOf,
  money,
  text,
  uniqueTexts,
} from "./text";

/**
 * Shopify → documentos del conector custom.
 *
 * El mapeo sigue a los normalizadores de la app nativa (`packages/ingress-shopify`
 * en `develop`, tarea SH-2-22) para que pasar a la app pública no cambie los
 * datos. Diferencia: acá los ids de categoría son los de Shopify (el conector
 * custom no ve ids canónicos).
 */

export interface CatalogContext {
  language: string;
  currency: string;
  storefrontDomain: string;
}

export interface Mapped<D> {
  external_id: string;
  document: D;
  source_updated_at?: string;
}

const DEFAULT_VARIANT_TITLE = "Default Title";
const DEFAULT_OPTION_NAME = "Title";

const WEIGHT_UNITS: Record<string, string> = {
  KILOGRAMS: "kg",
  GRAMS: "g",
  POUNDS: "lb",
  OUNCES: "oz",
};

export function toTaxonomyNode(
  collection: CollectionNode,
  ctx: CatalogContext,
): Mapped<TaxonomyNodeDocument> | undefined {
  const externalId = numericId(collection.id, "Collection");
  if (!externalId) return undefined;
  const document: TaxonomyNodeDocument = {};
  const name = localized(ctx.language, text(collection.title));
  if (name) document.name = name;
  const handles = localized(ctx.language, text(collection.handle));
  if (handles) document.handles = handles;
  const description = localized(ctx.language, text(collection.description));
  if (description) document.description = description;
  return withUpdatedAt({ external_id: externalId, document }, collection.updatedAt);
}

export function toItem(
  product: ProductNode,
  ctx: CatalogContext,
): Mapped<ItemDocument> | undefined {
  const externalId = numericId(product.id, "Product");
  if (!externalId) return undefined;
  const document: ItemDocument = {};
  const title = localized(ctx.language, text(product.title));
  if (title) document.title = title;
  const description = localized(ctx.language, text(product.description));
  if (description) document.description = description;
  const handle = text(product.handle);
  const handles = localized(ctx.language, handle);
  if (handles) document.handles = handles;
  const url = productUrl(product, ctx.storefrontDomain);
  if (url) document.urls = { [ctx.language]: url };
  const media = mediaOf(ctx.language, product.media.nodes);
  if (media) document.media = media;
  const published = productPublished(product);
  if (published !== undefined) document.published = published;
  const brand = text(product.vendor);
  if (brand) document.brand = brand;
  const tags = uniqueTexts(product.tags);
  if (tags.length > 0) document.tags = tags;
  const taxonomyIds = uniqueTexts(
    product.collections.nodes.map((node) => numericId(node.id, "Collection")),
  );
  if (taxonomyIds.length > 0) document.taxonomy_ids = taxonomyIds;
  return withUpdatedAt({ external_id: externalId, document }, product.updatedAt);
}

/**
 * Publicado = estado ACTIVE y en la tienda online. `onlineStoreUrl` viene nulo
 * cuando el producto no está en el canal Online Store; se usa eso porque leer
 * publicaciones pediría otro scope.
 */
export function productPublished(
  product: Pick<ProductNode, "status" | "onlineStoreUrl">,
): boolean | undefined {
  const status = text(product.status).toUpperCase();
  if (!status) return undefined;
  if (status !== "ACTIVE") return false;
  return isAbsoluteUrl(text(product.onlineStoreUrl));
}

function productUrl(product: ProductNode, storefrontDomain: string): string | undefined {
  const url = text(product.onlineStoreUrl);
  if (isAbsoluteUrl(url)) return url;
  const handle = text(product.handle);
  const domain = text(storefrontDomain);
  if (!handle || !domain || /[/ ?#]/.test(domain)) return undefined;
  return `https://${domain}/products/${handle}`;
}

export function toVariant(
  variant: VariantNode,
  itemId: string,
  ctx: CatalogContext,
): Mapped<VariantDocument> | undefined {
  const externalId = numericId(variant.id, "ProductVariant");
  if (!externalId) return undefined;
  const document: VariantDocument = { item_id: itemId };
  const sku = text(variant.sku);
  if (sku) document.sku = sku;
  const titleText = text(variant.title);
  const title =
    titleText === DEFAULT_VARIANT_TITLE ? undefined : localized(ctx.language, titleText);
  if (title) document.title = title;
  const attributes = variantAttributes(ctx.language, variant.selectedOptions);
  if (attributes.length > 0) document.attributes = attributes;
  const { price, promotional_price } = prices(variant.price, variant.compareAtPrice, ctx.currency);
  if (price) document.price = price;
  if (promotional_price) document.promotional_price = promotional_price;
  const unitCost = variant.inventoryItem?.unitCost;
  const cost = unitCost ? money(unitCost.amount, unitCost.currencyCode || ctx.currency) : undefined;
  if (cost) document.cost = cost;
  if (typeof variant.availableForSale === "boolean") document.published = variant.availableForSale;
  const media = mediaOf(ctx.language, variant.media.nodes);
  if (media) document.media = media;
  const shipping = shippingOf(variant);
  if (shipping) document.shipping = shipping;
  return { external_id: externalId, document };
}

function variantAttributes(
  language: string,
  options: { name: string; value: string }[],
): VariantAttribute[] {
  const result: VariantAttribute[] = [];
  for (const option of options) {
    const name = text(option.name);
    const value = text(option.value);
    if (!name || !value) continue;
    if (name === DEFAULT_OPTION_NAME && value === DEFAULT_VARIANT_TITLE) continue;
    result.push({ name: { [language]: name }, value: { [language]: value } });
  }
  return result;
}

/**
 * Shopify invierte los precios: `compareAtPrice` es el de lista y `price` el
 * final. Un `compareAtPrice` menor o igual al precio no es una oferta (Shopify
 * tampoco lo tacha), así que se ignora.
 */
export function prices(
  priceText: string | null,
  compareAtText: string | null,
  currency: string,
): { price?: Money; promotional_price?: Money } {
  const final = money(priceText, currency);
  const list = money(compareAtText, currency);
  if (!final) return list ? { price: list } : {};
  if (!list || compareDecimals(list.amount, final.amount) <= 0) return { price: final };
  return { price: list, promotional_price: final };
}

function shippingOf(variant: VariantNode): ShippingDimensions | undefined {
  const weight = variant.inventoryItem?.measurement?.weight;
  if (!weight) return undefined;
  const value = decimal(weight.value);
  if (value === undefined || Number(value) <= 0) return undefined;
  const unit = WEIGHT_UNITS[text(weight.unit).toUpperCase()];
  return unit ? { weight: value, weight_unit: unit } : { weight: value };
}

/**
 * LA disponibilidad de una variante (una sola por variante):
 * - sin seguimiento de inventario es stock infinito, no desconocido;
 * - con seguimiento, la cantidad es la total de todas las ubicaciones;
 * - se puede vender si hay stock o si la política es CONTINUE (vende sin stock),
 *   aunque la cantidad sea cero o negativa;
 * - sin seguimiento declarado ni cantidad, no se sabe, y se dice.
 */
export function toAvailability(
  variant: VariantNode,
  variantId: string,
): Mapped<AvailabilityDocument> {
  const oversell = text(variant.inventoryPolicy).toUpperCase() === "CONTINUE";
  const base = { variant_id: variantId, location_metadata: "unresolved" as const };
  if (variant.inventoryItem?.tracked === false) {
    return {
      external_id: variantId,
      document: { ...base, stock_mode: "unlimited", sellability: "sellable" },
    };
  }
  if (
    typeof variant.inventoryQuantity !== "number" ||
    !Number.isFinite(variant.inventoryQuantity)
  ) {
    return {
      external_id: variantId,
      document: { ...base, stock_mode: "unknown", sellability: oversell ? "sellable" : "unknown" },
    };
  }
  const quantity = Math.trunc(variant.inventoryQuantity);
  return {
    external_id: variantId,
    document: {
      ...base,
      stock_mode: "tracked",
      quantity: String(quantity),
      sellability: quantity > 0 || oversell ? "sellable" : "unsellable",
    },
  };
}

function withUpdatedAt<D>(mapped: Mapped<D>, updatedAt: string | null): Mapped<D> {
  const value = text(updatedAt);
  return value ? { ...mapped, source_updated_at: value } : mapped;
}
