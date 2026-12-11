import { createHash } from "node:crypto";
import type { ShopifyAdmin } from "../shopify/admin";
import { asOfferError, OfferError } from "./errors";
import type { OfferProductEvent, OfferProductPayload } from "./protocol";
import { OFFER_TAG } from "./shopify";

/**
 * El combo como producto de la tienda (ADR 0035 de SalesPilot), con la Admin
 * API, en cualquier plan:
 *
 * - un producto con una sola variante, sin control de stock y que se vende
 *   aunque no haya (`CONTINUE`), con el SKU `CROSSUP-<id del combo>`;
 * - el precio y el de comparación que manda CrossUp (el del combo completo);
 * - las etiquetas `crossup` y `crossup-bundle-<id>`, y un metacampo
 *   `crossup.bundle` con los miembros y la huella de lo pedido;
 * - en la colección que eligió el merchant: si es manual, por la colección; si
 *   es automática con una regla «etiqueta igual a», con esa etiqueta;
 * - publicado en la tienda online (`write_publications`), o como borrador si
 *   el combo no se puede comprar entero.
 *
 * La baja lo archiva: puede estar en órdenes viejas. Las imágenes se suben al
 * crearlo (o si el producto no tiene ninguna): Shopify no documenta si
 * `productSet` con `files` reemplaza o duplica las que ya tiene.
 */

type Admin = Pick<ShopifyAdmin, "query">;

/** La etiqueta de un producto de combo: la usa la red para encontrar los huérfanos. */
export function bundleProductTag(offerId: string): string {
  return `crossup-bundle-${offerId}`;
}
export const BUNDLE_PRODUCT_TAG_PREFIX = "crossup-bundle-";
/** La etiqueta de una orden que se pagó con el SKU del combo, sin desarmar (ADR 0035 §9 B). */
export const UNSPLIT_ORDER_TAG = "crossup-combo-sin-desarmar";

const METAFIELD_NAMESPACE = "crossup";
const METAFIELD_KEY = "bundle";
const DEFAULT_OPTION = "Title";
const DEFAULT_VALUE = "Default Title";
const GID = /^gid:\/\/shopify\/([A-Za-z]+)\/(\d+)$/;
const NUMERIC = /^[1-9]\d{0,19}$/;

/** El GID de un recurso a partir de su id numérico, o el GID tal cual. */
export function shopifyGid(type: string, id: string): string {
  const clean = id.trim();
  if (NUMERIC.test(clean)) return `gid://shopify/${type}/${clean}`;
  const match = GID.exec(clean);
  if (match?.[1] === type) return clean;
  throw new OfferError("provider_error", `${clean} no es un id de ${type}.`);
}

/** El id numérico de un GID (el que usa el catálogo y el carrito), o "" si no es uno. */
export function numericOf(gid: string): string {
  return GID.exec(gid.trim())?.[2] ?? (NUMERIC.test(gid.trim()) ? gid.trim() : "");
}

/** La huella de lo que se pide: si no cambió, no se vuelve a escribir. */
export function productFingerprint(product: OfferProductPayload): string {
  const material = JSON.stringify({
    title: product.title ?? "",
    collection: product.collection_id ?? "",
    members: (product.members ?? []).map((member) => [
      member.product_id,
      member.variant_id ?? "",
      member.quantity,
    ]),
    images: product.images ?? [],
    price: product.price ?? 0,
    compare: product.compare_at_price ?? null,
    visible: product.visible ?? false,
  });
  return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

function money(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2);
}

// ───────────────────────── Lo que ya hay en la tienda ─────────────────────────

const PRODUCT_FIELDS = `
  id
  status
  variants(first: 1) { nodes { id sku } }
  media(first: 1) { nodes { id } }
  metafield(namespace: "${METAFIELD_NAMESPACE}", key: "${METAFIELD_KEY}") { value }
`;

export const OFFER_PRODUCT_BY_ID = /* GraphQL */ `
  query CrossupOfferProduct($id: ID!) {
    product(id: $id) { ${PRODUCT_FIELDS} }
  }
`;

