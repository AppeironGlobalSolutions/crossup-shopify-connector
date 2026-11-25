import type { Credentials } from "../config";

export interface AccessToken {
  value: string;
  scopes: string[];
  /** Epoch en milisegundos. */
  expiresAt: number;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Cuánto antes del vencimiento se pide uno nuevo. */
const REFRESH_MARGIN_MS = 5 * 60_000;

/**
 * Pide el token por client credentials (la app y la tienda están en la misma
 * organización) y lo guarda en memoria hasta cinco minutos antes de
 * que venza. Dura 24 h. Nunca se escribe ni se imprime.
 */
export class TokenProvider {
  readonly #shop: string;
  readonly #credentials: Credentials;
  readonly #fetch: FetchLike;
  readonly #now: () => number;
  #cached: AccessToken | undefined;

  constructor(
    shop: string,
    credentials: Credentials,
    fetchImpl: FetchLike = fetch,
    now: () => number = Date.now,
  ) {
    this.#shop = shop;
    this.#credentials = credentials;
    this.#fetch = fetchImpl;
    this.#now = now;
  }

  async get(): Promise<AccessToken> {
    const cached = this.#cached;
    if (cached && cached.expiresAt - this.#now() > REFRESH_MARGIN_MS) return cached;
    const fresh = await this.#request();
    this.#cached = fresh;
    return fresh;
  }

  /** Olvida el token (por ejemplo, después de un 401). */
  invalidate(): void {
    this.#cached = undefined;
  }

  async #request(): Promise<AccessToken> {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.#credentials.clientId,
      client_secret: this.#credentials.clientSecret,
    });
    const response = await this.#fetch(
      `https://${this.#shop}.myshopify.com/admin/oauth/access_token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      },
    );
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Shopify no dio el token: HTTP ${response.status} ${errorSummary(text)}`);
    }
    const json = parseJson(text) as {
      access_token?: unknown;
      scope?: unknown;
      expires_in?: unknown;
    };
    if (typeof json?.access_token !== "string" || json.access_token === "") {
      throw new Error("Shopify respondió 200 sin access_token.");
    }
    const expiresIn = typeof json.expires_in === "number" ? json.expires_in : 0;
    return {
      value: json.access_token,
      scopes: typeof json.scope === "string" ? json.scope.split(",").filter(Boolean) : [],
      expiresAt: this.#now() + expiresIn * 1000,
    };
  }
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Sólo `error` y `error_description`: el cuerpo entero podría traer otra cosa. */
function errorSummary(text: string): string {
  const json = parseJson(text);
  if (!json) return "";
  return JSON.stringify({ error: json.error, error_description: json.error_description });
}
