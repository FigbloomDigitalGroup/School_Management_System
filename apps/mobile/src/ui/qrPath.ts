import { encodeQrMatrix } from "@figbloom/shared";

/** The blank border a scanner needs around a QR code, in modules (the standard asks for four). */
export const QR_QUIET_ZONE = 4;

export interface QrDrawing {
  /** Side of the square viewBox, in modules, quiet zone included. */
  viewBoxSize: number;
  /** One SVG path of every dark module, a row run at a time. */
  d: string;
}

/**
 * Turns a matrix of dark and light modules into one SVG path: each horizontal run of dark modules is a single
 * rectangle (`M x,y h<len> v1 h-<len> z`), which keeps a version-9 code to a few kilobytes of path.
 */
export function pathFromModules(modules: boolean[][], quiet = QR_QUIET_ZONE): QrDrawing {
  const n = modules.length;
  const parts: string[] = [];
  for (let r = 0; r < n; r++) {
    const row = modules[r]!;
    let c = 0;
    while (c < n) {
      if (!row[c]) { c++; continue; }
      let end = c;
      while (end < n && row[end]) end++;
      const len = end - c;
      parts.push(`M${c + quiet},${r + quiet}h${len}v1h-${len}z`);
      c = end;
    }
  }
  return { viewBoxSize: n + quiet * 2, d: parts.join("") };
}

/**
 * The drawing of a QR code for `value`, from the shared zero-dependency encoder (packages/shared/src/api/qrCode.ts), or
 * null when the text is longer than the encoder takes (230 bytes): the setup key beside it always works.
 */
export function qrDrawing(value: string): QrDrawing | null {
  try {
    return pathFromModules(encodeQrMatrix(value).modules);
  } catch {
    return null;
  }
}
