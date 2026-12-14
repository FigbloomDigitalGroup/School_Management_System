import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EMPTY_MPESA_FORM, type MpesaConnection } from "@figbloom/shared";
import { MpesaConnectionView, type MpesaConnectionViewProps } from "./MpesaConnectionView";
import { mpesaStripCopy } from "./MpesaConnectionStrip";

const conn = (o: Partial<MpesaConnection> = {}): MpesaConnection => ({
  available: true, connected: false, shortcode_kind: null, shortcode: null, environment: null, verified: false, verified_at: null,
  last_test_outcome: null, last_tested_at: null, updated_at: null, ...o,
});
const saved = (o: Partial<MpesaConnection> = {}) =>
  conn({ connected: true, shortcode_kind: "paybill", shortcode: "522533", environment: "production", updated_at: "2026-12-14T08:00:00.000Z", ...o });
const ready = () => saved({ verified: true, verified_at: "2026-12-14T08:05:00.000Z", last_test_outcome: "ok", last_tested_at: "2026-12-14T08:05:00.000Z" });

const html = (p: Partial<MpesaConnectionViewProps> = {}) =>
  renderToStaticMarkup(createElement(MpesaConnectionView, {
    connection: conn(), form: EMPTY_MPESA_FORM, errors: {}, busy: null, testResult: null,
    onChange: () => {}, onSave: () => {}, onTest: () => {}, onDisconnect: () => {}, ...p,
  }));

