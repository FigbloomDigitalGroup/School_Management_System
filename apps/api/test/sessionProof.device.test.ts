import { describe, expect, it } from "vitest";
import { buildMintV2Payload, proofTimestampUtc } from "../src/modules/auth/sessionProof.js";

describe("buildMintV2Payload", () => {
  it("formats a deterministic v2 mint proof payload binding session kind", () => {
    const expiresAt = new Date("2027-01-13T10:20:30.456Z");
    const issuedAt = new Date("2026-12-14T10:20:30.123Z");
    const payload = buildMintV2Payload({
      userId: "11111111-1111-4111-8111-111111111111",
      tokenHash: "a".repeat(64),
      expiresAt,
      issuedAt,
      nonce: "nonce_1234567890abcdef",
      mintedBy: "login",
      actorUserId: "11111111-1111-4111-8111-111111111111",
      activeTenantId: null,
      activeOrganizationId: null,
      kind: "device",
    });

    expect(payload).toBe(
      [
        "v2",
        "mint",
        "11111111-1111-4111-8111-111111111111",
        "a".repeat(64),
        proofTimestampUtc(expiresAt),
        proofTimestampUtc(issuedAt),
        "nonce_1234567890abcdef",
        "login",
        "11111111-1111-4111-8111-111111111111",
        "-",
        "-",
        "device",
      ].join("|"),
    );
  });
});
