import { randomBytes } from "node:crypto";
import type { ShopifyAdmin } from "../shopify/admin";
import { asOfferError, OfferError } from "./errors";
import type { OfferDiscount, OfferDiscountEvent, OfferDiscountTier, OfferKind } from "./protocol";

/**
 * Cómo se aplica en Shopify el descuento de una oferta, con la Admin API, en
 * todos los planes. Hay dos modos (ADR 0031 de SalesPilot):
 *
 * - **code** (el de siempre): un código de un solo uso por carrito, que se
 *   crea cuando el comprador toma la oferta. Lo recibe sólo él.
 * - **automatic**: un descuento automático que se crea al guardar y que recibe
 *   cualquiera que lleve esos productos.
 *
 * En los dos:
 *
 * - `buy_x_get_y` → «Comprá X y llevate Y»: 1 unidad de un disparador da el %
 *   en 1 unidad de un recomendado.
 * - `bundle` → un «monto en productos»: el % sobre los productos del combo con
 *   un mínimo de unidades entre ellos. Un automático va uno por tramo; un
 *   código lleva el tramo que alcanzó el comprador.
 * - `volume` (ADR 0032, sólo código) → el pack que tomó el comprador, sobre el
 *   producto del canje: con porcentaje, un «monto en productos» desde N
 *   unidades; con «pagá M», un «Comprá X y llevate Y» del mismo producto
 *   (comprá M, llevate N − M gratis), una vez por pedido.
 *
 * Los automáticos van con la etiqueta `crossup`, y los códigos con
 * `crossup-code`; los dos, con una por oferta. Combinan con los descuentos de
 * producto, de pedido y de envío. Shopify permite hasta 25 automáticos activos
 * por tienda, contando los de otras apps; los códigos no tienen ese tope.
 */

type Admin = Pick<ShopifyAdmin, "query">;

export const OFFER_TAG = "crossup";
/** La etiqueta de los códigos de un solo uso: no son huérfanos de los automáticos. */
export const CODE_TAG = "crossup-code";

export function offerTag(kind: OfferKind, id: string): string {
  return `crossup-offer-${kind}-${id}`;
}

const COMBINES_WITH = { productDiscounts: true, orderDiscounts: true, shippingDiscounts: true };
const MAX_TITLE = 255;
const NUMERIC = /^[1-9]\d*$/;
const GID = /^gid:\/\/shopify\/([A-Za-z]+)\/(\d+)$/;

/** El GID de un producto a partir de su id numérico (el que tiene CrossUp). */
export function productGid(id: string): string {
  const clean = id.trim();
  if (NUMERIC.test(clean)) return `gid://shopify/Product/${clean}`;
  const match = GID.exec(clean);
  if (match?.[1] === "Product") return clean;
  throw new OfferError("product_not_found", `El producto ${clean} no es un id de Shopify.`);
}

/**
 * El id de un descuento automático, venga como `DiscountAutomaticNode` (lo que
 * devuelve la creación) o como `DiscountNode` (lo que devuelve la búsqueda):
 * son el mismo descuento con otro tipo en el GID.
 */
export function automaticGid(ref: string): string {
  const match = GID.exec(ref.trim());
  return match ? `gid://shopify/DiscountAutomaticNode/${match[2]}` : ref.trim();
}

/** El id de un código, venga como `DiscountCodeNode` (la creación) o como `DiscountNode` (la búsqueda). */
export function codeGid(ref: string): string {
  const match = GID.exec(ref.trim());
  return match ? `gid://shopify/DiscountCodeNode/${match[2]}` : ref.trim();
}

/** Sin 0, O, 1 ni I: el comprador puede tener que leerlo. 32 letras: sin sesgo con un byte. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Un código nuevo: `CU-` y ocho letras al azar (40 bits). */
export function newOfferCode(random: (size: number) => Uint8Array = randomBytes): string {
  let suffix = "";
  for (const byte of random(8)) suffix += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return `CU-${suffix}`;
}

