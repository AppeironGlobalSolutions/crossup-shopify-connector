const GID = /^gid:\/\/shopify\/([A-Za-z]+)\/(\d+)$/;

/**
 * La parte numérica de un GID de Shopify (`gid://shopify/Product/123` → `123`),
 * sólo si el GID es del tipo pedido. Es el `external_id` que va a SalesPilot,
 * igual que la app de CrossUp para Shopify, así que pasar a la app conserva los
 * ids. Devuelve "" si no hay un id numérico válido.
 */
export function numericId(gid: string | null | undefined, type: string): string {
  const clean = (gid ?? "").trim().split("?")[0] ?? "";
  const match = GID.exec(clean);
  if (!match || match[1] !== type) return "";
  const digits = match[2] ?? "";
  return /^[1-9]\d*$/.test(digits) ? digits : "";
}
