import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ObservationEntity, SnapshotObservationInput } from "@crossup/connector";
import { createConnector, MAX_BATCH_SIZE } from "@crossup/connector";
import { crossupConfig } from "../config";
import type { Mapped } from "../mapping/catalog";
import { type CatalogMapping, mapCatalog, readCatalog, validateAll } from "../sync";
import { count, type Deps, formatCounts, topReasons } from "./deps";

export interface SnapshotFlags {
  send: boolean;
  out?: string;
}

/**
 * Lee el catálogo entero de Shopify, lo mapea y lo valida con el SDK. En seco
 * (sin `--send`) no manda nada. Con `--send` abre un snapshot por entidad, en
 * orden: categorías, ítems, variantes y disponibilidades.
 */
export async function snapshot(deps: Deps, flags: SnapshotFlags): Promise<void> {
  const started = Date.now();
  const catalog = await readCatalog(deps.admin, deps.progress);
  const mapping = mapCatalog(catalog, deps.ctx);
  const reports = {
    taxonomy_node: validateAll("taxonomy_node", mapping.taxonomy),
    item: validateAll("item", mapping.items),
    variant: validateAll("variant", mapping.variants),
    availability: validateAll("availability", mapping.availability),
  };

  deps.log(
    `Shopify: ${catalog.products.length} productos, ${catalog.collections.length} colecciones`,
  );
  deps.log(`  estado: ${formatCounts(count(catalog.products, (p) => p.status ?? "sin estado"))}`);
  deps.log(
    `Mapeo: ${mapping.taxonomy.length} categorías, ${mapping.items.length} ítems, ` +
      `${mapping.variants.length} variantes, ${mapping.availability.length} disponibilidades`,
  );
  deps.log(
    `  ítems publicados: ${formatCounts(count(mapping.items, (i) => String(i.document.published ?? "sin dato")))}`,
  );
  deps.log(
    `  ítems sin categoría: ${mapping.items.filter((i) => !i.document.taxonomy_ids).length}` +
      ` · sin imagen: ${mapping.items.filter((i) => !i.document.media).length}`,
  );
  deps.log(
    `  variantes con precio promocional: ${mapping.variants.filter((v) => v.document.promotional_price).length}` +
      ` · sin precio: ${mapping.variants.filter((v) => !v.document.price).length}` +
      ` · sin SKU: ${mapping.variants.filter((v) => !v.document.sku).length}`,
  );
  deps.log(
    `  disponibilidad: ${formatCounts(count(mapping.availability, (a) => `${a.document.stock_mode}/${a.document.sellability}`))}`,
  );
  deps.log(
    `  ids: hasta ${maxDigits(mapping.items)} dígitos en ítems, ${maxDigits(mapping.variants)} en variantes, ` +
      `${maxDigits(mapping.taxonomy)} en categorías`,
  );
  if (mapping.truncatedVariants.length > 0) {
    deps.log(
      `  AVISO: ${mapping.truncatedVariants.length} ítems con más de 30 variantes (quedarían incompletos)`,
    );
  }
  const skipped = mapping.skipped;
  if (skipped.collections + skipped.products + skipped.variants > 0) {
    deps.log(
      `  AVISO: sin id numérico: ${skipped.collections} colecciones, ${skipped.products} productos, ${skipped.variants} variantes`,
    );
  }
  deps.log("Validación local (la misma que corre el SDK antes de mandar):");
  for (const [entity, report] of Object.entries(reports)) {
    deps.log(`  ${entity}: ${report.valid}/${report.total} válidos`);
    for (const reason of topReasons(report.reasons)) deps.log(`    ${reason}`);
  }

  if (flags.out) {
    await writeJsonl(flags.out, mapping);
    deps.log(`JSONL escrito en ${flags.out} (sólo catálogo, sin datos de compradores)`);
  }
  deps.log(`Tiempo: ${Math.round((Date.now() - started) / 1000)} s`);

  if (!flags.send) {
    deps.log("Modo seco: no se mandó nada a SalesPilot. Para mandar: --send");
    return;
  }

  const connector = createConnector(crossupConfig());
  const order: [ObservationEntity, Mapped<unknown>[]][] = [
    ["taxonomy_node", mapping.taxonomy],
    ["item", mapping.items],
    ["variant", mapping.variants],
    ["availability", mapping.availability],
  ];
  for (const [entity, observations] of order) {
    const result = await connector.snapshot(entity, pages(observations));
    deps.log(
      `${entity}: recibidas ${result.received}, cuarentena ${result.quarantined.length}, ` +
        `bajas ${result.deleted}, run ${result.run_id}`,
    );
  }
}

function* pages(observations: Mapped<unknown>[]): Iterable<SnapshotObservationInput[]> {
  for (let start = 0; start < observations.length; start += MAX_BATCH_SIZE) {
    yield observations.slice(start, start + MAX_BATCH_SIZE).map(
      (observation) =>
        ({
          external_id: observation.external_id,
          document: observation.document,
          ...(observation.source_updated_at
            ? { source_updated_at: observation.source_updated_at }
            : {}),
        }) as SnapshotObservationInput,
    );
  }
}

function maxDigits(observations: Mapped<unknown>[]): number {
  return observations.reduce(
    (max, observation) => Math.max(max, observation.external_id.length),
    0,
  );
}

async function writeJsonl(directory: string, mapping: CatalogMapping): Promise<void> {
  await mkdir(directory, { recursive: true });
  const files: [string, Mapped<unknown>[]][] = [
    ["taxonomy_node.jsonl", mapping.taxonomy],
    ["item.jsonl", mapping.items],
    ["variant.jsonl", mapping.variants],
    ["availability.jsonl", mapping.availability],
  ];
  for (const [name, observations] of files) {
    const body = observations.map((observation) => JSON.stringify(observation)).join("\n");
    await writeFile(join(directory, name), `${body}\n`, "utf8");
  }
}