/**
 * El tramo que alcanzó el comprador: el más alto cuyo mínimo entra en
 * `quantity`. Sin `quantity`, o con menos que el primero, el primero: el código
 * no aplica hasta que el carrito llegue a su mínimo.
 */
export function tierFor(
  tiers: OfferDiscountTier[],
  quantity?: number,
): OfferDiscountTier | undefined {
  const sorted = [...tiers].sort((a, b) => a.min_quantity - b.min_quantity);
  let chosen = sorted[0];
  for (const tier of sorted)
    if (quantity !== undefined && tier.min_quantity <= quantity) chosen = tier;
  return chosen;
}

function fraction(percentage: number | undefined): number {
  return Math.round(((percentage ?? 0) / 100) * 10_000) / 10_000;
}

function title(event: OfferDiscountEvent): string {
  const base = (event.offer.title ?? "").trim() || "Descuento";
  return base.length > MAX_TITLE ? base.slice(0, MAX_TITLE) : base;
}

function common(event: OfferDiscountEvent, now: Date) {
  const discount = event.discount as OfferDiscount;
  return {
    startsAt: discount.starts_at ?? now.toISOString(),
    endsAt: discount.ends_at ?? null,
    combinesWith: COMBINES_WITH,
    tags: [OFFER_TAG, offerTag(event.offer.kind, event.offer.id)],
    context: { all: "ALL" },
  };
}

/** Lo que compra y lo que lleva una sugerencia manual, igual en los dos modos. */
function bxgyItems(event: OfferDiscountEvent): Record<string, unknown> {
  const discount = event.discount as OfferDiscount;
  const buy = discount.buy_product_ids ?? [];
  const get = discount.get_product_ids ?? [];
  if (!discount.percentage || buy.length === 0 || get.length === 0) {
    throw new OfferError(
      "unsupported_discount",
      "Un buy_x_get_y necesita porcentaje, disparadores y recomendados.",
    );
  }
  return {
    customerBuys: {
      value: { quantity: "1" },
      items: { products: { productsToAdd: buy.map(productGid) } },
    },
    customerGets: {
      value: {
        discountOnQuantity: {
          quantity: "1",
          effect: { percentage: fraction(discount.percentage) },
        },
      },
      items: { products: { productsToAdd: get.map(productGid) } },
    },
  };
}

/** El input de `discountAutomaticBxgyCreate` de una sugerencia manual. */
export function bxgyInput(event: OfferDiscountEvent, now: Date): Record<string, unknown> {
  return { title: title(event), ...common(event, now), ...bxgyItems(event) };
}

/** Un input de `discountAutomaticBasicCreate` por tramo del combo. */
export function basicInputs(event: OfferDiscountEvent, now: Date): Record<string, unknown>[] {
  const discount = event.discount as OfferDiscount;
  const products = (discount.product_ids ?? []).map(productGid);
  const tiers = [...(discount.tiers ?? [])].sort((a, b) => a.min_quantity - b.min_quantity);
  if (products.length < 2 || tiers.length === 0) {
    throw new OfferError(
      "unsupported_discount",
      "Un combo necesita al menos dos productos y un tramo.",
    );
  }
  if (tiers.some((tier) => !tier.percentage || tier.pay_quantity)) {
    throw new OfferError("unsupported_discount", "Cada tramo de un combo necesita su porcentaje.");
  }
  return tiers.map((tier) => ({
    title:
      tiers.length > 1
        ? `${title(event)} · ${tier.min_quantity}+`.slice(0, MAX_TITLE)
        : title(event),
    ...common(event, now),
    minimumRequirement: { quantity: { greaterThanOrEqualToQuantity: String(tier.min_quantity) } },
    customerGets: {
      value: { percentage: fraction(tier.percentage) },
      items: { products: { productsToAdd: products } },
    },
  }));
}

/** Cuánto antes de ahora arranca un código: un reloj adelantado no lo deja programado. */
const CODE_START_SKEW_MS = 5 * 60_000;

function earliest(first: string, second?: string): string {
  if (!second) return first;
  return Date.parse(second) < Date.parse(first) ? second : first;
}

