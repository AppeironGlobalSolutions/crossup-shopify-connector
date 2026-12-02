import type { ShopifyAdmin } from "../shopify/admin";
import { asOfferError, OfferError } from "./errors";
import type { OfferDiscount, OfferDiscountEvent, OfferKind } from "./protocol";

/**
 * Cómo se aplica en Shopify el descuento de una oferta: con descuentos
 * automáticos de la Admin API, que corren en todos los planes y que Shopify
 * aplica en el carrito y en el checkout.
 *
 * - `buy_x_get_y` → «Comprá X y llevate Y»: 1 unidad de un disparador da el %
 *   en 1 unidad de un recomendado.
 * - `bundle` → un «monto en productos» por tramo: el % sobre los productos del
 *   combo con un mínimo de unidades entre ellos.
 *
 * Todos van con la etiqueta `crossup` (y una por oferta), combinables con los
 * descuentos de producto, de pedido y de envío. Shopify permite hasta 25
 * automáticos activos por tienda, contando los de otras apps.
 */

type Admin = Pick<ShopifyAdmin, "query">;

export const OFFER_TAG = "crossup";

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

function fraction(percentage: number): number {
  return Math.round((percentage / 100) * 10_000) / 10_000;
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

/** El input de `discountAutomaticBxgyCreate` de una sugerencia manual. */
export function bxgyInput(event: OfferDiscountEvent, now: Date): Record<string, unknown> {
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
    title: title(event),
    ...common(event, now),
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

const TAGGED = `query CrossupOfferTagged($cursor: String) {
  discountNodes(first: 100, after: $cursor, query: "tag:crossup") {
    nodes {
      id
      discount {
        ... on DiscountAutomaticBxgy { createdAt }
        ... on DiscountAutomaticBasic { createdAt }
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
  createdAt?: string;
}

/** Los descuentos con la etiqueta `crossup` de la tienda. */
export async function taggedDiscounts(admin: Admin): Promise<TaggedDiscount[]> {
  const found: TaggedDiscount[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const data: {
      discountNodes: {
        nodes: Array<{ id: string; discount: { createdAt?: string } | null }>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await run(admin, TAGGED, { cursor });
    for (const node of data.discountNodes.nodes) {
      found.push({ id: automaticGid(node.id), createdAt: node.discount?.createdAt });
    }
    if (!data.discountNodes.pageInfo.hasNextPage) break;
    cursor = data.discountNodes.pageInfo.endCursor;
  }
  return found;
}
