import type { CrossupConfig } from "../config";
import type { ShopifyAdmin } from "../shopify/admin";
import type { FetchLike } from "../shopify/token";
import { listWantedDiscounts, reportOfferDiscount } from "./crossup";
import { asOfferError } from "./errors";
import {
  automaticGid,
  existingRefs,
  removeOfferDiscount,
  taggedDiscounts,
  upsertOfferDiscount,
} from "./shopify";

/**
 * La red de cada hora de los descuentos: lo que CrossUp dice que la tienda
 * tiene que tener, contra lo que tiene.
 *
 * - un `synced` que falta en Shopify (alguien lo borró a mano) se repone;
 * - un `removing` (una baja que no llegó) se termina;
 * - un descuento con la etiqueta `crossup` que ninguna oferta reclama se borra,
 *   si tiene más de diez minutos: uno más nuevo puede ser de un guardado que
 *   todavía no terminó.
 */

export const ORPHAN_MIN_AGE_MS = 10 * 60_000;

export interface ReconcileDeps {
  admin: Pick<ShopifyAdmin, "query">;
  crossup: CrossupConfig;
  fetchImpl?: FetchLike;
  now?: () => Date;
}

export interface ReconcileSummary {
  wanted: number;
  restored: number;
  removed: number;
  orphans: number;
  failed: number;
}

export async function reconcileOfferDiscounts(deps: ReconcileDeps): Promise<ReconcileSummary> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now?.() ?? new Date();
  const wanted = await listWantedDiscounts(deps.crossup, fetchImpl);
  const summary: ReconcileSummary = {
    wanted: wanted.length,
    restored: 0,
    removed: 0,
    orphans: 0,
    failed: 0,
  };
  const claimed = new Set<string>();

  for (const item of wanted) {
    if (item.state === "synced") {
      const refs = item.provider_refs.map(automaticGid);
      const alive = await existingRefs(deps.admin, refs);
      if (refs.length > 0 && refs.every((ref) => alive.has(ref))) {
        for (const ref of refs) claimed.add(ref);
        continue;
      }
      try {
        const created = await upsertOfferDiscount(
          deps.admin,
          {
            event: "offer_discount.upsert",
            delivery_id: "reconcile",
            connection_id: deps.crossup.connectionId,
            offer: { kind: item.offer_kind, id: item.offer_id, title: item.title },
            discount: item.discount,
            provider_refs: refs.filter((ref) => alive.has(ref)),
            sent_at: now.toISOString(),
          },
          now,
        );
        for (const ref of created) claimed.add(ref);
        await reportOfferDiscount(
          deps.crossup,
          item,
          { state: "synced", provider_refs: created },
          fetchImpl,
        );
        summary.restored++;
      } catch (error) {
        const offerError = asOfferError(error);
        summary.failed++;
        await reportOfferDiscount(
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
    } else if (item.state === "removing") {
      try {
        await removeOfferDiscount(deps.admin, item.provider_refs);
        await reportOfferDiscount(
          deps.crossup,
          item,
          { state: "removed", provider_refs: [] },
          fetchImpl,
        );
        summary.removed++;
      } catch {
        summary.failed++;
      }
    }
  }

  const orphans = (await taggedDiscounts(deps.admin)).filter((discount) => {
    if (claimed.has(discount.id)) return false;
    const created = discount.createdAt ? Date.parse(discount.createdAt) : Number.NaN;
    return Number.isFinite(created) && now.getTime() - created >= ORPHAN_MIN_AGE_MS;
  });
  if (orphans.length > 0) {
    await removeOfferDiscount(
      deps.admin,
      orphans.map((orphan) => orphan.id),
    );
    summary.orphans = orphans.length;
  }
  return summary;
}

export function describeSummary(summary: ReconcileSummary): string {
  return `Descuentos: ${summary.wanted} pedidos · ${summary.restored} repuestos · ${summary.removed} bajas terminadas · ${summary.orphans} huérfanos borrados · ${summary.failed} con error`;
}
