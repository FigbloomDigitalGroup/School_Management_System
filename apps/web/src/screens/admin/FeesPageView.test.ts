import { describe, expect, it } from "vitest";
import { SETUP_PAGES, balancesEmptyState, financeReports, invoiceMenuGroups, splitMoney, type InvoiceMenuState } from "./FeesPageView";

const ready: InvoiceMenuState = { hasTerm: true, itemsReady: true, invoices: 111, owing: 48, administer: true, maySend: true };
const keys = (s: InvoiceMenuState) => invoiceMenuGroups(s).map((g) => g.map((e) => e.key));
const entry = (s: InvoiceMenuState, key: string) => invoiceMenuGroups(s).flat().find((e) => e.key === key);

describe("invoiceMenuGroups", () => {
  it("offers a school administrator every action, in four groups", () => {
    expect(keys(ready)).toEqual([
      ["bill", "missed", "uniform-orders"],
      ["take-off", "put-back"],
      ["carry-forward", "import-arrears"],
      ["send"],
    ]);
    expect(invoiceMenuGroups(ready).flat().every((e) => e.disabledReason === undefined)).toBe(true);
  });

  it("leaves out Take a fee off and Put a fee back for anyone but a school administrator, as the header did", () => {
    expect(keys({ ...ready, administer: false })).toEqual([["bill", "missed", "uniform-orders"], ["carry-forward", "import-arrears"], ["send"]]);
  });

  it("leaves out Send invoices to parents for anyone the API will not let send", () => {
    expect(keys({ ...ready, maySend: false }).flat()).not.toContain("send");
  });

  it("greys out what needs invoices until learners are billed, and says why", () => {
    const none = { ...ready, invoices: 0, owing: 0 };
    for (const key of ["missed", "take-off", "put-back", "send"]) {
      expect(entry(none, key)?.disabledReason).toBe("No invoices this term yet: bill learners first");
    }
    expect(entry(none, "bill")?.disabledReason).toBeUndefined();
    expect(entry(none, "carry-forward")?.disabledReason).toBeUndefined();
  });

  it("greys out Send invoices to parents when nobody owes anything", () => {
    expect(entry({ ...ready, owing: 0 }, "send")?.disabledReason).toBe("Nobody owes anything this term");
  });

  it("says what is still loading", () => {
    expect(entry({ ...ready, itemsReady: false }, "bill")?.disabledReason).toBe("Reading this term's fee items");
    expect(entry({ ...ready, itemsReady: false, itemsFailed: true }, "bill")?.disabledReason).toBe("This term's fee items could not be read");
    expect(entry({ ...ready, invoices: null, owing: null }, "missed")?.disabledReason).toBe("Counting this term's invoices");
  });

  it("greys out everything that needs a term when there is none, except the uniform orders page", () => {
    const noTerm = { ...ready, hasTerm: false, invoices: null, owing: null };
    const groups = invoiceMenuGroups(noTerm).flat();
    expect(groups.filter((e) => e.disabledReason === undefined).map((e) => e.key)).toEqual(["uniform-orders"]);
    expect(groups.filter((e) => e.disabledReason).every((e) => e.disabledReason === "There is no current term yet")).toBe(true);
  });

  it("does not say there is no term when the term could not be read (a Fees-only person the API refuses the school's terms)", () => {
    const failed = invoiceMenuGroups({ ...ready, hasTerm: false, termFailed: true, invoices: null, owing: null }).flat();
    expect(failed.filter((e) => e.disabledReason).every((e) => e.disabledReason === "The current term could not be read")).toBe(true);
    expect(entry({ ...ready, hasTerm: false, termLoading: true, invoices: null, owing: null }, "bill")?.disabledReason).toBe("Reading the current term");
  });
});

describe("balancesEmptyState", () => {
  it("says every balance is cleared only when the term has invoices and none is owing", () => {
    expect(balancesEmptyState({ failed: false, hasTerm: true, invoices: 111 }).title).toBe("Every balance is cleared");
  });

  it("says something true before anyone is billed, without a term, and when the figures could not be read", () => {
    expect(balancesEmptyState({ failed: false, hasTerm: true, invoices: 0 }).title).toBe("No invoices yet");
    expect(balancesEmptyState({ failed: false, hasTerm: false, invoices: null }).title).toBe("No current term");
    expect(balancesEmptyState({ failed: true, hasTerm: false, invoices: null }).title).toBe("Balances not shown");
    expect(balancesEmptyState({ failed: true, hasTerm: true, invoices: 111 }).title).toBe("Balances not shown");
  });
});

describe("SETUP_PAGES", () => {
  it("lists the four set-up pages, each with a line saying what it is for", () => {
    expect(SETUP_PAGES.map((p) => p.key)).toEqual(["fee-structure", "optional-fees", "transport-prices", "uniform-prices"]);
    expect(SETUP_PAGES.every((p) => (p.hint ?? "").length > 0)).toBe(true);
  });
});

describe("financeReports", () => {
  it("keeps the Finance group by title, without the Fees page itself or a report listed twice", () => {
    const entries = [
      { path: "admin/fees", title: "Fees and collection", group: "Finance" },
      { path: "admin/fee-balances", title: "Fee balances", group: "Finance" },
      { path: "admin/class-results", title: "Class results", group: "Academic" },
      { path: "admin/collections", title: "Collections", group: "Finance" },
      { path: "admin/fee-balances", title: "Fee balances", group: "Finance" },
      { path: "admin/activity-report", title: "Activities report", group: "Finance" },
    ];
    expect(financeReports(entries).map((e) => e.path)).toEqual(["admin/activity-report", "admin/collections", "admin/fee-balances"]);
  });
});

describe("splitMoney", () => {
  it("splits the currency from the figure", () => {
    expect(splitMoney("KSh 5,090,000")).toEqual({ unit: "KSh", figure: "5,090,000" });
    expect(splitMoney("KSh -1,500")).toEqual({ unit: "KSh", figure: "-1,500" });
    expect(splitMoney("KSh 10,000.50")).toEqual({ unit: "KSh", figure: "10,000.50" });
  });

  it("keeps anything else whole", () => {
    expect(splitMoney("71%")).toEqual({ unit: "", figure: "71%" });
    expect(splitMoney("0")).toEqual({ unit: "", figure: "0" });
    expect(splitMoney("")).toEqual({ unit: "", figure: "" });
  });
});