/** Lo común de un código de un solo uso para el carrito de quien tomó la oferta. */
function codeCommon(event: OfferDiscountEvent, now: Date, code: string) {
  const discount = event.discount as OfferDiscount;
  const expiresAt = event.code_request?.expires_at;
  if (!expiresAt) throw new OfferError("invalid_event", "Un código necesita su vencimiento.");
  return {
    title: `${title(event)} · ${code}`.slice(0, MAX_TITLE),
    code,
    startsAt: new Date(now.getTime() - CODE_START_SKEW_MS).toISOString(),
    endsAt: earliest(expiresAt, discount.ends_at),
    usageLimit: 1,
    appliesOncePerCustomer: true,
    combinesWith: COMBINES_WITH,
    tags: [CODE_TAG, offerTag(event.offer.kind, event.offer.id)],
    context: { all: "ALL" },
  };
}

/** El input de `discountCodeBxgyCreate` de una sugerencia manual. */
export function codeBxgyInput(
  event: OfferDiscountEvent,
  now: Date,
  code: string,
): Record<string, unknown> {
  return { ...codeCommon(event, now, code), ...bxgyItems(event) };
}

/** El input de `discountCodeBasicCreate` de un combo, con el tramo que alcanzó el comprador. */
export function codeBasicInput(
  event: OfferDiscountEvent,
  now: Date,
  code: string,
): Record<string, unknown> {
  const discount = event.discount as OfferDiscount;
  const products = (discount.product_ids ?? []).map(productGid);
  const tier = tierFor(discount.tiers ?? [], event.code_request?.quantity);
  if (products.length < 2 || !tier?.percentage) {
    throw new OfferError(
      "unsupported_discount",
      "Un combo necesita al menos dos productos y un tramo.",
    );
  }
  return {
    ...codeCommon(event, now, code),
    minimumRequirement: { quantity: { greaterThanOrEqualToQuantity: String(tier.min_quantity) } },
    customerGets: {
      value: { percentage: fraction(tier.percentage) },
      items: { products: { productsToAdd: products } },
    },
  };
}

/**
 * Revisa los packs de un volumen sin crear nada: de 2 unidades o más, sin
 * repetir, y cada uno con porcentaje o con cuántas se pagan (menos que las del
 * pack), no los dos. Tira si algo no tiene forma.
 */
export function volumeTiers(discount: OfferDiscount): OfferDiscountTier[] {
  const tiers = [...(discount.tiers ?? [])].sort((a, b) => a.min_quantity - b.min_quantity);
  const products = discount.product_ids ?? [];
  const valid =
    products.length > 0 &&
    tiers.length > 0 &&
    tiers.every(
      (tier, index) =>
        Number.isInteger(tier.min_quantity) &&
        tier.min_quantity >= 2 &&
        tier.min_quantity !== tiers[index - 1]?.min_quantity &&
        (tier.pay_quantity
          ? !tier.percentage &&
            Number.isInteger(tier.pay_quantity) &&
            tier.pay_quantity >= 1 &&
            tier.pay_quantity < tier.min_quantity
          : !!tier.percentage && tier.percentage > 0 && tier.percentage <= 100),
    );
  if (!valid) {
    throw new OfferError(
      "unsupported_discount",
      "Un volumen necesita productos y packs de 2 o más unidades con porcentaje o con cuántas se pagan.",
    );
  }
  for (const product of products) productGid(product);
  return tiers;
}

/**
 * El código de un pack de volumen (ADR 0032): el pack de `quantity` unidades
 * sobre el producto del canje. Con porcentaje, un `DiscountCodeBasic` desde N
 * unidades; con «pagá M», un `DiscountCodeBxgy` del mismo producto (comprá M,
 * llevate N − M gratis), una vez por pedido.
 */
