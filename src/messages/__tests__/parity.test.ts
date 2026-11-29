import { describe, expect, it } from "vitest";

import ar from "../ar.json";
import en from "../en.json";

type Tree = { [key: string]: string | Tree };

function keys(tree: Tree, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([k, v]) =>
    typeof v === "string" ? [`${prefix}${k}`] : keys(v, `${prefix}${k}.`),
  );
}

/** {name} placeholders of a message, sorted. */
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort();

function flat(tree: Tree, prefix = ""): Record<string, string> {
  return Object.fromEntries(
    Object.entries(tree).flatMap(([k, v]) =>
      typeof v === "string" ? [[`${prefix}${k}`, v]] : Object.entries(flat(v, `${prefix}${k}.`)),
    ),
  );
}

describe("the Arabic and English catalogues", () => {
  it("hold exactly the same keys", () => {
    expect(keys(ar).sort()).toEqual(keys(en).sort());
  });

  it("use the same placeholders in both languages", () => {
    const a = flat(ar);
    const e = flat(en);
    for (const key of Object.keys(a)) {
      expect(placeholders(a[key]), key).toEqual(placeholders(e[key] ?? ""));
    }
  });

  it("leave no message empty", () => {
    for (const [key, text] of Object.entries({ ...flat(ar), ...flat(en) })) {
      expect(text.trim(), key).not.toBe("");
    }
  });
});
