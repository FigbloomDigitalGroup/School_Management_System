import { describe, expect, it } from "vitest";
import { NAV, type Role } from "@figbloom/shared";
import { GLYPH } from "../components/Icon";

const ROLES = Object.keys(NAV) as Role[];

// Collapsed to icons, the sidebar is a column of glyphs and nothing else. A page that borrowed another page's icon (four of a school
// admin's pages were all "people", five were all the same square) cannot be told from it there.
describe("the console menus' icons", () => {
  it("name a glyph that exists, since an unknown name is drawn as an empty box", () => {
    for (const role of ROLES) {
      for (const item of NAV[role]) expect(GLYPH[item.icon], `${role}: ${item.label} (${item.icon})`).toBeTruthy();
    }
  });

  it("never give two entries of one menu the same glyph", () => {
    for (const role of ROLES) {
      const seen = new Map<string, string>();
      for (const item of NAV[role]) {
        const glyph = GLYPH[item.icon]!;
        expect(seen.get(glyph), `${role}: ${item.label} draws the same glyph as ${seen.get(glyph)}`).toBeUndefined();
        seen.set(glyph, item.label);
      }
    }
  });

  it("never draw two different icon names the menus use as one glyph", () => {
    const names = [...new Set(ROLES.flatMap((role) => NAV[role].map((item) => item.icon)))];
    const byGlyph = new Map<string, string>();
    for (const name of names) {
      const glyph = GLYPH[name]!;
      expect(byGlyph.get(glyph), `"${name}" and "${byGlyph.get(glyph)}" are both drawn as ${glyph}`).toBeUndefined();
      byGlyph.set(glyph, name);
    }
  });
});