export function codeVolumeInput(
  event: OfferDiscountEvent,
  now: Date,
  code: string,
): { mutation: "basic" | "bxgy"; input: Record<string, unknown> } {
  const discount = event.discount as OfferDiscount;
  const tiers = volumeTiers(discount);
  const product = event.code_request?.product_id ?? "";
  if (!(discount.product_ids ?? []).includes(product)) {
    throw new OfferError("product_not_found", "El producto del pack no está en la campaña.");
  }
  const quantity = event.code_request?.quantity;
  const tier = tiers.find((candidate) => candidate.min_quantity === quantity);
  if (!tier) {
    throw new OfferError(
      "unsupported_discount",
      `La campaña no tiene un pack de ${quantity} unidades.`,
    );
  }
  const items = { products: { productsToAdd: [productGid(product)] } };
  if (tier.pay_quantity) {
    return {
      mutation: "bxgy",
      input: {
        ...codeCommon(event, now, code),
        usesPerOrderLimit: 1,
        customerBuys: { value: { quantity: String(tier.pay_quantity) }, items },
        customerGets: {
          value: {
            discountOnQuantity: {
              quantity: String(tier.min_quantity - tier.pay_quantity),
              effect: { percentage: 1 },
            },
          },
          items,
        },
      },
    };
  }
  return {
    mutation: "basic",
    input: {
      ...codeCommon(event, now, code),
      minimumRequirement: { quantity: { greaterThanOrEqualToQuantity: String(tier.min_quantity) } },
      customerGets: { value: { percentage: fraction(tier.percentage) }, items },
    },
  };
}

interface UserError {
  field?: string[] | null;
  message: string;
  code?: string | null;
}

interface CreatePayload {
  automaticDiscountNode: { id: string } | null;
  userErrors: UserError[];
}

const BXGY_CREATE = `mutation CrossupOfferBxgy($input: DiscountAutomaticBxgyInput!) {
  discountAutomaticBxgyCreate(automaticBxgyDiscount: $input) {
    automaticDiscountNode { id }
    userErrors { field message code }
  }
}`;

const BASIC_CREATE = `mutation CrossupOfferBasic($input: DiscountAutomaticBasicInput!) {
  discountAutomaticBasicCreate(automaticBasicDiscount: $input) {
    automaticDiscountNode { id }
    userErrors { field message code }
  }
}`;

const DELETE = `mutation CrossupOfferDelete($id: ID!) {
  discountAutomaticDelete(id: $id) {
    deletedAutomaticDiscountId
    userErrors { field message code }
  }
}`;

const NODES = `query CrossupOfferNodes($ids: [ID!]!) {
  nodes(ids: $ids) { id }
}`;

interface CodeCreatePayload {
  codeDiscountNode: { id: string } | null;
  userErrors: UserError[];
}

const CODE_BXGY_CREATE = `mutation CrossupOfferCodeBxgy($input: DiscountCodeBxgyInput!) {
  discountCodeBxgyCreate(bxgyCodeDiscount: $input) {
    codeDiscountNode { id }
    userErrors { field message code }
  }
}`;

const CODE_BASIC_CREATE = `mutation CrossupOfferCodeBasic($input: DiscountCodeBasicInput!) {
  discountCodeBasicCreate(basicCodeDiscount: $input) {
    codeDiscountNode { id }
    userErrors { field message code }
  }
}`;

const CODE_DELETE = `mutation CrossupOfferCodeDelete($id: ID!) {
  discountCodeDelete(id: $id) {
    deletedCodeDiscountId
    userErrors { field message code }
  }
}`;

const SCOPES = `query CrossupOfferScopes {
  currentAppInstallation { accessScopes { handle } }
}`;

