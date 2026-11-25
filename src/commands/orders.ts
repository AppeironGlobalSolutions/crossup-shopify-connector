import type { ObservationInput } from "@crossup/connector";
import { createConnector } from "@crossup/connector";
import { crossupConfig } from "../config";
import { CART_ATTRIBUTE, type MappedOrder, toOrder } from "../mapping/orders";
import { ordersWithExtraLinePages, readOrders, validateAll } from "../sync";
import { count, type Deps, formatCounts, topReasons } from "./deps";

export interface OrdersFlags {
  send: boolean;
  /** AAAA-MM-DD. Por defecto, 365 días atrás. */
  since?: string;
  /** Por fecha de creación (por defecto) o de actualización. */
  by?: "created" | "updated";
}

/**
 * Lee las órdenes desde `since`, las mapea SIN datos del comprador y las
 * valida. Sólo imprime conteos: ninguna orden se muestra entera. Con `--send`
 * las entrega por `observe`.
 */
export async function orders(deps: Deps, flags: OrdersFlags): Promise<void> {
  const since = flags.since ?? isoDaysAgo(365);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error("--since tiene que ser AAAA-MM-DD.");
  const field = flags.by === "updated" ? "updated_at" : "created_at";
  const nodes = await readOrders(deps.admin, since, deps.progress, field);
  const mapped = nodes
    .map((node) => toOrder(node, { currency: deps.ctx.currency }))
    .filter((order): order is MappedOrder => order !== undefined);
  const report = validateAll("order", mapped);
  const extraLinePages = ordersWithExtraLinePages(nodes);
  const dates = mapped
    .map((order) => order.document.created_at ?? "")
    .filter(Boolean)
    .sort();

  deps.log(
    `Shopify: ${nodes.length} órdenes ${field === "updated_at" ? "actualizadas" : "creadas"} desde ${since}`,
  );
  deps.log(`  primera ${dates[0] ?? "-"} · última ${dates[dates.length - 1] ?? "-"}`);
  deps.log(`Mapeo: ${mapped.length} órdenes (${nodes.length - mapped.length} sin id numérico)`);
  deps.log(
    `  líneas: ${mapped.reduce((sum, order) => sum + (order.document.lines?.length ?? 0), 0)}` +
      ` · descartadas sin precio o sin id: ${mapped.reduce((sum, order) => sum + order.skippedLines, 0)}` +
      ` · órdenes con más de 20 líneas (completadas aparte): ${extraLinePages}`,
  );
  deps.log(
    `  cart_id: ${formatCounts(
      count(mapped, (order) =>
        order.document.custom_attributes?.[CART_ATTRIBUTE]
          ? "del storefront de CrossUp"
          : order.cartId
            ? "cartToken de Shopify"
            : "sin carrito",
      ),
    )}`,
  );
  deps.log(
    `  estado: ${formatCounts(count(mapped, (order) => order.document.statuses?.order ?? "-"))}`,
  );
  deps.log(
    `  pago: ${formatCounts(count(mapped, (order) => order.document.statuses?.payment ?? "-"))}`,
  );
  deps.log(
    `  envío: ${formatCounts(count(mapped, (order) => order.document.statuses?.fulfillment ?? "-"))}`,
  );
  deps.log(`Validación local: ${report.valid}/${report.total} válidas`);
  for (const reason of topReasons(report.reasons)) deps.log(`  ${reason}`);

  if (!flags.send) {
    deps.log("Modo seco: no se mandó nada a SalesPilot. Para mandar: --send");
    return;
  }
  const connector = createConnector(crossupConfig());
  const observations: ObservationInput[] = mapped.map((order) => ({
    entity: "order",
    external_id: order.external_id,
    document: order.document,
    ...(order.source_updated_at ? { source_updated_at: order.source_updated_at } : {}),
  }));
  const result = await connector.observe(observations);
  deps.log(
    `order: aceptadas ${result.accepted}, sin cambios ${result.unchanged}, viejas ${result.stale}, ` +
      `cuarentena ${result.quarantined.length}`,
  );
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}
