import { describe, expect, test } from "bun:test";
import { TokenProvider } from "../src/shopify/token";

const credentials = { clientId: "id-de-prueba", clientSecret: "secreto-de-prueba-no-real" };

function fakeFetch(responses: { status: number; body: unknown }[]) {
  const calls: { url: string; body: string }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, body: String(init?.body ?? "") });
    const next = responses.shift() ?? { status: 500, body: {} };
    return new Response(JSON.stringify(next.body), { status: next.status });
  };
  return { calls, fetchImpl };
}

describe("token por client credentials", () => {
  test("lo pide una vez y lo reutiliza mientras falten más de 5 minutos", async () => {
    let now = 1_000_000;
    const { calls, fetchImpl } = fakeFetch([
      { status: 200, body: { access_token: "t1", scope: "read_products", expires_in: 86399 } },
      { status: 200, body: { access_token: "t2", scope: "read_products", expires_in: 86399 } },
    ]);
    const tokens = new TokenProvider("tienda-ejemplo", credentials, fetchImpl, () => now);
    expect((await tokens.get()).value).toBe("t1");
    expect((await tokens.get()).value).toBe("t1");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://tienda-ejemplo.myshopify.com/admin/oauth/access_token");
    expect(calls[0]?.body).toContain("grant_type=client_credentials");
    now += 86399 * 1000 - 4 * 60_000;
    expect((await tokens.get()).value).toBe("t2");
    expect(calls).toHaveLength(2);
  });

  test("un error no muestra el secreto", async () => {
    const { fetchImpl } = fakeFetch([
      {
        status: 400,
        body: {
          error: "shop_not_permitted",
          error_description: "no",
          echo: credentials.clientSecret,
        },
      },
    ]);
    const tokens = new TokenProvider("tienda-ejemplo", credentials, fetchImpl);
    const error = await tokens.get().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("shop_not_permitted");
    expect(message).not.toContain(credentials.clientSecret);
  });
});
