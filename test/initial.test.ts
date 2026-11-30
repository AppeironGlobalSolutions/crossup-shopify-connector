import { afterEach, describe, expect, test } from "bun:test";
import type { Deps } from "../src/commands/deps";
import {
  type InitialSteps,
  initial,
  initialOrdersSince,
  parseParts,
} from "../src/commands/initial";
import handler, { setupFlags } from "../src/vercel/setup";

function fakeDeps(lines: string[], scopes = ["read_products", "read_orders", "read_all_orders"]) {
  return {
    tokens: { get: async () => ({ value: "x", scopes, expiresAt: Date.now() + 60_000 }) },
    admin: {},
    ctx: {},
    log: (line: string) => lines.push(line),
    progress: () => undefined,
  } as unknown as Deps;
}

function recorder(overrides: Partial<InitialSteps> = {}) {
  const calls: string[] = [];
  const steps: InitialSteps = {
    catalog: async (_deps, send) => {
      calls.push(`catalog:${send}`);
    },
    orders: async (_deps, send, since) => {
      calls.push(`orders:${send}:${since}`);
    },
    webhooks: async (_deps, send) => {
      calls.push(`webhooks:${send}`);
    },
    ...overrides,
  };
  return { calls, steps };
}

const daysAgo = (days: number) => initialOrdersSince(new Date(), days);

describe("initialOrdersSince", () => {
  test("un año atrás, en UTC", () => {
    expect(initialOrdersSince(new Date("2026-11-30T15:00:00Z"))).toBe("2025-11-30");
    expect(initialOrdersSince(new Date("2026-03-01T00:10:00Z"))).toBe("2025-03-01");
  });
});

describe("parseParts", () => {
  test("sin valor, todas", () => {
    expect(parseParts(undefined)).toBeUndefined();
    expect(parseParts(" , ")).toBeUndefined();
  });

  test("en el orden de la carga y sin repetir", () => {
    expect(parseParts("webhooks, catalog,webhooks")).toEqual(["catalog", "webhooks"]);
    expect(parseParts("orders")).toEqual(["orders"]);
  });

  test("una parte que no existe", () => {
    expect(() => parseParts("catalogo")).toThrow("«catalogo» no existe");
  });
});

