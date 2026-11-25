import type { FetchLike, TokenProvider } from "./token";

interface GraphQLError {
  message: string;
  extensions?: { code?: string };
}

interface ThrottleStatus {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: GraphQLError[];
  extensions?: { cost?: { requestedQueryCost?: number; throttleStatus?: ThrottleStatus } };
}

export interface AdminOptions {
  shop: string;
  apiVersion: string;
  tokens: TokenProvider;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Cliente mínimo de la Admin GraphQL API. Reintenta 429, 5xx y THROTTLED, y
 * frena solo cuando el balde de costo queda bajo. Los mensajes de error no
 * llevan el token ni el cuerpo de la respuesta.
 */
export class ShopifyAdmin {
  readonly #url: string;
  readonly #tokens: TokenProvider;
  readonly #fetch: FetchLike;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #maxAttempts: number;

  constructor(options: AdminOptions) {
    this.#url = `https://${options.shop}.myshopify.com/admin/api/${options.apiVersion}/graphql.json`;
    this.#tokens = options.tokens;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#maxAttempts = options.maxAttempts ?? 6;
  }

  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const token = await this.#tokens.get();
      const response = await this.#fetch(this.#url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": token.value },
        body: JSON.stringify({ query, variables }),
      });

      if (response.status === 401) {
        this.#tokens.invalidate();
        if (attempt < 2) continue;
        throw new Error("Shopify respondió 401: el token no sirve para esta tienda.");
      }
      if (response.status === 429 || response.status >= 500) {
        if (attempt >= this.#maxAttempts) {
          throw new Error(`Shopify respondió ${response.status} ${attempt} veces seguidas.`);
        }
        await this.#sleep(backoff(attempt, response.headers.get("retry-after")));
        continue;
      }
      if (!response.ok) {
        throw new Error(`Shopify respondió ${response.status} a la consulta GraphQL.`);
      }

      const json = (await response.json()) as GraphQLResponse<T>;
      const throttle = json.extensions?.cost?.throttleStatus;
      if (json.errors?.some((error) => error.extensions?.code === "THROTTLED")) {
        if (attempt >= this.#maxAttempts) throw new Error("Shopify sigue frenando (THROTTLED).");
        await this.#sleep(waitForBudget(json.extensions?.cost?.requestedQueryCost, throttle));
        continue;
      }
      if (json.errors && json.errors.length > 0) {
        throw new Error(`GraphQL: ${json.errors.map((error) => error.message).join("; ")}`);
      }
      if (json.data === undefined) throw new Error("GraphQL respondió sin data.");

      // La próxima consulta necesita su costo pedido disponible en el balde.
      const cost = json.extensions?.cost?.requestedQueryCost;
      if (throttle && cost !== undefined && throttle.currentlyAvailable < cost) {
        await this.#sleep(waitForBudget(cost, throttle));
      }
      return json.data;
    }
  }
}

function backoff(attempt: number, retryAfter: string | null): number {
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  return Math.min(500 * 2 ** (attempt - 1), 10_000);
}

function waitForBudget(needed: number | undefined, throttle: ThrottleStatus | undefined): number {
  if (!throttle || !needed || throttle.restoreRate <= 0) return 1000;
  const missing = Math.max(0, needed - throttle.currentlyAvailable);
  return Math.ceil((missing / throttle.restoreRate) * 1000) + 100;
}