const TAGGED = `query CrossupOfferTagged($cursor: String, $query: String!) {
  discountNodes(first: 100, after: $cursor, query: $query) {
    nodes {
      id
      discount {
        __typename
        ... on DiscountAutomaticBxgy { createdAt tags }
        ... on DiscountAutomaticBasic { createdAt tags }
        ... on DiscountCodeBxgy { createdAt endsAt tags }
        ... on DiscountCodeBasic { createdAt endsAt tags }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

export function fromUserErrors(errors: UserError[]): OfferError {
  const codes = errors.map((error) => error.code ?? "");
  if (codes.includes("MAX_APP_DISCOUNTS") || codes.includes("EXCEEDED_MAX")) {
    return new OfferError(
      "provider_limit",
      "La tienda llegó al máximo de descuentos automáticos activos (25, contando los de otras apps).",
    );
  }
  if (
    errors.some((error) =>
      (error.field ?? []).some((field) => /productsToAdd|productVariantsToAdd/.test(field)),
    )
  ) {
    return new OfferError(
      "product_not_found",
      "Algún producto de la oferta no existe en la tienda.",
    );
  }
  return new OfferError(
    "provider_error",
    errors
      .map((error) => error.message)
      .join("; ")
      .slice(0, 240),
  );
}

async function run<T>(admin: Admin, query: string, variables: Record<string, unknown>): Promise<T> {
  try {
    return await admin.query<T>(query, variables);
  } catch (error) {
    throw asOfferError(error);
  }
}

async function create(
  admin: Admin,
  mutation: "bxgy" | "basic",
  input: Record<string, unknown>,
): Promise<string> {
  const data =
    mutation === "bxgy"
      ? (await run<{ discountAutomaticBxgyCreate: CreatePayload }>(admin, BXGY_CREATE, { input }))
          .discountAutomaticBxgyCreate
      : (await run<{ discountAutomaticBasicCreate: CreatePayload }>(admin, BASIC_CREATE, { input }))
          .discountAutomaticBasicCreate;
  if (data.userErrors.length > 0 || !data.automaticDiscountNode)
    throw fromUserErrors(data.userErrors);
  return data.automaticDiscountNode.id;
}

/**
 * Aplica el descuento de la oferta y devuelve sus ids. Crea lo nuevo y recién
 * después borra lo viejo (`provider_refs`): la oferta nunca queda sin
 * descuento. Si un tramo falla, se deshace lo creado en este intento y lo viejo
 * queda como estaba.
 */
export async function upsertOfferDiscount(
  admin: Admin,
  event: OfferDiscountEvent,
  now = new Date(),
): Promise<string[]> {
  const discount = event.discount;
  if (!discount) throw new OfferError("invalid_event", "Un upsert necesita su discount.");
  const plan: Array<["bxgy" | "basic", Record<string, unknown>]> =
    discount.type === "buy_x_get_y"
      ? [["bxgy", bxgyInput(event, now)]]
      : basicInputs(event, now).map(
          (input) => ["basic", input] as ["basic", Record<string, unknown>],
        );
  const created: string[] = [];
  try {
    for (const [mutation, input] of plan) created.push(await create(admin, mutation, input));
  } catch (error) {
    await removeOfferDiscount(admin, created).catch(() => undefined);
    throw error;
  }
  const stale = event.provider_refs.map(automaticGid).filter((ref) => !created.includes(ref));
  // Si lo viejo no se pudo borrar ahora, lo borra la corrida de cada hora: lleva
  // la etiqueta `crossup` y ya ninguna oferta lo reclama.
  await removeOfferDiscount(admin, stale).catch(() => undefined);
  return created;
}

/** Borra descuentos automáticos. Uno que ya no existe cuenta como borrado. */
export async function removeOfferDiscount(admin: Admin, refs: string[]): Promise<void> {
  for (const ref of refs) {
    const data = await run<{ discountAutomaticDelete: { userErrors: UserError[] } }>(
      admin,
      DELETE,
      {
        id: automaticGid(ref),
      },
    );
    const errors = data.discountAutomaticDelete.userErrors;
    if (
      errors.length > 0 &&
      !errors.every((error) => /not exist|not found|doesn.t exist|no existe/i.test(error.message))
    ) {
      throw fromUserErrors(errors);
    }
  }
}

/** Cuáles de estos descuentos siguen en la tienda. */
export async function existingRefs(admin: Admin, refs: string[]): Promise<Set<string>> {
  const ids = refs.map(automaticGid);
  if (ids.length === 0) return new Set();
  const data = await run<{ nodes: Array<{ id: string } | null> }>(admin, NODES, { ids });
  return new Set(
    data.nodes
      .filter((node): node is { id: string } => node !== null)
      .map((node) => automaticGid(node.id)),
  );
}

export interface TaggedDiscount {
  id: string;
  /** `automatic` o `code`; lo demás (de otras apps o a mano) no se lista. */
  method: "automatic" | "code";
  createdAt?: string;
  endsAt?: string | null;
  tags: string[];
}

const AUTOMATIC_TYPES = new Set(["DiscountAutomaticBxgy", "DiscountAutomaticBasic"]);
const CODE_TYPES = new Set(["DiscountCodeBxgy", "DiscountCodeBasic"]);

/**
 * Los descuentos que devuelve una búsqueda por etiqueta. La búsqueda de
 * Shopify puede traer de más (parte las etiquetas en palabras), así que la
 * etiqueta se compara exacta acá.
 */
async function searchTagged(admin: Admin, tag: string): Promise<TaggedDiscount[]> {
  const found: TaggedDiscount[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const data: {
      discountNodes: {
        nodes: Array<{
          id: string;
          discount: {
            __typename?: string;
            createdAt?: string;
            endsAt?: string | null;
            tags?: string[];
          } | null;
        }>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await run(admin, TAGGED, { cursor, query: `tag:${tag}` });
    for (const node of data.discountNodes.nodes) {
      const type = node.discount?.__typename ?? "";
      const tags = node.discount?.tags ?? [];
      if (!tags.includes(tag)) continue;
      if (AUTOMATIC_TYPES.has(type)) {
        found.push({
          id: automaticGid(node.id),
          method: "automatic",
          createdAt: node.discount?.createdAt,
          tags,
        });
      } else if (CODE_TYPES.has(type)) {
        found.push({
          id: codeGid(node.id),
          method: "code",
          createdAt: node.discount?.createdAt,
          endsAt: node.discount?.endsAt ?? null,
          tags,
        });
      }
    }
    if (!data.discountNodes.pageInfo.hasNextPage) break;
    cursor = data.discountNodes.pageInfo.endCursor;
  }
  return found;
}

/** Los descuentos automáticos con la etiqueta `crossup` de la tienda. */
export async function taggedDiscounts(admin: Admin): Promise<TaggedDiscount[]> {
  return (await searchTagged(admin, OFFER_TAG)).filter((found) => found.method === "automatic");
}

/** Los códigos de un solo uso de CrossUp; con `kind` e `id`, sólo los de esa oferta. */
export async function taggedCodes(
  admin: Admin,
  offer?: { kind: OfferKind; id: string },
): Promise<TaggedDiscount[]> {
  const tag = offer ? offerTag(offer.kind, offer.id) : CODE_TAG;
  return (await searchTagged(admin, tag)).filter(
    (found) => found.method === "code" && found.tags.includes(CODE_TAG),
  );
}

/** Borra códigos. Uno que ya no existe cuenta como borrado. */
export async function removeCodeDiscounts(admin: Admin, refs: string[]): Promise<void> {
  for (const ref of refs) {
    const data = await run<{ discountCodeDelete: { userErrors: UserError[] } }>(
      admin,
      CODE_DELETE,
      {
        id: codeGid(ref),
      },
    );
    const errors = data.discountCodeDelete.userErrors;
    if (
      errors.length > 0 &&
      !errors.every((error) => /not exist|not found|doesn.t exist|no existe/i.test(error.message))
    ) {
      throw fromUserErrors(errors);
    }
  }
}

/** Borra los códigos que sigan vivos de una oferta. Devuelve cuántos. */
export async function removeOfferCodes(
  admin: Admin,
  offer: { kind: OfferKind; id: string },
): Promise<number> {
  const codes = await taggedCodes(admin, offer);
  await removeCodeDiscounts(
    admin,
    codes.map((code) => code.id),
  );
  return codes.length;
}

/**
 * Lo que se puede saber al guardar en modo `code` sin crear nada: que el
 * descuento tenga forma, que la app tenga `write_discounts` y que los
 * productos existan en la tienda.
 */
export async function validateOfferDiscount(
  admin: Admin,
  event: OfferDiscountEvent,
  now = new Date(),
): Promise<void> {
  const discount = event.discount;
  if (!discount) throw new OfferError("invalid_event", "Un upsert necesita su discount.");
  // Los mismos armados que el modo automático: tiran si falta algo.
  if (discount.type === "buy_x_get_y") bxgyInput(event, now);
  else if (discount.type === "volume") volumeTiers(discount);
  else basicInputs(event, now);
  const scopes = await run<{
    currentAppInstallation: { accessScopes: Array<{ handle: string }> } | null;
  }>(admin, SCOPES, {});
  const handles = (scopes.currentAppInstallation?.accessScopes ?? []).map((scope) => scope.handle);
  if (!handles.includes("write_discounts")) {
    throw new OfferError(
      "provider_scope_missing",
      "La app de Shopify no tiene el permiso write_discounts.",
    );
  }
  const ids = [
    ...new Set(
      [
        ...(discount.buy_product_ids ?? []),
        ...(discount.get_product_ids ?? []),
        ...(discount.product_ids ?? []),
      ].map(productGid),
    ),
  ];
  const data = await run<{ nodes: Array<{ id: string } | null> }>(admin, NODES, { ids });
  if (data.nodes.length !== ids.length || data.nodes.some((node) => node === null)) {
    throw new OfferError(
      "product_not_found",
      "Algún producto de la oferta no existe en la tienda.",
    );
  }
}

/**
 * El guardado en modo `code`: valida y saca lo automático que la oferta tenía
 * de antes (`provider_refs`), porque eso lo recibía cualquiera. Si no se pudo
 * sacar ahora, lo saca la corrida de cada hora: lleva la etiqueta `crossup` y
 * ninguna oferta lo reclama.
 */
export async function prepareCodeMode(
  admin: Admin,
  event: OfferDiscountEvent,
  now = new Date(),
): Promise<void> {
  await validateOfferDiscount(admin, event, now);
  await removeOfferDiscount(admin, event.provider_refs).catch(() => undefined);
}

export interface IssuedCode {
  code: string;
  ref: string;
}

function takenCode(error: UserError): boolean {
  return (
    error.code === "TAKEN" ||
    ((error.field ?? []).at(-1) === "code" && /unique|taken|already/i.test(error.message))
  );
}

/** Cuántas veces se prueba otro código si Shopify dice que ya existe. */
const CODE_ATTEMPTS = 3;

/**
 * Crea el código de un solo uso para el carrito de quien tomó la oferta:
 * `usageLimit: 1`, una vez por comprador, con vencimiento en `expires_at` (o
 * antes, si la oferta termina antes).
 */
export async function issueOfferCode(
  admin: Admin,
  event: OfferDiscountEvent,
  now = new Date(),
  nextCode: () => string = newOfferCode,
): Promise<IssuedCode> {
  const discount = event.discount;
  const expiresAt = Date.parse(event.code_request?.expires_at ?? "");
  if (!discount || !Number.isFinite(expiresAt)) {
    throw new OfferError("invalid_event", "Un código necesita su discount y su code_request.");
  }
  if (expiresAt <= now.getTime()) {
    throw new OfferError("invalid_event", "El código vencería antes de crearse.");
  }
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    const code = nextCode();
    const { mutation, input } =
      discount.type === "volume"
        ? codeVolumeInput(event, now, code)
        : discount.type === "buy_x_get_y"
          ? { mutation: "bxgy" as const, input: codeBxgyInput(event, now, code) }
          : { mutation: "basic" as const, input: codeBasicInput(event, now, code) };
    const data =
      mutation === "bxgy"
        ? (
            await run<{ discountCodeBxgyCreate: CodeCreatePayload }>(admin, CODE_BXGY_CREATE, {
              input,
            })
          ).discountCodeBxgyCreate
        : (
            await run<{ discountCodeBasicCreate: CodeCreatePayload }>(admin, CODE_BASIC_CREATE, {
              input,
            })
          ).discountCodeBasicCreate;
    if (data.codeDiscountNode && data.userErrors.length === 0) {
      return { code, ref: codeGid(data.codeDiscountNode.id) };
    }
    if (!data.userErrors.some(takenCode)) throw fromUserErrors(data.userErrors);
  }
  throw new OfferError("provider_error", "No se pudo generar un código libre.");
}
