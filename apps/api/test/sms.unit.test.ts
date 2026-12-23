import { describe, expect, it } from "vitest";
import { CELCOM_DEFAULT_BASE_URL, smsConfigFromEnv } from "../src/modules/sms/config.js";
import { CelcomSmsProvider, mapCelcomCode, parseCelcomBalance, parseCelcomResponses } from "../src/modules/sms/celcom.js";
import { maskPhone, normaliseKenyaPhone } from "../src/modules/sms/phone.js";
import { cleanToGsm7, gsmLength, prepareSmsBody, segmentCount } from "../src/modules/sms/text.js";

/** No network and no database: the phone, text, configuration and Celcom parsing rules (docs/SMS.md). Test numbers only (2547000000xx). */
describe("Kenyan phone numbers", () => {
  it("normalises every accepted form to 2547XXXXXXXX / 2541XXXXXXXX", () => {
    for (const raw of ["0700000001", "+254700000001", "254700000001", "700000001", " 0700 000 001 ", "0700-000-001", "00254700000001", "(+254) 700 000 001"]) {
      expect(normaliseKenyaPhone(raw), raw).toBe("254700000001");
    }
    expect(normaliseKenyaPhone("0110000002")).toBe("254110000002");
    expect(normaliseKenyaPhone("+254110000002")).toBe("254110000002");
    expect(normaliseKenyaPhone("110000002")).toBe("254110000002");
  });

  it("rejects everything else", () => {
    for (const raw of ["", "abc", "12345", "0200000001", "254200000001", "07000000012", "070000000", "+255700000001", "+1 415 555 0100", "2547000000", null, undefined]) {
      expect(normaliseKenyaPhone(raw as string | null), String(raw)).toBeNull();
    }
  });

  it("masks all but the last 3 digits", () => {
    expect(maskPhone("254700000123")).toBe("*********123");
    expect(maskPhone("12")).toBe("**");
  });
});

describe("text helpers", () => {
  it("turns smart punctuation into ASCII and drops what GSM-7 cannot carry", () => {
    expect(cleanToGsm7("It\u2019s \u201Cdue\u201D \u2013 pay\u2026 now\u00A0please")).toBe('It\'s "due" - pay... now please');
    expect(cleanToGsm7("Fee \u{1F600} due \u4E2D")).toBe("Fee  due ");
    expect(cleanToGsm7("Price \u20AC5 [x]")).toBe("Price \u20AC5 [x]");
  });

  it("counts segments: 160 for one, then 153 each", () => {
    expect(segmentCount("")).toBe(0);
    expect(segmentCount("a".repeat(160))).toBe(1);
    expect(segmentCount("a".repeat(161))).toBe(2);
    expect(segmentCount("a".repeat(306))).toBe(2);
    expect(segmentCount("a".repeat(307))).toBe(3);
    expect(segmentCount("a".repeat(459))).toBe(3);
    // an extension character takes two septets
    expect(gsmLength("[ok]")).toBe(6);
    expect(segmentCount(`${"a".repeat(159)}[`)).toBe(2);
  });

  it("caps a message at 3 segments and ends it with ...", () => {
    const short = prepareSmsBody("  Hello parent  ");
    expect(short).toEqual({ body: "Hello parent", segments: 1, truncated: false });
    const long = prepareSmsBody("word ".repeat(200));
    expect(long.truncated).toBe(true);
    expect(long.segments).toBe(3);
    expect(long.body.endsWith("...")).toBe(true);
    expect(gsmLength(long.body)).toBeLessThanOrEqual(459);
    const exactly = prepareSmsBody("a".repeat(459));
    expect(exactly.truncated).toBe(false);
    expect(exactly.segments).toBe(3);
  });
});

