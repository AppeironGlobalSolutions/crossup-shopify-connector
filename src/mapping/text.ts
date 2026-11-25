import type { Media, Money } from "@crossup/connector";
import type { ImageNode } from "../shopify/types";

export function text(value: string | null | undefined): string {
  return (value ?? "").trim();
}

export function localized(language: string, value: string): Record<string, string> | undefined {
  return value ? { [language]: value } : undefined;
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

export function decimal(value: string | number | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const raw = typeof value === "number" ? String(value) : value.trim();
  return DECIMAL.test(raw) ? raw : undefined;
}

export function money(amount: string | null | undefined, currency: string): Money | undefined {
  const value = decimal(amount);
  const code = text(currency).toUpperCase();
  if (value === undefined || !/^[A-Z]{3}$/.test(code)) return undefined;
  return { amount: value, currency: code };
}

export function compareDecimals(a: string, b: string): number {
  return Math.sign(Number(a) - Number(b));
}

export function isAbsoluteUrl(value: string): boolean {
  return /^https?:\/\/[^\s/]+/.test(value);
}

export function mediaOf(language: string, nodes: ImageNode[]): Media[] | undefined {
  const result: Media[] = [];
  for (const node of nodes) {
    const url = text(node.image?.url);
    if (!isAbsoluteUrl(url)) continue;
    const alt = localized(language, text(node.image?.altText));
    result.push(alt ? { url, alt } : { url });
  }
  return result.length > 0 ? result : undefined;
}

export function uniqueTexts(values: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    const clean = text(value);
    if (clean) seen.add(clean);
  }
  return [...seen];
}
