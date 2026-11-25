import { describe, expect, test } from "bun:test";
import { authorized, changesSince, ordersSince } from "../src/vercel/cron";

describe("authorized", () => {
  test("sin CRON_SECRET no corre nadie", () => {
    expect(authorized("Bearer algo", undefined)).toBe(false);
    expect(authorized("Bearer ", "")).toBe(false);
  });

  test("sólo con el Bearer exacto", () => {
    expect(authorized("Bearer s3cr3t", "s3cr3t")).toBe(true);
    expect(authorized("Bearer otro", "s3cr3t")).toBe(false);
    expect(authorized("s3cr3t", "s3cr3t")).toBe(false);
    expect(authorized(undefined, "s3cr3t")).toBe(false);
    expect(authorized(["Bearer s3cr3t"], "s3cr3t")).toBe(true);
  });
});

describe("ordersSince", () => {
  test("ayer, en UTC", () => {
    expect(ordersSince(new Date("2026-11-25T00:30:00Z"))).toBe("2026-11-24");
    expect(ordersSince(new Date("2026-12-01T12:00:00Z"))).toBe("2026-11-30");
  });
});

describe("changesSince", () => {
  test("dos horas atrás, en UTC y sin milisegundos", () => {
    expect(changesSince(new Date("2026-11-25T13:17:42.123Z"))).toBe("2026-11-25T11:17:42Z");
    expect(changesSince(new Date("2026-11-25T01:00:00Z"))).toBe("2026-11-24T23:00:00Z");
  });
});
