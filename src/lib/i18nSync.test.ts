import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import ja from "../locales/ja.json";
import zh from "../locales/zh.json";

const namespaces = Object.keys(en);

describe("locale key parity", () => {
  it("topics, folders, commands and errors have matching keys in en / zh / ja", () => {
    for (const ns of ["topics", "triage", "sidebar", "commandPalette", "error"]) {
      const reference = Object.keys((en as Record<string, object>)[ns]).sort();
      expect(Object.keys((zh as Record<string, object>)[ns]).sort()).toEqual(reference);
      expect(Object.keys((ja as Record<string, object>)[ns]).sort()).toEqual(reference);
    }
  });

  it("every top-level namespace exists in all three locales", () => {
    for (const lang of [zh, ja]) {
      expect(Object.keys(lang).sort()).toEqual(namespaces.sort());
    }
  });
});
