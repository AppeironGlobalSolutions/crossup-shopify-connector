import { INSPECT } from "../shopify/queries";
import type { Deps } from "./deps";

/** Sólo lectura: el token (sin mostrarlo), la tienda y los totales. */
export async function inspect(deps: Deps): Promise<void> {
  const token = await deps.tokens.get();
  deps.log(
    `token: ok · scopes ${token.scopes.join(",")} · vence ${new Date(token.expiresAt).toISOString()}`,
  );
  const data = await deps.admin.query<unknown>(INSPECT);
  deps.log(JSON.stringify(data, null, 2));
}
