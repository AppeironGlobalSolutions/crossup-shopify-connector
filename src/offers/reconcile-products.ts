import type { CrossupConfig } from "../config";
import type { ShopifyAdmin } from "../shopify/admin";
import type { FetchLike } from "../shopify/token";
import { listWantedProducts, reportOfferProduct, type WantedProduct } from "./crossup";
import { asOfferError } from "./errors";
import {
  archiveOfferProducts,
  numericOf,
  taggedOfferProducts,
  upsertOfferProduct,
} from "./products";
import type { OfferProductEvent } from "./protocol";
import { ORPHAN_MIN_AGE_MS } from "./reconcile";

/**
 * La red de cada hora del producto de los combos (ADR 0035 de SalesPilot): lo
 * que CrossUp dice que la tienda tiene que tener, contra lo que tiene.
 *
 * - un `synced` que falta o cambió en Shopify (alguien lo borró, lo archivó o
 *   lo editó a mano) se vuelve a dejar como se pidió; si quedó igual, no se
 *   escribe nada;
 * - un `failed` (un pedido que no llegó) se reintenta;
 * - un `removing` (una baja que no llegó) se archiva;
 * - un producto con la etiqueta `crossup-bundle-…` que ningún combo reclama se
 *   archiva, si tiene más de diez minutos: uno más nuevo puede ser de un
 *   guardado que todavía no terminó.
 */

export interface ProductReconcileDeps {
  admin: Pick<ShopifyAdmin, "query">;
  crossup: CrossupConfig;
  /** `SHOPIFY_ONLINE_STORE_PUBLICATION_ID`, si la búsqueda por nombre no sirve. */
  publicationId?: string;
  fetchImpl?: FetchLike;
  now?: () => Date;
}

export interface ProductReconcileSummary {
  wanted: number;
  /** Repuestos, corregidos o reintentados con éxito. */
  restored: number;
  unchanged: number;
  removed: number;
  orphans: number;
  failed: number;
}

function productGid(ref: string): string {
  const id = numericOf(ref);
  return id ? `gid://shopify/Product/${id}` : ref;
}

function eventFor(item: WantedProduct, connectionId: string, now: Date): OfferProductEvent {
  return {
    event: "offer_product.upsert",
    delivery_id: "reconcile",
    connection_id: connectionId,
    offer: { kind: "bundle", id: item.offer_id, title: item.product.title },
    product: { ...item.product, sku: item.sku },
    provider_refs: item.provider_refs,
    sent_at: now.toISOString(),
  };
}

export async function reconcileOfferProducts(
  deps: ProductReconcileDeps,
): Promise<ProductReconcileSummary> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now?.() ?? new Date();
  const wanted = await listWantedProducts(deps.crossup, fetchImpl);
  const summary: ProductReconcileSummary = {
    wanted: wanted.length,
    restored: 0,
    unchanged: 0,
    removed: 0,
    orphans: 0,
    failed: 0,
  };
  const claimed = new Set<string>();

  for (const item of wanted) {
    if (item.state === "removing") {
      try {
        await archiveOfferProducts(deps.admin, item.provider_refs);
        await reportOfferProduct(
          deps.crossup,
          item,
          { state: "removed", provider_refs: [] },
          fetchImpl,
        );
        summary.removed++;
      } catch {
        // Lo que no se pudo archivar sigue reclamado: no es un huérfano.
        for (const ref of item.provider_refs) claimed.add(productGid(ref));
        summary.failed++;
      }
      continue;
    }
    try {
      const saved = await upsertOfferProduct(
        deps.admin,
        eventFor(item, deps.crossup.connectionId, now),
        {
          publicationId: deps.publicationId,
        },
      );
      for (const ref of saved.provider_refs) claimed.add(productGid(ref));
      const changed =
        item.state !== "synced" ||
        saved.product_id !== item.product_id ||
        saved.variant_id !== item.variant_id;
      if (!changed) {
        summary.unchanged++;
        continue;
      }
      await reportOfferProduct(deps.crossup, item, { state: "synced", ...saved }, fetchImpl);
      summary.restored++;
    } catch (error) {
      for (const ref of item.provider_refs) claimed.add(productGid(ref));
      summary.failed++;
      const offerError = asOfferError(error);
      await reportOfferProduct(
        deps.crossup,
        item,
        {
          state: "failed",
          provider_refs: [],
          error: `${offerError.code}: ${offerError.message}`.slice(0, 500),
        },
        fetchImpl,
      ).catch(() => undefined);
    }
  }

  const orphans = (await taggedOfferProducts(deps.admin)).filter((product) => {
    if (claimed.has(productGid(product.id))) return false;
    const created = product.createdAt ? Date.parse(product.createdAt) : Number.NaN;
    return Number.isFinite(created) && now.getTime() - created >= ORPHAN_MIN_AGE_MS;
  });
  if (orphans.length > 0) {
    await archiveOfferProducts(
      deps.admin,
      orphans.map((orphan) => orphan.id),
    );
    summary.orphans = orphans.length;
  }
  return summary;
}

export function describeProductSummary(summary: ProductReconcileSummary): string {
  return `Combos como producto: ${summary.wanted} pedidos · ${summary.restored} repuestos · ${summary.unchanged} sin cambios · ${summary.removed} archivados · ${summary.orphans} huérfanos archivados · ${summary.failed} con error`;
}