const buttonLabels = (markup: string) => [...markup.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
const inputTypes = (markup: string) => Object.fromEntries([...markup.matchAll(/<input[^>]*\bid="([^"]+)"[^>]*>/g)].map((m) => [m[1], /type="([^"]+)"/.exec(m[0])?.[1] ?? "text"]));

describe("a school that has not connected", () => {
  const out = html();

  it("says so, offers the form and no test or disconnect", () => {
    expect(out).toContain("Not connected");
    expect(out).toContain("Your paybill and Daraja keys");
    expect(buttonLabels(out)).toContain("Save and test");
    expect(buttonLabels(out)).not.toContain("Test connection");
    expect(buttonLabels(out)).not.toContain("Disconnect");
    expect(out).not.toContain("Last tested");
  });

  it("asks for the paybill, the environment and the three secrets, and masks the secrets", () => {
    expect(inputTypes(out)).toEqual({
      "mpesa-shortcode": "text",
      "mpesa-consumer-key": "password",
      "mpesa-consumer-secret": "password",
      "mpesa-passkey": "password",
    });
    expect(out).toContain('id="mpesa-environment"');
    expect(out).toContain("Live (production)");
    expect(out).toContain("Testing (sandbox)");
    // the browser is told not to offer a saved password for these
    expect(out.match(/autoComplete="new-password"/g)).toHaveLength(3);
  });

  it("says where the money goes and that Figbloom does not hold it", () => {
    expect(out).toContain("goes straight to this paybill");
    expect(out).toContain("Figbloom never holds it");
  });

  it("does not call the Testing environment harmless", () => {
    expect(out).toContain("Testing (sandbox)");
    expect(html({ form: { ...EMPTY_MPESA_FORM, environment: "sandbox" } })).toContain("can still take real money from a real phone");
  });

  it("explains where to find the keys", () => {
    expect(out).toContain("Where do I find these?");
    expect(out).toContain("developer.safaricom.co.ke");
    expect(out).toContain("Go Live");
  });
});

describe("a school with saved keys that have not been tested", () => {
  const out = html({ connection: saved() });

  it("shows the paybill and environment, offers the test and disconnect, and asks for everything again to replace the keys", () => {
    expect(out).toContain("Saved, not tested yet");
    expect(out).toContain('<dd class="font-mono">522533</dd>');
    expect(out).toContain("Live (production)");
    expect(out).toContain("Not tested yet");
    expect(buttonLabels(out)).toEqual(expect.arrayContaining(["Test connection", "Disconnect", "Replace keys and test"]));
    expect(out).toContain("Replace your paybill and keys");
    expect(out).toContain("never shown again");
  });
});

describe("a school that is ready", () => {
  const out = html({ connection: ready() });

  it("says ready, when it was tested (Nairobi time), and what the test does not prove", () => {
    expect(out).toContain("Ready");
    expect(out).toMatch(/14 Dec.*11:05/);
    expect(out).toContain("pay KES 1 from their own phone");
  });
});

describe("a school whose keys Safaricom refused", () => {
  it("warns, and says what to do", () => {
    const out = html({ connection: saved({ last_test_outcome: "auth_failed", last_tested_at: "2026-12-14T08:05:00.000Z" }) });
    expect(out).toContain("Safaricom refused the keys");
    expect(out).toContain("Enter them again below and save");
  });

  it("an outage during the last test is said, without blaming the keys", () => {
    const out = html({ connection: saved({ verified: true, last_test_outcome: "unreachable", last_tested_at: "2026-12-14T08:05:00.000Z" }) });
    expect(out).toContain("(could not reach Safaricom)");
    expect(out).toContain("Ready");
  });
});

describe("a system that keeps no school connections", () => {
  const out = html({ connection: conn({ available: false }) });

  it("says it is not available and shows no form to fill in", () => {
    expect(out).toContain("Not available yet");
    expect(out).toContain("Ask Figbloom to switch it on");
    expect(out).not.toContain('id="mpesa-shortcode"');
    expect(out).not.toContain("Where do I find these?");
    expect(buttonLabels(out)).toEqual([]);
  });
});

describe("while a call is running", () => {
  it("disables every control and says what is happening on the button", () => {
    const saving = html({ connection: conn(), busy: "save" });
    expect(saving.match(/<input[^>]*disabled/g)).toHaveLength(4);
    expect(saving).toMatch(/<select[^>]*disabled/);
    expect(buttonLabels(saving)).toContain("Saving…");
    const testing = html({ connection: saved(), busy: "test" });
    expect(buttonLabels(testing)).toEqual(expect.arrayContaining(["Testing…", "Disconnect", "Replace keys and test"]));
    expect(testing.match(/<button[^>]*disabled/g)!.length).toBeGreaterThanOrEqual(3);
  });
});

describe("what the school did wrong and what the test found", () => {
  it("shows each field's own complaint under it", () => {
    const out = html({ errors: { shortcode: "A paybill number is 5 to 7 digits, with no spaces.", passkey: "Enter the passkey." } });
    expect(out).toContain("A paybill number is 5 to 7 digits, with no spaces.");
    expect(out).toContain("Enter the passkey.");
    expect(out).toContain('aria-invalid="true"');
  });

  it("shows a good test in ok colours and a refused or unreachable one as a warning, as a status message", () => {
    const ok = html({ connection: ready(), testResult: { tone: "ok", text: "Safaricom accepted your consumer key and secret." } });
    expect(ok).toContain('role="status"');
    expect(ok).toContain("Safaricom accepted your consumer key and secret.");
    expect(ok).toContain("text-ok-ink");
    const bad = html({ connection: saved(), testResult: { tone: "warn", text: "Could not reach Safaricom just now." } });
    expect(bad).toContain("text-warn-ink");
  });
});

describe("secrets", () => {
  it("a connection never carries a secret, and the screen shows nothing beyond what it is given", () => {
    // even if a server answer wrongly held one, the view only reads the documented fields
    const leaky = { ...saved(), consumer_secret: "LEAKED-SECRET-VALUE", passkey: "LEAKED-PASSKEY-VALUE" } as unknown as MpesaConnection;
    const out = html({ connection: leaky });
    expect(out).not.toContain("LEAKED");
  });
});

describe("the line at the top of Fees", () => {
  it("is a different invitation at each stage, and always says where the money goes once it is ready", () => {
    expect(mpesaStripCopy(conn({ available: false })).action).toBe("Details");
    expect(mpesaStripCopy(conn())).toMatchObject({ label: "Not connected", action: "Connect M-Pesa" });
    expect(mpesaStripCopy(saved())).toMatchObject({ label: "Saved, not tested yet", action: "Test it" });
    expect(mpesaStripCopy(saved({ last_test_outcome: "auth_failed" }))).toMatchObject({ tone: "warn", action: "Fix it" });
    const r = mpesaStripCopy(ready());
    expect(r).toMatchObject({ tone: "ok", action: "Manage" });
    expect(r.text).toContain("paybill 522533");
  });
});
