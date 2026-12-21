import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fingerprint, matchesSafetyNumberQr, safetyNumber, safetyNumberGroups, safetyNumberQr } from "../src/safety-number.ts";
import { outcome } from "./helpers.ts";

// Known answers computed independently with Python's hashlib (SHA-256 / SHA-512).
const UIK_A = hexToBytes("03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8");
const UIK_B = hexToBytes("29acbae141bccaf0b22e1a94d34d0bc7361e526d0bfe12c89794bc9322966dd7");
const KAT = {
  fingerprintA: "f209620197380cccbffc5bd69507a4accde303dba72aa161eb315faff361eaea",
  groups: "67472 62575 51974 39319 28556 21532 56869 67418 41115 24811 38860 84385",
  qr: "mitsu-sn:1:9sB-c9BA-jrFb7zLSaGGaPDUOtc16QKaLLwB6Vj83-Ln60XpaFrlei07N81bVJIwzcv-mdGHLJl0jNrB",
};
const uik = fc.uint8Array({ minLength: 32, maxLength: 32 });

describe("fingerprint and safety number", () => {
  it("match the independently computed known answers", () => {
    expect(bytesToHex(fingerprint(UIK_A))).toBe(KAT.fingerprintA);
    expect(safetyNumberGroups(UIK_A, UIK_B).join(" ")).toBe(KAT.groups);
    expect(safetyNumberQr(UIK_A, UIK_B)).toBe(KAT.qr);
  });

  it("is the same for (A, B) and (B, A)", async () => {
    await fc.assert(
      fc.property(uik, uik, (a, b) => {
        expect(safetyNumber(a, b)).toEqual(safetyNumber(b, a));
        expect(safetyNumberGroups(a, b)).toEqual(safetyNumberGroups(b, a));
        expect(safetyNumberQr(a, b)).toBe(safetyNumberQr(b, a));
      }),
    );
  });

  it("shows twelve groups of five digits (60 digits)", async () => {
    await fc.assert(
      fc.property(uik, uik, (a, b) => {
        const groups = safetyNumberGroups(a, b);
        expect(groups).toHaveLength(12);
        for (const group of groups) expect(group).toMatch(/^\d{5}$/);
      }),
    );
  });

  it("changes when either key changes by one byte", async () => {
    await fc.assert(
      fc.property(uik, uik, fc.integer({ min: 0, max: 31 }), fc.integer({ min: 1, max: 255 }), (a, b, position, mask) => {
        const changed = a.slice();
        changed[position]! ^= mask;
        expect(safetyNumber(changed, b)).not.toEqual(safetyNumber(a, b));
      }),
    );
  });

  it("matches a scanned QR code only for the same pair", () => {
    const qr = safetyNumberQr(UIK_A, UIK_B);
    expect(matchesSafetyNumberQr(qr, UIK_B, UIK_A)).toBe(true);
    const otherPair = safetyNumberQr(UIK_A, fingerprint(UIK_B));
    expect(matchesSafetyNumberQr(otherPair, UIK_A, UIK_B)).toBe(false);
    expect(matchesSafetyNumberQr(qr.replace("mitsu-sn:1:", "mitsu-sn:2:"), UIK_A, UIK_B)).toBe(false);
    expect(matchesSafetyNumberQr(qr.slice(0, -4), UIK_A, UIK_B)).toBe(false);
    expect(matchesSafetyNumberQr(`${qr}AAAA`, UIK_A, UIK_B)).toBe(false);
    expect(matchesSafetyNumberQr("mitsu-sn:1:not base64!", UIK_A, UIK_B)).toBe(false);
    expect(matchesSafetyNumberQr("", UIK_A, UIK_B)).toBe(false);
  });

  it("rejects keys that are not 32 bytes", () => {
    expect(outcome(() => fingerprint(new Uint8Array(31)))).toBe("bad_uik");
    expect(outcome(() => safetyNumber(UIK_A, new Uint8Array(33)))).toBe("bad_uik");
  });
});
