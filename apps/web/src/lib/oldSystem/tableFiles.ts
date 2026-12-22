/**
 * Reading a spreadsheet file into rows of text, whatever the old system saved it as: a CSV, an "Excel" file that is really an HTML table
 * (what "Export to Excel" writes in many school systems, `.xls`), or a real Excel workbook (`.xlsx`, its first sheet). Nothing here talks to
 * the network or needs a DOM, so it runs the same in the browser and in the tests.
 */

/** Undoes a raw DEFLATE stream (an `.xlsx` is a zip of DEFLATE-compressed XML files). */
export type Inflate = (data: Uint8Array) => Promise<Uint8Array>;

/** The browser's own DEFLATE reader (every current browser and Node 20+ has `DecompressionStream("deflate-raw")`). */
export const browserInflate: Inflate = async (data) => {
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

/** A file this reader cannot make rows of, with the reason in words for the person who chose it. */
export class UnreadableFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnreadableFileError";
  }
}

/** The rows of a spreadsheet file: an `.xlsx` workbook (first sheet), an HTML table saved as `.xls`, or CSV text. */
export async function readTableFile(bytes: Uint8Array, inflate: Inflate = browserInflate): Promise<string[][]> {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return readXlsx(bytes, inflate);
  }
  if (bytes.length >= 8 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new UnreadableFileError("This is an old binary Excel file (.xls from Excel 97-2003). Open it in Excel and save it as .xlsx or CSV, then choose it again.");
  }
  const text = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
  if (/<table[\s>]/i.test(text)) return parseHtmlTable(text);
  return parseCsvText(text);
}

// ---------------------------------------------------------------- CSV

/** RFC 4180 CSV: quoted fields may hold commas, quotes ("") and line breaks. Blank lines are left out. Cells are trimmed. */
export function parseCsvText(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  const pushRow = () => {
    row.push(cell);
    if (row.some((c) => c.trim() !== "")) rows.push(row.map((c) => c.trim()));
    row = [];
    cell = "";
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (s[i + 1] === "\n") i++;
      pushRow();
    } else if (ch === "\n") pushRow();
    else cell += ch;
  }
  if (cell !== "" || row.length > 0) pushRow();
  return rows;
}

