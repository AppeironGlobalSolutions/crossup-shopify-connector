import type { CrossupConfig, OffersMode } from "../config";
import type { ShopifyAdmin } from "../shopify/admin";
import type { FetchLike } from "../shopify/token";
import { listWantedDiscounts, reportOfferDiscount, type WantedDiscount } from "./crossup";
import { asOfferError } from "./errors";
import type { OfferDiscountEvent } from "./protocol";
import {
  automaticGid,
  existingRefs,
  removeCodeDiscounts,
  removeOfferCodes,
  removeOfferDiscount,
  taggedCodes,
  taggedDiscounts,
  upsertOfferDiscount,
  validateOfferDiscount,
} from "./shopify";

/**
 * La red de cada hora de los descuentos: lo que CrossUp dice que la tienda
 * tiene que tener, contra lo que tiene.
 *
 * - en modo `code` (ADR 0031 de SalesPilot) no se repone ningún automático: un
 *   `synced` en modo code no tiene nada en la tienda hasta que alguien toma la
 *   oferta, y uno automático de antes se pasa a código (se borra de la tienda y
 *   se le informa a CrossUp);
 * - en modo `automatic`, un `synced` que falta en Shopify (alguien lo borró a
 *   mano) se repone;
 * - un `removing` (una baja que no llegó) se termina, con sus códigos;
 * - un automático con la etiqueta `crossup` que ninguna oferta reclama se
 *   borra, si tiene más de diez minutos: uno más nuevo puede ser de un guardado
 *   que todavía no terminó;
 * - un código `crossup-code` vencido se borra.
 */

export const ORPHAN_MIN_AGE_MS = 10 * 60_000;

export interface ReconcileDeps {
  admin: Pick<ShopifyAdmin, "query">;
  crossup: CrossupConfig;
  /** `CROSSUP_OFFERS_MODE`: `code` (por defecto) o `automatic`. */
  mode?: OffersMode;
  fetchImpl?: FetchLike;
  now?: () => Date;
}

export interface ReconcileSummary {
  wanted: number;
  restored: number;
  /** Automáticos de antes pasados a código. */
  switched: number;
  removed: number;
  orphans: number;
  /** Códigos vencidos borrados. */
  expiredCodes: number;
  failed: number;
}

function eventFor(item: WantedDiscount, connectionId: string, now: Date): OfferDiscountEvent {
  return {
    event: "offer_discount.upsert",
    delivery_id: "reconcile",
    connection_id: connectionId,
    offer: { kind: item.offer_kind, id: item.offer_id, title: item.title },
    discount: item.discount,
    provider_refs: item.provider_refs,
    sent_at: now.toISOString(),
  };
}

export async function reconcileOfferDiscounts(deps: ReconcileDeps): Promise<ReconcileSummary> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now?.() ?? new Date();
  const mode = deps.mode ?? "code";
  const wanted = await listWantedDiscounts(deps.crossup, fetchImpl);
  const summary: ReconcileSummary = {
    wanted: wanted.length,
    restored: 0,
    switched: 0,
    removed: 0,
    orphans: 0,
    expiredCodes: 0,
    failed: 0,
  };
  const claimed = new Set<string>();

  const reportFailure = async (item: WantedDiscount, error: unknown) => {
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
  };

  for (const item of wanted) {
    if (item.state === "synced" && mode === "code") {
      // El código se crea cuando alguien toma la oferta: no hay nada que reponer.
      if (item.mode === "code") continue;
      // Un automático de antes lo recibía cualquiera: se pasa a código.
      try {
        await validateOfferDiscount(
          deps.admin,
          eventFor(item, deps.crossup.connectionId, now),
          now,
        );
      } catch (error) {
        await reportFailure(item, error);
        continue;
      }
      try {
        await removeOfferDiscount(deps.admin, item.provider_refs);
        await reportOfferDiscount(
          deps.crossup,
          item,
          { state: "synced", mode: "code", provider_refs: [] },
          fetchImpl,
        );
        summary.switched++;
      } catch {
        // Se reintenta en la próxima corrida; lo automático, si quedó, lo
        // borra la limpieza de huérfanos de abajo.
        summary.failed++;
      }
    } else if (item.state === "synced") {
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
            ...eventFor(item, deps.crossup.connectionId, now),
            provider_refs: refs.filter((ref) => alive.has(ref)),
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
        await reportFailure(item, error);
      }
    } else if (item.state === "removing") {
      try {
        await removeOfferDiscount(deps.admin, item.provider_refs);
        await removeOfferCodes(deps.admin, { kind: item.offer_kind, id: item.offer_id });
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

  const expired = (await taggedCodes(deps.admin)).filter((code) => {
    const endsAt = code.endsAt ? Date.parse(code.endsAt) : Number.NaN;
    return Number.isFinite(endsAt) && endsAt <= now.getTime();
  });
  if (expired.length > 0) {
    await removeCodeDiscounts(
      deps.admin,
      expired.map((code) => code.id),
    );
    summary.expiredCodes = expired.length;
  }
  return summary;
}

export function describeSummary(summary: ReconcileSummary): string {
  return `Descuentos: ${summary.wanted} pedidos · ${summary.restored} repuestos · ${summary.switched} pasados a código · ${summary.removed} bajas terminadas · ${summary.orphans} huérfanos borrados · ${summary.expiredCodes} códigos vencidos borrados · ${summary.failed} con error`;
}
