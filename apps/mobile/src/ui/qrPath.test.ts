import { describe, expect, it } from "vitest";
import { encodeQrMatrix } from "@figbloom/shared";
import { pathFromModules, QR_QUIET_ZONE, qrDrawing } from "./qrPath";

/** Reads a path made of `M x,y h<len> v1 h-<len> z` runs back into a grid, to compare with the matrix it came from. */
function paint(d: string, size: number): boolean[][] {
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  for (const m of d.matchAll(/M(\d+),(\d+)h(\d+)v1h-(\d+)z/g)) {
    const [x, y, len] = [Number(m[1]), Number(m[2]), Number(m[3])];
    expect(Number(m[4])).toBe(len);
    for (let i = 0; i < len; i++) grid[y!]![x! + i] = true;
  }
  return grid;
}

describe("pathFromModules", () => {
  it("draws a horizontal run of dark modules as one rectangle, offset by the quiet zone", () => {
    const { d, viewBoxSize } = pathFromModules([
      [true, true, false],
      [false, true, false],
      [true, false, true],
    ]);
    expect(viewBoxSize).toBe(3 + 2 * QR_QUIET_ZONE);
    expect(d).toBe("M4,4h2v1h-2zM5,5h1v1h-1zM4,6h1v1h-1zM6,6h1v1h-1z");
  });

  it("draws nothing for an empty grid", () => {
    expect(pathFromModules([[false, false], [false, false]]).d).toBe("");
  });
});

describe("qrDrawing", () => {
  it("paints exactly the dark modules of the shared encoder's matrix", () => {
    const uri = "otpauth://totp/Figbloom:grace%40kijani.sc.ke?secret=JBSWY3DPEHPK3PXP&issuer=Figbloom";
    const matrix = encodeQrMatrix(uri);
    const drawing = qrDrawing(uri)!;
    expect(drawing.viewBoxSize).toBe(matrix.size + 2 * QR_QUIET_ZONE);
    const painted = paint(drawing.d, drawing.viewBoxSize);
    for (let r = 0; r < matrix.size; r++) {
      for (let c = 0; c < matrix.size; c++) {
        expect(painted[r + QR_QUIET_ZONE]![c + QR_QUIET_ZONE]).toBe(matrix.modules[r]![c]);
      }
    }
    // The quiet zone stays blank.
    expect(painted[0]!.some(Boolean)).toBe(false);
    expect(painted.every((row) => !row[0])).toBe(true);
  });

  it("is null, not an error, when the text is longer than the encoder takes", () => {
    expect(qrDrawing("x".repeat(300))).toBeNull();
  });
});