export const OFFER_PRODUCT_BY_SKU = /* GraphQL */ `
  query CrossupOfferProductBySku($query: String!) {
    productVariants(first: 5, query: $query) {
      nodes { id sku product { ${PRODUCT_FIELDS} } }
    }
  }
`;

interface ProductState {
  id: string;
  status: string;
  variants: { nodes: { id: string; sku: string | null }[] };
  media: { nodes: { id: string }[] };
  metafield: { value: string } | null;
}

export interface ExistingProduct {
  gid: string;
  status: string;
  variantGid: string;
  hasMedia: boolean;
  fingerprint: string;
}

function existingFrom(state: ProductState | null | undefined): ExistingProduct | undefined {
  if (!state?.id) return undefined;
  let fingerprint = "";
  try {
    fingerprint = String(
      (JSON.parse(state.metafield?.value ?? "{}") as { fingerprint?: unknown }).fingerprint ?? "",
    );
  } catch {
    fingerprint = "";
  }
  return {
    gid: state.id,
    status: state.status,
    variantGid: state.variants.nodes[0]?.id ?? "",
    hasMedia: state.media.nodes.length > 0,
    fingerprint,
  };
}

/**
 * El producto del combo que ya existe: por los ids que conoce CrossUp o, si no
 * están (un alta cuya respuesta no llegó), por el SKU.
 */
export async function findOfferProduct(
  admin: Admin,
  refs: string[],
  sku: string,
): Promise<ExistingProduct | undefined> {
  for (const ref of refs) {
    const id = numericOf(ref);
    if (!id || (GID.exec(ref.trim())?.[1] ?? "Product") !== "Product") continue;
    const data = await admin.query<{ product: ProductState | null }>(OFFER_PRODUCT_BY_ID, {
      id: `gid://shopify/Product/${id}`,
    });
    const existing = existingFrom(data.product);
    if (existing) return existing;
  }
  const data = await admin.query<{
    productVariants: { nodes: { id: string; sku: string | null; product: ProductState | null }[] };
  }>(OFFER_PRODUCT_BY_SKU, { query: `sku:${JSON.stringify(sku)}` });
  const match = data.productVariants.nodes.find((node) => node.sku === sku && node.product);
  return existingFrom(match?.product);
}

// ───────────────────────── La colección ─────────────────────────

export const COLLECTION_RULES = /* GraphQL */ `
  query CrossupCollection($id: ID!) {
    collection(id: $id) {
      id
      ruleSet { appliedDisjunctively rules { column relation condition } }
    }
  }
`;

export type CollectionTarget = { mode: "manual"; gid: string } | { mode: "tag"; tag: string };

/**
 * Cómo se suma el producto a la colección. Una colección manual lo acepta por
 * id. Una automática sólo por sus reglas: si una regla «etiqueta igual a»
 * alcanza (es la única, o las reglas van con «o»), se le pone esa etiqueta.
 */
export async function collectionTarget(
  admin: Admin,
  collectionId: string,
): Promise<CollectionTarget> {
  const gid = shopifyGid("Collection", collectionId);
  const data = await admin.query<{
    collection: {
      id: string;
      ruleSet: {
        appliedDisjunctively: boolean;
        rules: { column: string; relation: string; condition: string }[];
      } | null;
    } | null;
  }>(COLLECTION_RULES, { id: gid });
  if (!data.collection) {
    throw new OfferError(
      "collection_not_found",
      `La colección ${collectionId} no está en la tienda.`,
    );
  }
  const rules = data.collection.ruleSet?.rules ?? [];
  if (!data.collection.ruleSet || rules.length === 0)
    return { mode: "manual", gid: data.collection.id };
  const tagRule = rules.find(
    (rule) => rule.column === "TAG" && rule.relation === "EQUALS" && rule.condition.trim(),
  );
  if (tagRule && (rules.length === 1 || data.collection.ruleSet.appliedDisjunctively)) {
    return { mode: "tag", tag: tagRule.condition.trim() };
  }
  throw new OfferError(
    "collection_not_manual",
    "La colección es automática y sus reglas no se cumplen con una etiqueta: elegí una colección manual.",
  );
}