// ---------------------------------------------------------------- HTML table (".xls" written as HTML)

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Turns `&amp;`, `&#39;`, `&#x27;` and friends back into the characters they stand for. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** The first table of an HTML document, a row per `<tr>`, a cell per `<th>`/`<td>`, tags taken out and spaces tidied. */
export function parseHtmlTable(html: string): string[][] {
  const start = html.search(/<table[\s>]/i);
  if (start < 0) return [];
  const end = html.toLowerCase().indexOf("</table>", start);
  const table = html.slice(start, end < 0 ? undefined : end);
  const rows: string[][] = [];
  for (const tr of table.split(/<tr[\s>]/i).slice(1)) {
    const cells: string[] = [];
    const cellRe = /<t([hd])(?:\s[^>]*)?>([\s\S]*?)(?=<t[hd][\s>]|<\/tr>|$)/gi;
    let m: RegExpExecArray | null;
    while ((m = cellRe.exec(tr)) !== null) {
      const inner = m[2]!.replace(/<\/t[hd]>[\s\S]*$/i, "");
      cells.push(decodeEntities(inner.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim());
    }
    if (cells.some((c) => c !== "")) rows.push(cells);
  }
  return rows;
}

// ---------------------------------------------------------------- XLSX (a zip of XML files)

function u16(b: Uint8Array, at: number): number {
  return b[at]! | (b[at + 1]! << 8);
}
function u32(b: Uint8Array, at: number): number {
  return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

/** The files listed in a zip's central directory. Zip64 and encrypted zips are refused (an Excel file is neither). */
function zipEntries(b: Uint8Array): Map<string, ZipEntry> {
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) {
    if (u32(b, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new UnreadableFileError("This file looks like an Excel workbook but it is damaged (no zip directory).");
  const count = u16(b, eocd + 10);
  let at = u32(b, eocd + 16);
  const entries = new Map<string, ZipEntry>();
  const decoder = new TextDecoder("utf-8");
  for (let n = 0; n < count; n++) {
    if (at + 46 > b.length || u32(b, at) !== 0x02014b50) throw new UnreadableFileError("This Excel workbook is damaged (bad zip directory).");
    const flags = u16(b, at + 8);
    const method = u16(b, at + 10);
    const compressedSize = u32(b, at + 20);
    const nameLen = u16(b, at + 28);
    const extraLen = u16(b, at + 30);
    const commentLen = u16(b, at + 32);
    const localOffset = u32(b, at + 42);
    const name = decoder.decode(b.subarray(at + 46, at + 46 + nameLen));
    if (flags & 1) throw new UnreadableFileError("This Excel workbook is password-protected. Save a copy without a password and choose that.");
    if (compressedSize === 0xffffffff || localOffset === 0xffffffff) throw new UnreadableFileError("This Excel workbook is too large to read here. Save it as CSV and choose that.");
    entries.set(name, { name, method, compressedSize, localOffset });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function zipRead(b: Uint8Array, e: ZipEntry, inflate: Inflate): Promise<string> {
  const at = e.localOffset;
  if (u32(b, at) !== 0x04034b50) throw new UnreadableFileError("This Excel workbook is damaged (bad zip entry).");
  const start = at + 30 + u16(b, at + 26) + u16(b, at + 28);
  const raw = b.subarray(start, start + e.compressedSize);
  let data: Uint8Array;
  if (e.method === 0) data = raw;
  else if (e.method === 8) data = await inflate(raw);
  else throw new UnreadableFileError("This Excel workbook uses a compression this page cannot read. Save it as CSV and choose that.");
  return new TextDecoder("utf-8").decode(data);
}

/** The value of attribute `name` in an XML start tag's text (`<c r="B2" t="s">` -> "B2"), or null. */
function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`).exec(tag) ?? new RegExp(`\\s${name}\\s*=\\s*'([^']*)'`).exec(tag);
  return m ? decodeEntities(m[1]!) : null;
}

/** The text of every `<t>` in a piece of XML (rich text has several runs), joined. */
function textRuns(xml: string): string {
  let out = "";
  const re = /<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>|<(?:\w+:)?t(?:\s[^>]*)?\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out += decodeEntities(m[1] ?? "");
  return out;
}

/** "B" -> 1, "AA" -> 26: the 0-based column of a cell reference. */
export function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function resolveTarget(target: string): string {
  const t = target.replace(/^\/+/, "");
  return t.startsWith("xl/") ? t : `xl/${t}`;
}

/** The first sheet of an `.xlsx` workbook as rows of text (numbers as Excel stored them; empty rows left out). */
export async function readXlsx(bytes: Uint8Array, inflate: Inflate = browserInflate): Promise<string[][]> {
  const entries = zipEntries(bytes);
  const get = async (name: string): Promise<string | null> => {
    const e = entries.get(name);
    return e ? zipRead(bytes, e, inflate) : null;
  };
  const workbook = await get("xl/workbook.xml");
  if (!workbook) throw new UnreadableFileError("This zip file is not an Excel workbook.");
  const firstSheet = /<(?:\w+:)?sheet\s[^>]*>/.exec(workbook)?.[0];
  const relId = firstSheet ? (attr(firstSheet, "r:id") ?? attr(firstSheet, "id")) : null;
  let sheetPath = "xl/worksheets/sheet1.xml";
  const rels = await get("xl/_rels/workbook.xml.rels");
  if (rels && relId) {
    for (const m of rels.matchAll(/<Relationship\s[^>]*>/g)) {
      if (attr(m[0], "Id") === relId) {
        const target = attr(m[0], "Target");
        if (target) sheetPath = resolveTarget(target);
      }
    }
  }
  const shared: string[] = [];
  const sst = await get("xl/sharedStrings.xml");
  if (sst) for (const m of sst.matchAll(/<(?:\w+:)?si>([\s\S]*?)<\/(?:\w+:)?si>/g)) shared.push(textRuns(m[1]!));
  const sheet = await get(sheetPath);
  if (!sheet) throw new UnreadableFileError("This Excel workbook has no sheet to read.");

  const rows: string[][] = [];
  // An empty row can be written as `<row r="5"/>`: the start tag must not end in "/>", or it would swallow the next row's cells.
  for (const rowMatch of sheet.matchAll(/<(?:\w+:)?row(?:\s[^>]*?)?(?<!\/)>([\s\S]*?)<\/(?:\w+:)?row>/g)) {
    const cells: string[] = [];
    let next = 0;
    for (const c of rowMatch[1]!.matchAll(/<(?:\w+:)?c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const tag = `<c${c[1] ?? ""}>`;
      const ref = attr(tag, "r");
      const col = ref ? columnIndex(ref) : next;
      next = col + 1;
      const type = attr(tag, "t");
      const body = c[2] ?? "";
      const v = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(body)?.[1];
      let value: string;
      if (type === "s") value = v != null ? (shared[Number(v)] ?? "") : "";
      else if (type === "inlineStr") value = textRuns(body);
      else if (type === "b") value = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
      else value = v != null ? decodeEntities(v) : "";
      while (cells.length < col) cells.push("");
      cells[col] = value.trim();
    }
    if (cells.some((x) => x !== "")) rows.push(cells);
  }
  return rows;
}
