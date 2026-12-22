import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { NemisLearnerRow } from "@figbloom/shared";

vi.mock("../../lib/sessionContext", () => ({
  useTenantSession: () => ({ tenant: { id: "t1", slug: "kijani", country: "KE" } }),
}));

import {
  ArrearsCarryForwardModal,
  ArrearsImportModal,
  DataRetentionCard,
  allowedExeatTransitions,
  nemisCsv,
} from "./SchoolOperations";

const stripHtml = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("nemisCsv", () => {
  it("exports header and RFC-4180 escaped learner fields", () => {
    const rows: NemisLearnerRow[] = [
      {
        id: "l1",
        admission_no: "ADM-001",
        full_name: 'Mwangi, "Junior"',
        gender: "M",
        date_of_birth: "2012-03-04",
        upi_no: "UPI-999",
        birth_cert_no: null,
        nemis_synced_at: null,
      },
    ];
    const csv = nemisCsv(rows);
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("admission_no,full_name,gender,date_of_birth,upi_no,birth_cert_no,nemis_synced_at");
    expect(lines[1]).toBe('ADM-001,"Mwangi, ""Junior""",M,2012-03-04,UPI-999,,');
  });
});

describe("allowedExeatTransitions", () => {
  it("matches backend workflow state transitions", () => {
    expect(allowedExeatTransitions("requested")).toEqual(["approved", "rejected", "cancelled"]);
    expect(allowedExeatTransitions("approved")).toEqual(["out", "cancelled"]);
    expect(allowedExeatTransitions("out")).toEqual(["returned"]);
    expect(allowedExeatTransitions("rejected")).toEqual([]);
    expect(allowedExeatTransitions("returned")).toEqual([]);
    expect(allowedExeatTransitions("cancelled")).toEqual([]);
  });
});

describe("FIG-1883 standalone web cards and modals", () => {
  it("renders DataRetentionCard shell", () => {
    const html = stripHtml(renderToStaticMarkup(createElement(DataRetentionCard, { tenantId: "t1" })));
    expect(html).toContain("Data retention policy");
    expect(html).toContain("anonymised in place");
    expect(html).toContain("Full school data export");
    expect(html).toContain("one sheet per area");
  });

  it("renders ArrearsCarryForwardModal only when open", () => {
    const closed = renderToStaticMarkup(
      createElement(ArrearsCarryForwardModal, {
        open: false,
        onClose: () => {},
        tenantId: "t1",
        currentTermId: "term-2",
        country: "KE",
        onDone: () => {},
      }),
    );
    expect(closed).toBe("");

    const opened = stripHtml(
      renderToStaticMarkup(
        createElement(ArrearsCarryForwardModal, {
          open: true,
          onClose: () => {},
          tenantId: "t1",
          currentTermId: "term-2",
          country: "KE",
          onDone: () => {},
        }),
      ),
    );
    expect(opened).toContain("Carry forward arrears");
  });

  it("renders ArrearsImportModal only when open", () => {
    const closed = renderToStaticMarkup(
      createElement(ArrearsImportModal, {
        open: false,
        onClose: () => {},
        tenantId: "t1",
        currentTermId: "term-2",
        country: "KE",
        onDone: () => {},
      }),
    );
    expect(closed).toBe("");

    const opened = stripHtml(
      renderToStaticMarkup(
        createElement(ArrearsImportModal, {
          open: true,
          onClose: () => {},
          tenantId: "t1",
          currentTermId: "term-2",
          country: "KE",
          onDone: () => {},
        }),
      ),
    );
    expect(opened).toContain("Import arrears (CSV)");
  });
});