// ───────────────────────── La tienda online ─────────────────────────

export const PUBLICATIONS = /* GraphQL */ `
  query CrossupPublications {
    publications(first: 50) { nodes { id name } }
  }
`;

export const PUBLISHABLE_PUBLISH = /* GraphQL */ `
  mutation CrossupPublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors { field message }
    }
  }
`;

const ONLINE_STORE =
  /^(online store|tienda online|tienda en l[ií]nea|loja online|loja virtual|boutique en ligne)$/i;
let cachedPublication: Promise<string> | undefined;

/** Olvida la publicación guardada (tests). */
export function forgetOnlineStorePublication(): void {
  cachedPublication = undefined;
}

/**
 * El id de la publicación de la tienda online: el de `SHOPIFY_ONLINE_STORE_PUBLICATION_ID`
 * o el de la publicación que se llama así. Se busca una vez por instancia.
 */
export function onlineStorePublication(admin: Admin, configured?: string): Promise<string> {
  if (configured?.trim()) return Promise.resolve(configured.trim());
  cachedPublication ??= admin
    .query<{ publications: { nodes: { id: string; name: string | null }[] } }>(PUBLICATIONS)
    .then((data) => {
      const found = data.publications.nodes.find((node) =>
        ONLINE_STORE.test((node.name ?? "").trim()),
      );
      if (!found) {
        throw new OfferError(
          "online_store_not_found",
          "No encontramos la tienda online entre las publicaciones: cargá SHOPIFY_ONLINE_STORE_PUBLICATION_ID.",
        );
      }
      return found.id;
    });
  cachedPublication.catch(() => {
    cachedPublication = undefined;
  });
  return cachedPublication;
}

// ───────────────────────── Crear, cambiar, archivar ─────────────────────────

export const PRODUCT_SET = /* GraphQL */ `
  mutation CrossupProductSet($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
    productSet(input: $input, identifier: $identifier, synchronous: true) {
      product { id status variants(first: 1) { nodes { id sku } } }
      userErrors { field message }
    }
  }
`;

export const PRODUCT_ARCHIVE = /* GraphQL */ `
  mutation CrossupProductArchive($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product { id status }
      userErrors { field message }
    }
  }
`;

export interface OfferProductRefs {
  /** Lo que CrossUp guarda para archivarlo: el GID del producto. */
  provider_refs: string[];
  /** Los ids numéricos, los mismos del catálogo y del carrito. */
  product_id: string;
  variant_id: string;
}

export interface ProductOptions {
  /** `SHOPIFY_ONLINE_STORE_PUBLICATION_ID`, si la búsqueda por nombre no sirve. */
  publicationId?: string;
}

/**
 * Si la imagen ya está en la tienda (el CDN de Shopify), Shopify no la copia: el
 * producto del combo pasa a usar el mismo archivo que el producto de la tienda.
 * Un `alt` ahí le cambiaría el texto a esa foto en todos los productos que la
 * usan (pasó en Verden el 11-dic), así que esas imágenes van sin `alt`.
 */
export function storeHostedImage(url: string): boolean {
  try {
    const { hostname, pathname } = new URL(url);
    return /(^|\.)cdn\.shopify\.com$/i.test(hostname) || pathname.startsWith("/cdn/shop/");
  } catch {
    return false;
  }
}

