import { describe, expect, it } from "vitest";
import { CelcomSmsProvider, OnfonSmsProvider, ONFON_BULK_CHUNK, parseOnfonBalance, onfonCode, type SmsProviderMessage } from "../src/modules/sms/index.js";

/**
 * The Onfon Media provider and `checkConnection` of both providers (docs/SMS-SCHOOL-ACCOUNTS.md, "Onfon"), against a stubbed fetch:
 * nothing here ever calls Onfon or Celcom. The API key must never come back in any result.
 */
const KEY = "ONFON-TEST-ACCESS-KEY-0123456789";
const CLIENT = "CLIENT-4242";
const SENDER = "KIJANI";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
  signal: unknown;
}
type Answer = Response | Error;
function stub(answers: Answer[] | ((c: Call, n: number) => Answer)): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body ? JSON.parse(String(init.body)) : null,
      signal: init?.signal,
    };
    calls.push(call);
    const a = typeof answers === "function" ? answers(call, calls.length) : answers[Math.min(calls.length - 1, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return a;
  }) as typeof fetch;
  return { fetch: f, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const msgs = (n: number): SmsProviderMessage[] => Array.from({ length: n }, (_, i) => ({ clientId: `c${i + 1}`, to: `2547000000${String(i + 1).padStart(2, "0")}`, message: `Hello ${i + 1}` }));
const provider = (fetchImpl: typeof fetch) => new OnfonSmsProvider({ apiKey: KEY, clientId: CLIENT, senderId: SENDER }, fetchImpl);
const okData = (ms: SmsProviderMessage[], code: unknown = 0) =>
  ms.map((m, i) => ({ MessageErrorCode: code, MessageErrorDescription: "Success", MobileNumber: m.to, MessageId: `mid-${i + 1}` }));
const noKey = (value: unknown) => expect(JSON.stringify(value)).not.toContain(KEY);

describe("Onfon: sending", () => {
  it("makes exactly the documented request", async () => {
    const s = stub([json({ ErrorCode: 0, ErrorDescription: "Success", Data: okData(msgs(2)) })]);
    const res = await provider(s.fetch).sendBulk(msgs(2));
    expect(s.calls).toHaveLength(1);
    const c = s.calls[0]!;
    expect(c.url).toBe("https://api.onfonmedia.co.ke/v1/sms/SendBulkSMS");
    expect(c.method).toBe("POST");
    expect(c.headers["content-type"]).toBe("application/json");
    expect(c.headers.accesskey).toBe(KEY);
    expect(Object.keys(c.body).sort()).toEqual(["ApiKey", "ClientId", "MessageParameters", "SenderId"]);
    expect(c.body).toEqual({
      SenderId: SENDER,
      MessageParameters: [
        { Number: "254700000001", Text: "Hello 1" },
        { Number: "254700000002", Text: "Hello 2" },
      ],
      ApiKey: KEY,
      ClientId: CLIENT,
    });
    expect(c.signal).toBeInstanceOf(AbortSignal); // a timeout is set
    expect(res).toEqual([
      { clientId: "c1", ok: true, providerMessageId: "mid-1", errorCode: null, retryable: false },
      { clientId: "c2", ok: true, providerMessageId: "mid-2", errorCode: null, retryable: false },
    ]);
  });

  it("a single send is a one-text request; sends in chunks of 100", async () => {
    const one = stub([json({ ErrorCode: 0, Data: okData(msgs(1)) })]);
    expect((await provider(one.fetch).send(msgs(1)[0]!)).ok).toBe(true);
    expect(one.calls[0]!.body.MessageParameters).toHaveLength(1);
    const many = stub((c) => json({ ErrorCode: 0, Data: (c.body.MessageParameters as any[]).map((m, i) => ({ MessageErrorCode: 0, MobileNumber: m.Number, MessageId: `m${i}` })) }));
    const all = msgs(250).map((m, i) => ({ ...m, to: `254711${String(100000 + i)}` }));
    const res = await provider(many.fetch).sendBulk(all);
    expect(ONFON_BULK_CHUNK).toBe(100);
    expect(many.calls.map((c) => c.body.MessageParameters.length)).toEqual([100, 100, 50]);
    expect(res).toHaveLength(250);
    expect(res.every((r) => r.ok)).toBe(true);
    expect(res.map((r) => r.clientId)).toEqual(all.map((m) => m.clientId));
  });

  it("reads success codes given as 0 or as a string like \"000\"", async () => {
    expect(onfonCode(0)).toBe(0);
    expect(onfonCode("000")).toBe(0);
    expect(onfonCode(" 13 ")).toBe(13);
    expect(onfonCode("abc")).toBeNull();
    expect(onfonCode(1.5)).toBeNull();
    const s = stub([json({ ErrorCode: "000", ErrorDescription: "Success", Data: okData(msgs(2), "000") })]);
    expect((await provider(s.fetch).sendBulk(msgs(2))).map((r) => r.ok)).toEqual([true, true]);
  });

  it("a per-recipient error fails only that text; the codes map to short error codes", async () => {
    const ms = msgs(4);
    const data = [
      { MessageErrorCode: 0, MessageErrorDescription: "Success", MobileNumber: ms[0]!.to, MessageId: "a" },
      { MessageErrorCode: 13, MessageErrorDescription: "Invalid number", MobileNumber: ms[1]!.to, MessageId: "" },
      { MessageErrorCode: 22, MessageErrorDescription: "Insufficient credit", MobileNumber: ms[2]!.to },
      { MessageErrorCode: "41", MessageErrorDescription: "Something else", MobileNumber: ms[3]!.to },
    ];
    const res = await provider(stub([json({ ErrorCode: 0, Data: data })]).fetch).sendBulk(ms);
    expect(res.map((r) => [r.ok, r.errorCode, r.providerMessageId])).toEqual([
      [true, null, "a"],
      [false, "invalid_number", null],
      [false, "low_credit", null],
      [false, "onfon_41", null],
    ]);
    expect(res.some((r) => r.retryable)).toBe(false);
  });

  it("an overall error fails the whole chunk (7 and 15 are configuration, credit is low_credit)", async () => {
    const cases: Array<[unknown, string | null, string]> = [
      [7, "Invalid credentials", "configuration"],
      ["015", "Invalid sender id", "configuration"],
      [13, "Invalid number", "invalid_number"],
      [5, "Insufficient balance", "low_credit"],
      [99, "Boom", "onfon_99"],
      [undefined, "no code at all", "bad_response"],
    ];
    for (const [code, description, expected] of cases) {
      const s = stub([json({ ErrorCode: code, ErrorDescription: description, Data: okData(msgs(2)) })]);
      const res = await provider(s.fetch).sendBulk(msgs(2));
      expect(res.map((r) => [r.ok, r.errorCode, r.retryable, r.providerMessageId]), String(code)).toEqual([
        [false, expected, false, null],
        [false, expected, false, null],
      ]);
    }
  });

  it("matches the answers by position when there is one per text, else by MobileNumber (each entry once); a text with no entry is no_response", async () => {
    const ms = msgs(3);
    // one entry per text: by position, whatever the numbers say
    const byPosition = await provider(
      stub([json({ ErrorCode: 0, Data: [{ MessageErrorCode: 0, MobileNumber: "x", MessageId: "p1" }, { MessageErrorCode: 13, MobileNumber: "y" }, { MessageErrorCode: 0, MobileNumber: "z", MessageId: "p3" }] })]).fetch,
    ).sendBulk(ms);
    expect(byPosition.map((r) => [r.ok, r.providerMessageId, r.errorCode])).toEqual([[true, "p1", null], [false, null, "invalid_number"], [true, "p3", null]]);
    // fewer entries: by number (any common format), out of order
    const byNumber = await provider(
      stub([json({ ErrorCode: 0, Data: [{ MessageErrorCode: 13, MobileNumber: "+254 700 000 003" }, { MessageErrorCode: 0, MobileNumber: ms[0]!.to, MessageId: "n1" }] })]).fetch,
    ).sendBulk(ms);
    expect(byNumber.map((r) => [r.ok, r.providerMessageId, r.errorCode])).toEqual([[true, "n1", null], [false, null, "no_response"], [false, null, "invalid_number"]]);
    // each entry is used once: two texts to one number, one entry
    const dup = await provider(stub([json({ ErrorCode: 0, Data: [{ MessageErrorCode: 0, MobileNumber: "254700000001", MessageId: "only" }] })]).fetch).sendBulk([
      { clientId: "a", to: "254700000001", message: "1" },
      { clientId: "b", to: "254700000001", message: "2" },
    ]);
    expect(dup.map((r) => [r.ok, r.errorCode])).toEqual([[true, null], [false, "no_response"]]);
    // no Data at all
    expect((await provider(stub([json({ ErrorCode: 0 })]).fetch).send(ms[0]!)).errorCode).toBe("no_response");
  });

  it("HTTP 429 and 5xx, and a network error, are retryable; other HTTP errors and bad JSON are not", async () => {
    for (const status of [500, 502, 429]) {
      const r = await provider(stub([new Response("busy", { status })]).fetch).send(msgs(1)[0]!);
      expect(r).toEqual({ clientId: "c1", ok: false, providerMessageId: null, errorCode: `http_${status}`, retryable: true });
    }
    // a 5xx with a JSON body is still a transport failure
    expect((await provider(stub([json({ ErrorCode: 0, Data: okData(msgs(1)) }, 503)]).fetch).send(msgs(1)[0]!)).errorCode).toBe("http_503");
    const net = await provider(stub([new Error(`ECONNRESET talking to https://x/?ApiKey=${KEY}`)]).fetch).send(msgs(1)[0]!);
    expect(net).toEqual({ clientId: "c1", ok: false, providerMessageId: null, errorCode: "network_error", retryable: true });
    const notFound = await provider(stub([new Response("nope", { status: 404 })]).fetch).send(msgs(1)[0]!);
    expect(notFound).toMatchObject({ ok: false, errorCode: "http_404", retryable: false });
    const bad = await provider(stub([new Response("<html>not json</html>", { status: 200 })]).fetch).send(msgs(1)[0]!);
    expect(bad).toMatchObject({ ok: false, errorCode: "bad_response", retryable: false });
    const array = await provider(stub([json([1, 2, 3])]).fetch).send(msgs(1)[0]!);
    expect(array).toMatchObject({ ok: false, errorCode: "bad_response" });
  });

  it("the API key never appears in any result, whatever Onfon or the network says", async () => {
    const answers: Answer[] = [
      new Error(`boom ${KEY}`),
      new Response(`echo ${KEY}`, { status: 500 }),
      new Response(`echo ${KEY}`, { status: 200 }),
      json({ ErrorCode: 7, ErrorDescription: `bad key ${KEY}` }),
      json({ ErrorCode: 0, Data: [{ MessageErrorCode: 99, MessageErrorDescription: `bad ${KEY}`, MobileNumber: "254700000001" }] }),
    ];
    for (const a of answers) {
      const p = provider(stub([a]).fetch);
      noKey(await p.send(msgs(1)[0]!));
      noKey(await p.sendBulk(msgs(3)));
      noKey(await p.checkConnection());
      noKey(await p.balance());
    }
  });
});

describe("Onfon: balance and checkConnection", () => {
  const balanceBody = { ErrorCode: 0, ErrorDescription: "Success", Data: [{ PluginType: "SMS", Credits: "KSh1,234.5600" }] };

  it("reads Credits like \"KSh1,234.5600\"", () => {
    expect(parseOnfonBalance(balanceBody)).toBe(1234.56);
    expect(parseOnfonBalance({ Data: [{ PluginType: "Airtime", Credits: "9" }, { PluginType: "SMS", Credits: "KSh 20" }] })).toBe(20);
    expect(parseOnfonBalance({ Data: [{ Credits: 15 }] })).toBe(15);
    expect(parseOnfonBalance({ Data: [{ Credits: "KSh" }] })).toBeNull();
    expect(parseOnfonBalance({ Data: [] })).toBeNull();
    expect(parseOnfonBalance({})).toBeNull();
    expect(parseOnfonBalance(null)).toBeNull();
  });

  it("asks for the balance with the key in the header and the query string, and sends no text", async () => {
    const s = stub([json(balanceBody)]);
    const check = await provider(s.fetch).checkConnection();
    expect(check).toEqual({ outcome: "ok", balance: 1234.56 });
    expect(s.calls).toHaveLength(1);
    const u = new URL(s.calls[0]!.url);
    expect(`${u.origin}${u.pathname}`).toBe("https://api.onfonmedia.co.ke/v1/sms/Balance");
    expect(u.searchParams.get("ApiKey")).toBe(KEY);
    expect(u.searchParams.get("ClientId")).toBe(CLIENT);
    expect(s.calls[0]!.method).toBe("GET");
    expect(s.calls[0]!.headers.accesskey).toBe(KEY);
    expect(s.calls[0]!.body).toBeNull();
    noKey(check);
    expect(await provider(stub([json(balanceBody)]).fetch).balance()).toBe(1234.56);
  });

  it("outcomes: ok / rejected / unreachable", async () => {
    const outcome = async (a: Answer) => (await provider(stub([a]).fetch).checkConnection()).outcome;
    expect(await outcome(json({ ErrorCode: "000", Data: [] }))).toBe("ok");
    expect(await outcome(json({ ErrorCode: 7, ErrorDescription: "Invalid credentials" }))).toBe("rejected");
    expect(await outcome(new Response("no", { status: 401 }))).toBe("rejected");
    expect(await outcome(json({ ErrorCode: 7 }, 403))).toBe("rejected");
    expect(await outcome(json({ ErrorCode: 99, ErrorDescription: "Whatever" }))).toBe("rejected"); // anything else
    expect(await outcome(new Response("bad request", { status: 400 }))).toBe("rejected");
    expect(await outcome(new Response("down", { status: 500 }))).toBe("unreachable");
    expect(await outcome(new Response("slow down", { status: 429 }))).toBe("unreachable");
    expect(await outcome(new Error("timeout"))).toBe("unreachable");
    expect(await outcome(new DOMException("The operation was aborted", "TimeoutError"))).toBe("unreachable");
    expect(await outcome(new Response("<html>proxy page</html>", { status: 200 }))).toBe("unreachable"); // an unreadable answer proves nothing
    expect((await provider(stub([json({ ErrorCode: 0 })]).fetch).checkConnection()).balance).toBeNull();
  });
});

describe("Celcom: checkConnection", () => {
  const celcom = (fetchImpl: typeof fetch) => new CelcomSmsProvider({ apiKey: KEY, partnerId: "partner-7", senderId: SENDER, baseUrl: "https://celcom.test/api/services" }, fetchImpl);
  const outcome = async (a: Answer) => celcom(stub([a]).fetch).checkConnection();

  it("asks for the balance with the keys, sends no text, and never returns the key", async () => {
    const s = stub([json({ "respose-code": 200, credit: "55.5" })]);
    const res = await celcom(s.fetch).checkConnection();
    expect(res).toEqual({ outcome: "ok", balance: 55.5 });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.url).toBe("https://celcom.test/api/services/getbalance/");
    expect(s.calls[0]!.body).toEqual({ apikey: KEY, partnerID: "partner-7" });
    noKey(res);
  });

  it("ok on a balance or a plain success; rejected on a configuration code or 401/403; unreachable otherwise", async () => {
    expect((await outcome(json({ "response-code": 200 }))).outcome).toBe("ok");
    expect((await outcome(json({ balance: "12" }))).outcome).toBe("ok");
    for (const code of [1001, 1006, 4091, 4092, "1006"]) expect((await outcome(json({ "respose-code": code, "response-description": `bad ${KEY}` }))).outcome, String(code)).toBe("rejected");
    expect((await outcome(new Response("no", { status: 401 }))).outcome).toBe("rejected");
    expect((await outcome(new Response("no", { status: 403 }))).outcome).toBe("rejected");
    expect((await outcome(new Response("down", { status: 502 }))).outcome).toBe("unreachable");
    expect((await outcome(new Error(`socket ${KEY}`))).outcome).toBe("unreachable");
    expect((await outcome(json({ something: "else" }))).outcome).toBe("unreachable");
    expect((await outcome(new Response("not json", { status: 200 }))).outcome).toBe("unreachable");
    noKey(await outcome(json({ "respose-code": 1006, "response-description": `bad ${KEY}` })));
  });
});