describe("initial", () => {
  test("las tres partes, en orden y con la ventana de órdenes", async () => {
    const lines: string[] = [];
    const { calls, steps } = recorder();
    await initial(fakeDeps(lines), { send: true, since: "2025-11-30" }, steps);
    expect(calls).toEqual(["catalog:true", "orders:true:2025-11-30", "webhooks:true"]);
    expect(lines[0]).toStartWith("Carga inicial 1/3 · el catálogo entero");
    expect(lines.at(-1)).toBe("Carga inicial: lista.");
  });

  test("sin since, un año atrás", async () => {
    const { calls, steps } = recorder();
    await initial(fakeDeps([]), { send: true, parts: ["orders"] }, steps);
    expect(calls).toEqual([`orders:true:${daysAgo(365)}`]);
  });

  test("sólo las partes pedidas, en el orden de la carga", async () => {
    const lines: string[] = [];
    const { calls, steps } = recorder();
    await initial(fakeDeps(lines), { send: true, parts: ["webhooks", "catalog"] }, steps);
    expect(calls).toEqual(["catalog:true", "webhooks:true"]);
    expect(lines.filter((line) => line.startsWith("Carga inicial ")).slice(0, 2)).toEqual([
      "Carga inicial 1/2 · el catálogo entero: categorías, ítems, variantes y stock",
      "Carga inicial 2/2 · los avisos de Shopify",
    ]);
  });

  test("en seco no manda y lo dice", async () => {
    const lines: string[] = [];
    const { calls, steps } = recorder();
    await initial(fakeDeps(lines), { send: false, since: daysAgo(10) }, steps);
    expect(calls.every((call) => call.includes(":false"))).toBe(true);
    expect(lines.at(-1)).toContain("--send");
  });

  test("un since inválido corta antes de empezar", async () => {
    const { calls, steps } = recorder();
    await expect(initial(fakeDeps([]), { send: true, since: "30-11-2025" }, steps)).rejects.toThrow(
      "AAAA-MM-DD",
    );
    expect(calls).toEqual([]);
  });

  test("si el catálogo falla, las órdenes no corren", async () => {
    const { calls, steps } = recorder({
      catalog: async () => {
        throw new Error("snapshot cortado");
      },
    });
    await expect(initial(fakeDeps([]), { send: true }, steps)).rejects.toThrow("snapshot cortado");
    expect(calls).toEqual([]);
  });

  test("si los avisos fallan, la carga termina igual y lo dice", async () => {
    const lines: string[] = [];
    const { calls, steps } = recorder({
      webhooks: async () => {
        throw new Error("sin acceso");
      },
    });
    await initial(fakeDeps(lines), { send: true, since: daysAgo(10) }, steps);
    expect(calls).toEqual(["catalog:true", `orders:true:${daysAgo(10)}`]);
    expect(lines.some((line) => line.includes("no se pudieron registrar (sin acceso)"))).toBe(true);
    expect(lines.at(-1)).toBe("Carga inicial: lista.");
  });

  test("avisa si faltan órdenes viejas por no tener read_all_orders", async () => {
    const lines: string[] = [];
    const { steps } = recorder();
    await initial(fakeDeps(lines, ["read_orders"]), { send: true, parts: ["orders"] }, steps);
    expect(lines.some((line) => line.includes("read_all_orders"))).toBe(true);
  });

  test("con read_all_orders, o con una ventana corta, no avisa", async () => {
    const withScope: string[] = [];
    const shortWindow: string[] = [];
    const { steps } = recorder();
    await initial(fakeDeps(withScope), { send: true, parts: ["orders"] }, steps);
    await initial(
      fakeDeps(shortWindow, ["read_orders"]),
      { send: true, parts: ["orders"], since: daysAgo(30) },
      steps,
    );
    expect([...withScope, ...shortWindow].some((line) => line.includes("AVISO"))).toBe(false);
  });
});

describe("POST /api/setup", () => {
  const original = process.env.CRON_SECRET;
  afterEach(() => {
    if (original === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = original;
  });

  function call(request: { method?: string; url?: string; auth?: string }) {
    const out: { status?: number; body?: unknown } = {};
    const res = {
      status(code: number) {
        out.status = code;
        return {
          json(body: unknown) {
            out.body = body;
          },
        };
      },
    };
    const headers = request.auth ? { authorization: request.auth } : {};
    return handler({ method: request.method, url: request.url, headers }, res).then(() => out);
  }

  test("sólo POST", async () => {
    process.env.CRON_SECRET = "s3cr3t";
    expect((await call({ method: "GET", url: "/api/setup", auth: "Bearer s3cr3t" })).status).toBe(
      405,
    );
  });

  test("sin el Bearer de CRON_SECRET, 401", async () => {
    process.env.CRON_SECRET = "s3cr3t";
    expect((await call({ method: "POST", url: "/api/setup" })).status).toBe(401);
    expect((await call({ method: "POST", url: "/api/setup", auth: "Bearer otro" })).status).toBe(
      401,
    );
    delete process.env.CRON_SECRET;
    expect((await call({ method: "POST", url: "/api/setup", auth: "Bearer " })).status).toBe(401);
  });

  test("parámetros inválidos, 400", async () => {
    process.env.CRON_SECRET = "s3cr3t";
    const bad = await call({ method: "POST", url: "/api/setup?parts=todo", auth: "Bearer s3cr3t" });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain("«todo» no existe");
  });

  test("setupFlags lee parts y since", () => {
    expect(setupFlags("/api/setup")).toEqual({});
    expect(setupFlags("/api/setup?parts=orders&since=2026-01-01")).toEqual({
      parts: ["orders"],
      since: "2026-01-01",
    });
    expect(() => setupFlags("/api/setup?since=ayer")).toThrow("AAAA-MM-DD");
  });
});