/** El input de `productSet` para el pedido. Exportado para testearlo. */
export function productSetInput(
  event: OfferProductEvent,
  target: CollectionTarget,
  existing: ExistingProduct | undefined,
  fingerprint: string,
): Record<string, unknown> {
  const product = event.product;
  const visible = product.visible === true;
  const tags = [OFFER_TAG, bundleProductTag(event.offer.id)];
  if (target.mode === "tag" && !tags.includes(target.tag)) tags.push(target.tag);
  const images = (product.images ?? []).filter((image) => image.startsWith("https://"));
  const variant: Record<string, unknown> = {
    optionValues: [{ optionName: DEFAULT_OPTION, name: DEFAULT_VALUE }],
    price: money(product.price ?? 0),
    compareAtPrice: product.compare_at_price ? money(product.compare_at_price) : null,
    sku: product.sku,
    inventoryPolicy: "CONTINUE",
    inventoryItem: { tracked: false },
  };
  if (existing?.variantGid) variant.id = existing.variantGid;
  return {
    title: (product.title ?? "").trim().slice(0, 255),
    status: visible ? "ACTIVE" : "DRAFT",
    tags,
    productOptions: [{ name: DEFAULT_OPTION, values: [{ name: DEFAULT_VALUE }] }],
    variants: [variant],
    // `collections` tiene semántica de conjunto: con una colección automática va vacía, para que
    // el producto salga de la manual que tuviera antes.
    collections: target.mode === "manual" ? [target.gid] : [],
    metafields: [
      {
        namespace: METAFIELD_NAMESPACE,
        key: METAFIELD_KEY,
        type: "json",
        value: JSON.stringify({
          offer_id: event.offer.id,
          sku: product.sku,
          members: product.members ?? [],
          fingerprint,
        }),
      },
    ],
    ...((!existing || !existing.hasMedia) && images.length > 0
      ? {
          files: images.map((originalSource) => ({
            originalSource,
            contentType: "IMAGE",
            ...(storeHostedImage(originalSource) ? {} : { alt: product.title ?? "" }),
          })),
        }
      : {}),
  };
}

function userErrorsOf(errors: { field?: string[] | null; message: string }[] | undefined): string {
  return (errors ?? []).map((error) => error.message).join("; ");
}

/**
 * Crea o cambia el producto del combo y contesta sus ids. Si ya está como se
 * pidió (misma huella, sin archivar), no lo cambia: sólo se asegura de que
 * siga publicado, que no cuesta nada si ya lo está.
 */
export async function upsertOfferProduct(
  admin: Admin,
  event: OfferProductEvent,
  options: ProductOptions = {},
): Promise<OfferProductRefs> {
  try {
    const product = event.product;
    const fingerprint = productFingerprint(product);
    const existing = await findOfferProduct(admin, event.provider_refs, product.sku);
    const wantedStatus = product.visible ? "ACTIVE" : "DRAFT";
    if (
      existing?.variantGid &&
      existing.fingerprint === fingerprint &&
      existing.status === wantedStatus
    ) {
      if (product.visible) await publishOnlineStore(admin, existing.gid, options);
      return {
        provider_refs: [existing.gid],
        product_id: numericOf(existing.gid),
        variant_id: numericOf(existing.variantGid),
      };
    }
    const target = await collectionTarget(admin, product.collection_id ?? "");
    const data = await admin.query<{
      productSet: {
        product: {
          id: string;
          status: string;
          variants: { nodes: { id: string; sku: string | null }[] };
        } | null;
        userErrors: { field?: string[] | null; message: string }[];
      };
    }>(PRODUCT_SET, {
      input: productSetInput(event, target, existing, fingerprint),
      ...(existing ? { identifier: { id: existing.gid } } : {}),
    });
    const errors = userErrorsOf(data.productSet.userErrors);
    if (errors)
      throw new OfferError(
        "provider_error",
        `Shopify no aceptó el producto: ${errors}`.slice(0, 240),
      );
    const saved = data.productSet.product;
    const variantGid = saved?.variants.nodes[0]?.id ?? "";
    if (!saved?.id || !variantGid)
      throw new OfferError("provider_error", "Shopify no devolvió el producto.");
    if (product.visible) await publishOnlineStore(admin, saved.id, options);
    return {
      provider_refs: [saved.id],
      product_id: numericOf(saved.id),
      variant_id: numericOf(variantGid),
    };
  } catch (error) {
    throw asOfferError(error);
  }
}