describe("configuration", () => {
  const json = JSON.stringify({ apiKey: "k-test", partnerId: "p-test", senderId: "FIGTEST" });

  it("reads CELCOM_SMS_CONFIG, else the three separate variables", () => {
    expect(smsConfigFromEnv({ CELCOM_SMS_CONFIG: json } as never, "production")).toEqual({ apiKey: "k-test", partnerId: "p-test", senderId: "FIGTEST", baseUrl: CELCOM_DEFAULT_BASE_URL });
    expect(smsConfigFromEnv({ CELCOM_API_KEY: "k", CELCOM_PARTNER_ID: "p", SMS_SENDER_ID: "S" } as never, "local")).toMatchObject({ apiKey: "k", partnerId: "p", senderId: "S" });
    // the JSON secret wins when it is set, even when it is the empty placeholder (SMS off); the loose variables are then not used
    expect(smsConfigFromEnv({ CELCOM_SMS_CONFIG: '{"apiKey":"","partnerId":"","senderId":""}', CELCOM_API_KEY: "k", CELCOM_PARTNER_ID: "p", SMS_SENDER_ID: "S" } as never, "local")).toBeNull();
  });

  it("is configured only when all three values are non-empty", () => {
    expect(smsConfigFromEnv({} as never, "local")).toBeNull();
    expect(smsConfigFromEnv({ CELCOM_API_KEY: "k", CELCOM_PARTNER_ID: "p" } as never, "local")).toBeNull();
    expect(smsConfigFromEnv({ CELCOM_SMS_CONFIG: '{"apiKey":"k","partnerId":" ","senderId":"S"}' } as never, "local")).toBeNull();
    expect(smsConfigFromEnv({ CELCOM_SMS_CONFIG: "not json" } as never, "local")).toBeNull();
    expect(smsConfigFromEnv({ CELCOM_SMS_CONFIG: "[1]" } as never, "local")).toBeNull();
  });

  it("honours CELCOM_BASE_URL over http only in local and test", () => {
    const env = (url: string) => ({ CELCOM_SMS_CONFIG: json, CELCOM_BASE_URL: url }) as never;
    expect(smsConfigFromEnv(env("http://127.0.0.1:9999/api/services/"), "test")?.baseUrl).toBe("http://127.0.0.1:9999/api/services");
    expect(smsConfigFromEnv(env("http://127.0.0.1:9999"), "local")?.baseUrl).toBe("http://127.0.0.1:9999");
    expect(smsConfigFromEnv(env("http://127.0.0.1:9999"), "production")?.baseUrl).toBe(CELCOM_DEFAULT_BASE_URL);
    expect(smsConfigFromEnv(env("http://127.0.0.1:9999"), "staging")?.baseUrl).toBe(CELCOM_DEFAULT_BASE_URL);
    expect(smsConfigFromEnv(env("https://sms.example.test/api"), "production")?.baseUrl).toBe("https://sms.example.test/api");
    expect(smsConfigFromEnv(env("ftp://x"), "test")?.baseUrl).toBe(CELCOM_DEFAULT_BASE_URL);
    expect(smsConfigFromEnv(env("nonsense"), "test")?.baseUrl).toBe(CELCOM_DEFAULT_BASE_URL);
  });
});

describe("Celcom responses", () => {
  it("reads both spellings of the response code, and a numeric mobile", () => {
    const a = parseCelcomResponses({ responses: [{ "respose-code": 200, "response-description": "Success", mobile: 254700000001, messageid: 8290842, networkid: "1" }] });
    expect(a).toEqual([{ code: 200, mobile: "254700000001", messageId: "8290842", clientSmsId: null }]);
    const b = parseCelcomResponses({ responses: [{ "response-code": "1004", mobile: "254700000001", clientsmsid: "c1" }] });
    expect(b).toEqual([{ code: 1004, mobile: "254700000001", messageId: null, clientSmsId: "c1" }]);
    expect(parseCelcomResponses({})).toBeNull();
    expect(parseCelcomResponses(null)).toBeNull();
  });

  it("maps the codes the app acts on", () => {
    expect(mapCelcomCode(200)).toEqual({ ok: true, errorCode: null, retryable: false });
    expect(mapCelcomCode(1004)).toMatchObject({ ok: false, errorCode: "low_credit" });
    expect(mapCelcomCode(4090)).toMatchObject({ ok: false, errorCode: "provider_busy", retryable: true });
    expect(mapCelcomCode(1003)).toMatchObject({ ok: false, errorCode: "invalid_number" });
    for (const c of [1001, 1006, 4091, 4092]) expect(mapCelcomCode(c)).toMatchObject({ ok: false, errorCode: "configuration" });
    expect(mapCelcomCode(1005)).toMatchObject({ ok: false, errorCode: "celcom_1005", retryable: true });
    expect(mapCelcomCode(null)).toMatchObject({ ok: false, errorCode: "bad_response" });
  });

  it("reads a balance wherever it hides, and gives null when it is not there", () => {
    expect(parseCelcomBalance({ credit: "1,250.50" })).toBe(1250.5);
    expect(parseCelcomBalance({ responses: [{ "response-code": 200, balance: 42 }] })).toBe(42);
    expect(parseCelcomBalance({ data: { sms_balance: "7" } })).toBe(7);
    expect(parseCelcomBalance({ responses: [{ "response-code": 200 }] })).toBeNull();
    expect(parseCelcomBalance({ credit: "lots" })).toBeNull();
    expect(parseCelcomBalance("x")).toBeNull();
  });
});

