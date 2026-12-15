import AsyncStorage from "@react-native-async-storage/async-storage";
import type { SchoolSearchResult } from "@figbloom/shared";
import { LAST_LOGIN_KEY, forgetLastLogin, readLastLogin, saveLastLogin } from "./lastLogin";

// FIG-1907: only the school and the login ID (or a school admin's e-mail) are kept to fill in sign-in; never a secret.

const SCHOOL: SchoolSearchResult = { id: "tenant-1", name: "Kijani Ridge Academy", slug: "kijani", county: "Nairobi" };

beforeEach(() => AsyncStorage.clear());

describe("saveLastLogin and readLastLogin", () => {
  it("round-trips a school and login ID", async () => {
    await saveLastLogin({ kind: "id", school: SCHOOL, loginId: " PT-0029 " });
    expect(await readLastLogin()).toEqual({ kind: "id", school: SCHOOL, loginId: "PT-0029" });
  });

  it("round-trips a school admin's e-mail", async () => {
    await saveLastLogin({ kind: "email", email: " grace@kijani.sc.ke " });
    expect(await readLastLogin()).toEqual({ kind: "email", email: "grace@kijani.sc.ke" });
  });

  it("writes only those fields: no password, no token, whatever the caller passes", async () => {
    await saveLastLogin({ kind: "id", school: { ...SCHOOL, token: "tok", password: "hunter2" } as SchoolSearchResult, loginId: "PT-0029", password: "hunter2", token: "tok" } as never);
    const raw = (await AsyncStorage.getItem(LAST_LOGIN_KEY)) ?? "";
    expect(raw).not.toMatch(/hunter2|tok"|password|token/);
    expect(JSON.parse(raw)).toEqual({ kind: "id", school: SCHOOL, loginId: "PT-0029" });
  });

  it("keeps a school with no county", async () => {
    await saveLastLogin({ kind: "id", school: { ...SCHOOL, county: null }, loginId: "PT-0029" });
    expect((await readLastLogin())?.kind).toBe("id");
  });

  it("is null when nothing is kept", async () => {
    expect(await readLastLogin()).toBeNull();
  });

  it.each([
    ["text that is not JSON", "{oops"],
    ["a kind it does not know", JSON.stringify({ kind: "phone", number: "07" })],
    ["an ID login with no login ID", JSON.stringify({ kind: "id", school: SCHOOL, loginId: "" })],
    ["an ID login with no school", JSON.stringify({ kind: "id", loginId: "PT-1" })],
    ["a school with no name", JSON.stringify({ kind: "id", school: { id: "t", slug: "s", county: null }, loginId: "PT-1" })],
    ["an e-mail login with no e-mail", JSON.stringify({ kind: "email", email: " " })],
    ["a value that is not an object", JSON.stringify("PT-1")],
  ])("is null for %s", async (_name, raw) => {
    await AsyncStorage.setItem(LAST_LOGIN_KEY, raw);
    expect(await readLastLogin()).toBeNull();
  });

  it("is null, not a throw, when storage cannot be read", async () => {
    jest.spyOn(AsyncStorage, "getItem").mockRejectedValueOnce(new Error("storage unavailable"));
    expect(await readLastLogin()).toBeNull();
  });
});

describe("forgetLastLogin", () => {
  it("removes it, and is fine when there is none", async () => {
    await saveLastLogin({ kind: "email", email: "grace@kijani.sc.ke" });
    await forgetLastLogin();
    expect(await readLastLogin()).toBeNull();
    await expect(forgetLastLogin()).resolves.toBeUndefined();
  });
});