/** Lo publica en la tienda online. Ya publicado, Shopify no hace nada. */
export async function publishOnlineStore(
  admin: Admin,
  productGid: string,
  options: ProductOptions = {},
): Promise<void> {
  const publicationId = await onlineStorePublication(admin, options.publicationId);
  const data = await admin.query<{
    publishablePublish: { userErrors: { field?: string[] | null; message: string }[] };
  }>(PUBLISHABLE_PUBLISH, { id: productGid, input: [{ publicationId }] });
  const errors = userErrorsOf(data.publishablePublish.userErrors);
  if (errors)
    throw new OfferError(
      "provider_error",
      `Shopify no publicó el producto: ${errors}`.slice(0, 240),
    );
}

/**
 * Archiva los productos de combo de `refs`. Uno que ya no está, no es un error:
 * la baja es que no esté a la venta.
 */
export async function archiveOfferProducts(admin: Admin, refs: string[]): Promise<void> {
  try {
    for (const ref of refs) {
      const id = numericOf(ref);
      if (!id) continue;
      const data = await admin.query<{
        productUpdate: {
          product: { id: string; status: string } | null;
          userErrors: { field?: string[] | null; message: string }[];
        };
      }>(PRODUCT_ARCHIVE, { product: { id: `gid://shopify/Product/${id}`, status: "ARCHIVED" } });
      const errors = data.productUpdate.userErrors ?? [];
      if (
        errors.length > 0 &&
        !errors.every((error) => /not exist|not found|no existe/i.test(error.message))
      ) {
        throw new OfferError(
          "provider_error",
          `Shopify no archivó el producto: ${userErrorsOf(errors)}`.slice(0, 240),
        );
      }
    }
  } catch (error) {
    throw asOfferError(error);
  }
}

// ───────────────────────── Para la red ─────────────────────────

export const TAGGED_PRODUCTS = /* GraphQL */ `
  query CrossupTaggedProducts($after: String) {
    products(first: 100, after: $after, query: "tag:${OFFER_TAG}") {
      nodes { id status tags createdAt }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

export interface TaggedProduct {
  id: string;
  status: string;
  tags: string[];
  createdAt: string | null;
}

/** Los productos de combo que creó el conector y no están archivados. */
export async function taggedOfferProducts(admin: Admin): Promise<TaggedProduct[]> {
  const out: TaggedProduct[] = [];
  let after: string | null = null;
  do {
    const data: {
      products: {
        nodes: TaggedProduct[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await admin.query(TAGGED_PRODUCTS, { after });
    for (const node of data.products.nodes) {
      if (node.status === "ARCHIVED") continue;
      if (node.tags.some((tag) => tag.startsWith(BUNDLE_PRODUCT_TAG_PREFIX))) out.push(node);
    }
    after = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
  } while (after);
  return out;
}

// ───────────────────────── Las órdenes ─────────────────────────

export const ORDER_TAGS_ADD = /* GraphQL */ `
  mutation CrossupOrderTag($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
  }
`;

/** Si una línea de la orden es el SKU de un combo: se pagó sin desarmar. */
export function isOfferProductSku(sku: string | null | undefined): boolean {
  return /^CROSSUP-[A-Za-z0-9_-]{1,64}$/.test(String(sku ?? ""));
}

/**
 * Marca la orden que se pagó con el SKU de un combo sin desarmar (ADR 0035 §9
 * B): la tienda despacha los productos a mano. Necesita `write_orders`; si no
 * se puede, no falla quien llama.
 */
export async function tagUnsplitOrder(admin: Admin, orderGid: string): Promise<boolean> {
  try {
    const data = await admin.query<{ tagsAdd: { userErrors: { message: string }[] } }>(
      ORDER_TAGS_ADD,
      {
        id: orderGid,
        tags: [UNSPLIT_ORDER_TAG],
      },
    );
    return (data.tagsAdd.userErrors ?? []).length === 0;
  } catch {
    return false;
  }
}
