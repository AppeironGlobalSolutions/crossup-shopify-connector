import type { ObservationEntity, ObservationInput } from "@crossup/connector";
import { createConnector } from "@crossup/connector";
import { crossupConfig } from "../config";
import type { Mapped } from "../mapping/catalog";
import { mapCatalog, readProductsUpdatedSince, validateAll } from "../sync";
import { type Deps, topReasons } from "./deps";

export interface ChangesFlags {
  send: boolean;
  /** ISO 8601 en UTC, sin milisegundos: AAAA-MM-DDTHH:MM:SSZ. */
  since: string;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * El camino incremental del catálogo (la «rutina 1» de la documentación del
 * conector custom): los productos que cambiaron desde `since`, con sus
 * variantes y su stock, por `observe`. No da de baja nada: eso lo hace el
 * snapshot diario.
 */
export async function changes(deps: Deps, flags: ChangesFlags): Promise<void> {
  if (!ISO_UTC.test(flags.since)) {
    throw new Error("--since tiene que ser AAAA-MM-DDTHH:MM:SSZ (UTC).");
  }
  const products = await readProductsUpdatedSince(deps.admin, flags.since, deps.progress);
  const mapping = mapCatalog({ products, collections: [] }, deps.ctx);
  const groups: [ObservationEntity, Mapped<unknown>[]][] = [
    ["item", mapping.items],
    ["variant", mapping.variants],
    ["availability", mapping.availability],
  ];

  deps.log(`Shopify: ${products.length} productos actualizados desde ${flags.since}`);
  deps.log(
    `Mapeo: ${mapping.items.length} ítems, ${mapping.variants.length} variantes, ` +
      `${mapping.availability.length} disponibilidades`,
  );
  for (const [entity, observations] of groups) {
    const report = validateAll(entity, observations);
    deps.log(`  ${entity}: ${report.valid}/${report.total} válidos`);
    for (const reason of topReasons(report.reasons)) deps.log(`    ${reason}`);
  }
  if (mapping.truncatedVariants.length > 0) {
    deps.log(
      `  AVISO: ${mapping.truncatedVariants.length} ítems con más de 30 variantes (quedarían incompletos)`,
    );
  }

  if (!flags.send) {
    deps.log("Modo seco: no se mandó nada a SalesPilot. Para mandar: --send");
    return;
  }
  if (mapping.items.length === 0) {
    deps.log("Catálogo: nada que mandar.");
    return;
  }
  const connector = createConnector(crossupConfig());
  // En orden: un variant cuyo ítem todavía no llegó no tiene a quién colgarse.
  for (const [entity, observations] of groups) {
    if (observations.length === 0) continue;
    const result = await connector.observe(observations.map((o) => toInput(entity, o)));
    deps.log(
      `${entity}: aceptadas ${result.accepted}, sin cambios ${result.unchanged}, ` +
        `viejas ${result.stale}, cuarentena ${result.quarantined.length}`,
    );
  }
}

function toInput(entity: ObservationEntity, observation: Mapped<unknown>): ObservationInput {
  return {
    entity,
    external_id: observation.external_id,
    document: observation.document,
    ...(observation.source_updated_at ? { source_updated_at: observation.source_updated_at } : {}),
  } as ObservationInput;
}
