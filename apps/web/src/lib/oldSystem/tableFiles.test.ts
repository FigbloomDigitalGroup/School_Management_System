import { deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { browserInflate, columnIndex, decodeEntities, parseCsvText, parseHtmlTable, readTableFile, UnreadableFileError, type Inflate } from "./tableFiles";

const nodeInflate: Inflate = async (d) => new Uint8Array(inflateRawSync(d));
const utf8 = (s: string) => new TextEncoder().encode(s);

/** A zip written the way Excel does (DEFLATE, or stored when `store` is set), for the reader to take apart. */
function zip(files: Record<string, string>, store = false): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = utf8(name);
    const raw = utf8(text);
    const data = store ? raw : new Uint8Array(deflateRawSync(raw));
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, store ? 0 : 8, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    const dir = new Uint8Array(46 + nameBytes.length);
    const dv = new DataView(dir.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(10, store ? 0 : 8, true);
    dv.setUint32(20, data.length, true);
    dv.setUint32(24, raw.length, true);
    dv.setUint16(28, nameBytes.length, true);
    dv.setUint32(42, offset, true);
    dir.set(nameBytes, 46);
    parts.push(local, data);
    central.push(dir);
    offset += local.length + data.length;
  }
  const dirSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, dirSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, eocd];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const WORKBOOK = `<?xml version="1.0"?><workbook xmlns="x" xmlns:r="y"><sheets><sheet name="Transport Report" sheetId="1" r:id="rId1"/></sheets></workbook>`;
const RELS = `<Relationships><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/></Relationships>`;
const SHARED = `<sst><si><t>ADM</t></si><si><t>Way</t></si><si><r><t>CHIEF"S CAMP,</t></r><r><t xml:space="preserve"> SHOOTERS</t></r></si><si><t>Both Ways</t></si><si><t>A &amp; B</t></si></sst>`;
const SHEET = `<worksheet><sheetData>
  <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
  <row r="2"/>
  <row r="3"><c r="A3" t="inlineStr"><is><t>T-001</t></is></c><c r="B3" t="s"><v>2</v></c><c r="C3" t="s"><v>3</v></c><c r="D3"><v>4000</v></c><c r="E3" s="1"/></row>
  <row r="4"><c r="A4" t="s"><v>4</v></c><c r="B4" t="b"><v>1</v></c><c r="AA4" t="str"><v>far</v></c></row>
</sheetData></worksheet>`;

describe("readTableFile: .xlsx", () => {
  const files = { "xl/workbook.xml": WORKBOOK, "xl/_rels/workbook.xml.rels": RELS, "xl/sharedStrings.xml": SHARED, "xl/worksheets/sheet1.xml": SHEET };

  it("reads the first sheet: shared strings (rich text joined), inline strings, numbers, booleans, gaps kept in place, empty rows left out", async () => {
    const rows = await readTableFile(zip(files), nodeInflate);
    expect(rows[0]).toEqual(["ADM", "", "Way"]);
    expect(rows[1]).toEqual(["T-001", 'CHIEF"S CAMP, SHOOTERS', "Both Ways", "4000", ""]);
    expect(rows[2]![0]).toBe("A & B");
    expect(rows[2]![1]).toBe("TRUE");
    expect(rows[2]![26]).toBe("far");
    expect(rows).toHaveLength(3);
  });

  it("reads a stored (uncompressed) workbook too", async () => {
    expect((await readTableFile(zip(files, true), nodeInflate))[0]).toEqual(["ADM", "", "Way"]);
  });

  it("decompresses with the browser's own DecompressionStream", async () => {
    expect((await readTableFile(zip(files)))[1]![0]).toBe("T-001");
    expect(await browserInflate(new Uint8Array(deflateRawSync(utf8("hello"))))).toEqual(utf8("hello"));
  });

  it("refuses a zip that is not a workbook, a damaged one and an old binary .xls, in words", async () => {
    await expect(readTableFile(zip({ "a.txt": "x" }), nodeInflate)).rejects.toThrow(/not an Excel workbook/);
    await expect(readTableFile(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]), nodeInflate)).rejects.toBeInstanceOf(UnreadableFileError);
    await expect(readTableFile(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), nodeInflate)).rejects.toThrow(/save it as \.xlsx or CSV/);
  });
});

describe("readTableFile: an HTML table saved as .xls", () => {
  const html = `\uFEFF<html><head><meta charset="UTF-8"></head><body><table><thead><tr><th>#</th><th>ADM No</th><th style='background-color:#f5f6fa;'>Remedial (Grade 4 &amp; 5) (Billed)</th></tr></thead>
    <tbody><tr><td>1</td><td>LJA/5412046</td><td><strong>1500</strong></td></tr><tr><td>2</td><td>Marianna  Melchior</td><td>MIHANG'O AREA &#39;x&#39;</td></tr></tbody></table></body></html>`;

  it("reads every row and cell, tags out, entities decoded, spaces tidied", async () => {
    expect(await readTableFile(utf8(html))).toEqual([
      ["#", "ADM No", "Remedial (Grade 4 & 5) (Billed)"],
      ["1", "LJA/5412046", "1500"],
      ["2", "Marianna Melchior", "MIHANG'O AREA 'x'"],
    ]);
  });

  it("parseHtmlTable reads only the first table and gives nothing for a page with none", () => {
    expect(parseHtmlTable("<table><tr><td>a</td></tr></table><table><tr><td>b</td></tr></table>")).toEqual([["a"]]);
    expect(parseHtmlTable("<p>no table</p>")).toEqual([]);
  });
});

describe("readTableFile: CSV", () => {
  it("reads quoted commas, quotes, line breaks inside quotes, a BOM and CRLF; blank lines are left out", async () => {
    const csv = '\uFEFFadmission_no,full_name,note\r\nA1,"Kamau, Peter","said ""hi"""\r\n\r\nA2,Wanjiku,"two\nlines"\r\n';
    expect(await readTableFile(utf8(csv))).toEqual([
      ["admission_no", "full_name", "note"],
      ["A1", "Kamau, Peter", 'said "hi"'],
      ["A2", "Wanjiku", "two\nlines"],
    ]);
  });

  it("keeps empty cells and a last row without a line break", () => {
    expect(parseCsvText("a,,c\n1,2,")).toEqual([["a", "", "c"], ["1", "2", ""]]);
  });
});

describe("helpers", () => {
  it("columnIndex", () => {
    expect(columnIndex("A1")).toBe(0);
    expect(columnIndex("Z9")).toBe(25);
    expect(columnIndex("AA4")).toBe(26);
  });

  it("decodeEntities leaves an unknown entity as written", () => {
    expect(decodeEntities("&amp;&lt;&gt;&quot;&#x41;&#66;&nbsp;&bogus;")).toBe('&<>"AB &bogus;');
  });
});
