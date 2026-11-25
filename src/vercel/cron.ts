/**
 * Las dos decisiones de la corrida programada, sin red ni Shopify, para poder
 * testearlas.
 */

/**
 * Vercel manda `Authorization: Bearer <CRON_SECRET>` en cada corrida
 * programada. Sin `CRON_SECRET` cargado no corre nadie: la función es pública
 * y una corrida manda el catálogo entero.
 */
export function authorized(
  header: string | string[] | undefined,
  secret: string | undefined,
): boolean {
  if (!secret) return false;
  const value = Array.isArray(header) ? header[0] : header;
  return value === `Bearer ${secret}`;
}

/**
 * Desde qué día se releen las órdenes, por fecha de actualización: ayer en UTC.
 * Con una corrida por hora cada orden pasa varias veces; las que no cambiaron
 * vuelven como «sin cambios» y no generan trabajo del otro lado.
 */
export function ordersSince(now: Date): string {
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return yesterday.toISOString().slice(0, 10);
}

/**
 * Desde cuándo mirar el catálogo en la corrida de cada hora: dos horas atrás,
 * para pisarse con la anterior. Lo repetido vuelve como `unchanged`.
 */
export function changesSince(now: Date, hours = 2): string {
  return new Date(now.getTime() - hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}
