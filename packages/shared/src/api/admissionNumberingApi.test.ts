import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi } from "../testing/fakeApi";
import { apiFetchAdmissionNumbering, apiSaveAdmissionNumbering, nextAdmissionNoFrom, type AdmissionNumbering } from "./admissionNumberingApi";
import { resetApiClient, setApiTokenStore } from "./client";
import { createMemoryTokenStore } from "./tokenStore";

const T = "9f4659ad-93e8-4599-b636-bda735b85149";
const P = `/v1/tenants/${T}/admission-numbering`;

const numbering = (o: Partial<AdmissionNumbering> = {}): AdmissionNumbering => ({
  enabled: true, configured: true, prefix: "KR-", digits: 4, next_number: 1043, next_admission_no: "KR-1043", last_admission_no: "KR-1042",
  roster_pattern: { prefix: "KR-", digits: 4, highest_number: 1042, highest_admission_no: "KR-1042", learners: 312 }, updated_at: "2026-12-23T10:00:00.000Z",
  ...o,
});

let api: FakeApi;
function boot(routes: Parameters<typeof createFakeApi>[0]) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("automatic admission numbers: the client", () => {
  it("reads the school's setting", async () => {
    boot({ [`GET ${P}`]: { body: { numbering: numbering() } } });
    expect(await apiFetchAdmissionNumbering(T)).toEqual(numbering());
  });

  it("saves on/off with the example, and leaves a blank example out so the saved format is kept", async () => {
    boot({ [`PUT ${P}`]: { body: { numbering: numbering() } } });
    expect(await apiSaveAdmissionNumbering(T, { enabled: true, lastAdmissionNo: " KR-1042 " })).toEqual(numbering());
    await apiSaveAdmissionNumbering(T, { enabled: false, lastAdmissionNo: "   " });
    await apiSaveAdmissionNumbering(T, { enabled: true });
    expect(api.callsTo(`PUT ${P}`).map((c) => c.body)).toEqual([
      { enabled: true, last_admission_no: "KR-1042" },
      { enabled: false },
      { enabled: true },
    ]);
  });

  it("previews the next number while the example is typed, by the API's rules", () => {
    expect(nextAdmissionNoFrom("KR-1042")).toEqual({ next: "KR-1043", prefix: "KR-", digits: 4 });
    expect(nextAdmissionNoFrom("KR-0000")).toMatchObject({ next: "KR-0001" });
    expect(nextAdmissionNoFrom("KR-9999")).toMatchObject({ next: "KR-10000" });
    expect(nextAdmissionNoFrom(" 1042 ")).toEqual({ next: "1043", prefix: "", digits: 4 });
    expect(nextAdmissionNoFrom("GDS/2027/015")).toMatchObject({ next: "GDS/2027/016" });
    for (const [bad, why] of [
      ["", /Type the last admission number/],
      ["KR-", /must end in its number/],
      ["=KR1", /cannot start with/],
      ["KR- 12", /no space/],
      ["ABCDEFGHIJKLMNOPQ1", /at most 16 characters/],
      ["KR-1234567890123", /at most 12 digits/],
      ["KR-999999999999", /too large/],
      ["K".repeat(30) + "123", /at most 32 characters/],
    ] as const) {
      const out = nextAdmissionNoFrom(bad);
      expect("error" in out ? out.error : "accepted", bad).toMatch(why);
    }
  });
});
