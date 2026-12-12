import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { DeleteAccountCard, DeleteAccountModal } from "./DeleteAccountCard";

const text = (markup: string) =>
  markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("DeleteAccountCard", () => {
  it("explains account deactivation and school record retention with a Delete my account button", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(DeleteAccountCard)));
    const t = text(html);
    expect(t).toContain("Delete account");
    expect(t).toContain("fee receipts, attendance registers, and exam marks");
    expect(t).toContain("Delete my account…");
  });

  it("renders the confirmation modal requiring DELETE and optional reason", () => {
    const html = renderToStaticMarkup(
      createElement(DeleteAccountModal, { onClose: () => {}, onDeleted: () => {} }),
    );
    const t = text(html);
    expect(t).toContain("Delete your account?");
    expect(t).toContain("Type DELETE to confirm");
    expect(t).toContain("Reason (optional)");
    expect(html).toContain('disabled=""');
  });
});
