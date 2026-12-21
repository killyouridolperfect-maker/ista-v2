import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEVICE_ID_LENGTH,
  IDENTITY_LENGTH,
  MAX_CLOCK_SKEW_SECONDS,
  UIK_LENGTH,
  decodeDeviceCertificate,
  encodeDeviceCertificate,
  generateDeviceId,
  generateUserIdentityKey,
  issueDeviceCertificate,
  verifyDeviceCertificate,
} from "../src/identity.ts";
import { outcome } from "./helpers.ts";

// Known answer computed independently with Python's `cryptography` package (Ed25519, RFC 8032).
const KAT = {
  uikSecretKey: Uint8Array.from({ length: 32 }, (_, i) => i),
  devicePublicKey: Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i),
  deviceId: Uint8Array.from({ length: 16 }, (_, i) => 0x10 + i),
  createdAt: 1_797_811_200, // 2026-12-21T00:00:00Z
  uik: "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8",
  identity:
    "4d543103a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8101112131415161718191a1b1c1d1e1f" +
    "000000006b286c0046e7a4fcce2172f9154f49d56a7160cce22304070bda82a0b9c86f2d6758a57fca435af87b0aa7355929b3bb" +
    "8dc32e22717dd13869856c553d299898154ac506",
};
const NOW = KAT.createdAt + 60;

function freshDevice(createdAt = NOW) {
  const uik = generateUserIdentityKey();
  const deviceKey = ed25519.keygen().publicKey;
  const identity = issueDeviceCertificate({
    uikSecretKey: uik.secretKey,
    devicePublicKey: deviceKey,
    deviceId: generateDeviceId(),
    createdAt,
  });
  return { uik, deviceKey, identity };
}

describe("device certificate (credential identity)", () => {
  it("matches the independently computed known answer", () => {
    const identity = issueDeviceCertificate(KAT);
    expect(bytesToHex(identity)).toBe(KAT.identity);
    const cert = verifyDeviceCertificate(identity, KAT.devicePublicKey, NOW);
    expect(bytesToHex(cert.uik)).toBe(KAT.uik);
    expect(cert.deviceId).toEqual(KAT.deviceId);
    expect(cert.createdAt).toBe(KAT.createdAt);
  });

  it("accepts a valid certificate for the leaf key it signs", () => {
    const { uik, deviceKey, identity } = freshDevice();
    expect(identity.length).toBe(IDENTITY_LENGTH);
    expect(verifyDeviceCertificate(identity, deviceKey, NOW).uik).toEqual(uik.publicKey);
  });

  it("round-trips the 123-byte layout", async () => {
    const cert = fc.record({
      uik: fc.uint8Array({ minLength: 32, maxLength: 32 }),
      deviceId: fc.uint8Array({ minLength: 16, maxLength: 16 }),
      createdAt: fc.maxSafeNat(),
      signature: fc.uint8Array({ minLength: 64, maxLength: 64 }),
    });
    await fc.assert(
      fc.property(cert, (c) => {
        const encoded = encodeDeviceCertificate(c);
        expect(encoded.length).toBe(IDENTITY_LENGTH);
        expect(decodeDeviceCertificate(encoded)).toEqual(c);
      }),
    );
  });

  it("rejects a one-bit change at every one of the 123 positions", () => {
    const identity = hexToBytes(KAT.identity);
    for (let position = 0; position < IDENTITY_LENGTH; position++) {
      const tampered = identity.slice();
      tampered[position]! ^= 0x01;
      expect(outcome(() => verifyDeviceCertificate(tampered, KAT.devicePublicKey, NOW)), `byte ${position}`).not.toBe("accepted");
    }
  });

  it("rejects any single-byte change", async () => {
    const { deviceKey, identity } = freshDevice();
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: IDENTITY_LENGTH - 1 }), fc.integer({ min: 1, max: 255 }), (position, mask) => {
        const tampered = identity.slice();
        tampered[position]! ^= mask;
        expect(outcome(() => verifyDeviceCertificate(tampered, deviceKey, NOW))).not.toBe("accepted");
      }),
      { numRuns: 300 },
    );
  });

  it.each([
    ["magic", 0, "bad_magic"],
    ["UIK", 3 + 5, "bad_signature"],
    ["deviceId", 35 + 7, "bad_signature"],
    ["createdAt", 51 + 7, "bad_signature"],
    ["signature", 59 + 10, "bad_signature"],
  ])("names the failure when the %s field changes", (_field, position, code) => {
    const tampered = hexToBytes(KAT.identity);
    tampered[position]! ^= 0x40;
    expect(outcome(() => verifyDeviceCertificate(tampered, KAT.devicePublicKey, NOW))).toBe(code);
  });

  it("rejects a certificate presented with another leaf's signature key", () => {
    const { identity } = freshDevice();
    const otherKey = ed25519.keygen().publicKey;
    expect(outcome(() => verifyDeviceCertificate(identity, otherKey, NOW))).toBe("bad_signature");
  });

  it("rejects truncated, extended and empty identities", () => {
    const identity = hexToBytes(KAT.identity);
    for (const bytes of [identity.slice(0, 122), new Uint8Array([...identity, 0]), new Uint8Array()]) {
      expect(outcome(() => verifyDeviceCertificate(bytes, KAT.devicePublicKey, NOW))).toBe("bad_identity_length");
    }
  });

  it("accepts createdAt up to one day ahead of the clock and rejects anything later", () => {
    const limit = freshDevice(NOW + MAX_CLOCK_SKEW_SECONDS);
    expect(outcome(() => verifyDeviceCertificate(limit.identity, limit.deviceKey, NOW))).toBe("accepted");
    const future = freshDevice(NOW + MAX_CLOCK_SKEW_SECONDS + 1);
    expect(outcome(() => verifyDeviceCertificate(future.identity, future.deviceKey, NOW))).toBe("created_in_future");
  });

  it("rejects a createdAt that does not fit a safe integer", () => {
    const identity = hexToBytes(KAT.identity);
    identity.fill(0xff, 51, 59);
    expect(outcome(() => decodeDeviceCertificate(identity))).toBe("bad_created_at");
  });

  it("refuses to issue malformed certificates", () => {
    const base = { ...KAT };
    expect(outcome(() => issueDeviceCertificate({ ...base, deviceId: new Uint8Array(15) }))).toBe("bad_device_id");
    expect(outcome(() => issueDeviceCertificate({ ...base, devicePublicKey: new Uint8Array(31) }))).toBe("bad_device_key");
    expect(outcome(() => issueDeviceCertificate({ ...base, createdAt: -1 }))).toBe("bad_created_at");
    expect(outcome(() => issueDeviceCertificate({ ...base, createdAt: 1.5 }))).toBe("bad_created_at");
    expect(outcome(() => verifyDeviceCertificate(hexToBytes(KAT.identity), new Uint8Array(33), NOW))).toBe("bad_device_key");
  });

  it("generates fresh keys and device IDs of the right size", () => {
    const a = generateUserIdentityKey();
    const b = generateUserIdentityKey();
    expect(a.publicKey.length).toBe(UIK_LENGTH);
    expect(a.publicKey).not.toEqual(b.publicKey);
    expect(generateDeviceId().length).toBe(DEVICE_ID_LENGTH);
    expect(generateDeviceId()).not.toEqual(generateDeviceId());
  });
});