describe("the Celcom provider (against a stub, never the real API)", () => {
  const config = { apiKey: "key-for-tests", partnerId: "pid-1", senderId: "FIGTEST", baseUrl: "http://stub.test/api/services" };
  type Call = { url: string; body: Record<string, any> };
  const stub = (handler: (call: Call) => unknown | Promise<unknown>) => {
    const calls: Call[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, any> };
      calls.push(call);
      const out = await handler(call);
      if (out instanceof Response) return out;
      return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    return { calls, provider: new CelcomSmsProvider(config, fetchImpl) };
  };
  const msg = (n: number) => ({ clientId: `c-${n}`, to: `2547000${String(n).padStart(5, "0")}`, message: `Hello ${n}` });

  it("sends one text with the documented body", async () => {
    const { calls, provider } = stub(() => ({ responses: [{ "respose-code": 200, "response-description": "Success", mobile: 254700000001, messageid: 8290842 }] }));
    const r = await provider.send(msg(1));
    expect(r).toEqual({ clientId: "c-1", ok: true, providerMessageId: "8290842", errorCode: null, retryable: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://stub.test/api/services/sendsms/");
    expect(calls[0]!.body).toEqual({ apikey: "key-for-tests", partnerID: "pid-1", message: "Hello 1", shortcode: "FIGTEST", mobile: "254700000001", pass_type: "plain" });
  });

  it("sends in chunks of at most 100 and matches the answers by clientsmsid, in any order", async () => {
    const { calls, provider } = stub((call) => ({
      responses: [...(call.body.smslist as Array<Record<string, string>>)]
        .reverse()
        .map((m, i) => ({ "respose-code": m.clientsmsid === "c-7" ? 1003 : 200, mobile: m.mobile, messageid: `m-${m.clientsmsid}-${i}`, clientsmsid: m.clientsmsid })),
    }));
    const messages = Array.from({ length: 250 }, (_, i) => msg(i + 1));
    const results = await provider.sendBulk(messages);
    expect(calls.map((c) => c.body.count)).toEqual([100, 100, 50]);
    expect(calls.every((c) => c.url === "http://stub.test/api/services/sendbulk")).toBe(true);
    expect(calls[0]!.body.smslist[0]).toEqual({ partnerID: "pid-1", apikey: "key-for-tests", pass_type: "plain", clientsmsid: "c-1", mobile: "254700000001", message: "Hello 1", shortcode: "FIGTEST" });
    expect(results.map((r) => r.clientId)).toEqual(messages.map((m) => m.clientId));
    expect(results.filter((r) => r.ok)).toHaveLength(249);
    expect(results[6]).toMatchObject({ clientId: "c-7", ok: false, errorCode: "invalid_number" });
    expect(results[0]!.providerMessageId).toMatch(/^m-c-1-/);
  });

  it("falls back to position when Celcom does not echo clientsmsid", async () => {
    const { provider } = stub(() => ({ responses: [{ "respose-code": 200, messageid: 1 }, { "respose-code": 1004 }] }));
    const [a, b] = await provider.sendBulk([msg(1), msg(2)]);
    expect(a).toMatchObject({ ok: true, providerMessageId: "1" });
    expect(b).toMatchObject({ ok: false, errorCode: "low_credit" });
  });

  it("applies a whole-request refusal to every text", async () => {
    const { provider } = stub(() => ({ responses: [{ "respose-code": 1006, "response-description": "Invalid credentials" }] }));
    const results = await provider.sendBulk([msg(1), msg(2), msg(3)]);
    expect(results.every((r) => !r.ok && r.errorCode === "configuration")).toBe(true);
  });

  it("never throws: network errors, HTTP errors and junk become failed results", async () => {
    const down = new CelcomSmsProvider(config, (async () => {
      throw new Error("ECONNRESET with key-for-tests in the message");
    }) as typeof fetch);
    expect(await down.send(msg(1))).toEqual({ clientId: "c-1", ok: false, providerMessageId: null, errorCode: "network_error", retryable: true });
    expect((await down.sendBulk([msg(1), msg(2)])).map((r) => r.errorCode)).toEqual(["network_error", "network_error"]);
    expect(await down.balance()).toBeNull();

    const http500 = stub(() => new Response("oops", { status: 502 }));
    expect(await http500.provider.send(msg(1))).toMatchObject({ ok: false, errorCode: "http_502", retryable: true });
    const junk = stub(() => ({ hello: "world" }));
    expect(await junk.provider.send(msg(1))).toMatchObject({ ok: false, errorCode: "no_response" });
    const busy = stub(() => ({ responses: [{ "respose-code": 4090 }] }));
    expect(await busy.provider.send(msg(1))).toMatchObject({ ok: false, errorCode: "provider_busy", retryable: true });
  });

  it("reads the balance defensively", async () => {
    const ok = stub((c) => {
      expect(c.url).toBe("http://stub.test/api/services/getbalance/");
      expect(c.body).toEqual({ apikey: "key-for-tests", partnerID: "pid-1" });
      return { responses: [{ "respose-code": 200, credit: "321.5" }] };
    });
    expect(await ok.provider.balance()).toBe(321.5);
    expect(await stub(() => ({ nothing: true })).provider.balance()).toBeNull();
  });
});
