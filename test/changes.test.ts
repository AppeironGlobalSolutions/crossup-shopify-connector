import { describe, expect, test } from "bun:test";
import { changes } from "../src/commands/changes";
import type { Deps } from "../src/commands/deps";
import { updatedSinceQuery } from "../src/sync";
import { ctx, product } from "./fixtures";

describe("updatedSinceQuery", () => {
  test("filtra por updated_at, con la hora entre comillas", () => {
    expect(updatedSinceQuery("2026-11-25T11:17:42Z")).toBe("updated_at:>='2026-11-25T11:17:42Z'");
  });
});

function fakeDeps(pages: unknown[][]) {
  const lines: string[] = [];
  const variables: Record<string, unknown>[] = [];
  let call = 0;
  const admin = {
    query: async (_query: string, vars: Record<string, unknown> = {}) => {
      variables.push(vars);
      const nodes = pages[call] ?? [];
      call++;
      return {
        products: { nodes, pageInfo: { hasNextPage: call < pages.length, endCursor: `c${call}` } },
      };
    },
  };
  const deps = {
    tokens: {},
    admin,
    ctx,
    log: (line: string) => lines.push(line),
    progress: () => undefined,
  } as unknown as Deps;
  return { deps, lines, variables };
}

describe("changes", () => {
  test("lee sólo lo que cambió y, en seco, no manda nada", async () => {
    const { deps, lines, variables } = fakeDeps([[product()], [product()]]);
    await changes(deps, { send: false, since: "2026-11-25T11:17:42Z" });
    expect(variables).toHaveLength(2);
    expect(variables[0]?.query).toBe("updated_at:>='2026-11-25T11:17:42Z'");
    expect(variables[1]?.after).toBe("c1");
    expect(lines[0]).toBe("Shopify: 2 productos actualizados desde 2026-11-25T11:17:42Z");
    expect(lines[lines.length - 1]).toContain("Modo seco");
  });

  test("pide una hora UTC, no una fecha", async () => {
    const { deps } = fakeDeps([[]]);
    await expect(changes(deps, { send: false, since: "2026-11-25" })).rejects.toThrow(
      "AAAA-MM-DDTHH:MM:SSZ",
    );
  });
});
