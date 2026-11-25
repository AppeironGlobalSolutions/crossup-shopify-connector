import type { CatalogContext } from "../mapping/catalog";
import type { ShopifyAdmin } from "../shopify/admin";
import type { TokenProvider } from "../shopify/token";

export interface Deps {
  tokens: TokenProvider;
  admin: ShopifyAdmin;
  ctx: CatalogContext;
  log: (line: string) => void;
  progress: (message: string) => void;
}

export function count<T>(values: T[], key: (value: T) => string): Record<string, number> {
  const result: Record<string, number> = {};
  for (const value of values) {
    const k = key(value);
    result[k] = (result[k] ?? 0) + 1;
  }
  return result;
}

export function formatCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([key, value]) => `${key} ${value}`)
    .join(" · ");
}

export function topReasons(reasons: Record<string, number>, limit = 5): string[] {
  return Object.entries(reasons)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([reason, value]) => `${value} × ${reason}`);
}
