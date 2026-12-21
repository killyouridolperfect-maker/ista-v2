import { ed25519 } from "@noble/curves/ed25519.js";
import { defaultCredentialTypes, type Credential, type CredentialBatchItem } from "ts-mls";
import { describe, expect, it } from "vitest";
import { createAuthenticationService } from "../src/auth-service.ts";
import {
  MAX_CLOCK_SKEW_SECONDS,
  generateDeviceId,
  generateUserIdentityKey,
  issueDeviceCertificate,
  unixNow,
  type UserIdentityKey,
} from "../src/identity.ts";

const NOW = 1_797_811_200;
const service = createAuthenticationService({ now: () => NOW });

function leaf(options: { uik?: UserIdentityKey; deviceId?: Uint8Array; createdAt?: number } = {}) {
  const uik = options.uik ?? generateUserIdentityKey();
  const deviceId = options.deviceId ?? generateDeviceId();
  const signaturePublicKey = ed25519.keygen().publicKey;
  const identity = issueDeviceCertificate({
    uikSecretKey: uik.secretKey,
    devicePublicKey: signaturePublicKey,
    deviceId,
    createdAt: options.createdAt ?? NOW,
  });
  const credential: Credential = { credentialType: defaultCredentialTypes.basic, identity };
  return { uik, deviceId, item: { credential, signaturePublicKey } satisfies CredentialBatchItem };
}

describe("AuthenticationService", () => {
  it("accepts batches of valid leaves", async () => {
    const result = await service.validateCredentialBatch([[leaf().item, leaf().item], [leaf().item]]);
    expect(result).toEqual({ kind: "ok" });
  });

  it("rejects the whole batch when one leaf fails", async () => {
    const swapped = { ...leaf().item, signaturePublicKey: ed25519.keygen().publicKey };
    const result = await service.validateCredentialBatch([[leaf().item], [leaf().item, swapped]]);
    expect(result).toEqual({ kind: "error", error: "bad_signature" });
  });

  it("rejects a certificate moved onto another leaf key", async () => {
    const a = leaf();
    const b = leaf();
    const moved = { credential: a.item.credential, signaturePublicKey: b.item.signaturePublicKey };
    expect(await service.validateCredentialBatch([[moved]])).toEqual({ kind: "error", error: "bad_signature" });
  });

  it("rejects credentials that are not BasicCredential", async () => {
    const x509: CredentialBatchItem = {
      credential: { credentialType: defaultCredentialTypes.x509, certificates: [new Uint8Array(10)] },
      signaturePublicKey: ed25519.keygen().publicKey,
    };
    const custom: CredentialBatchItem = {
      credential: { credentialType: 0xf000, data: new Uint8Array(123) },
      signaturePublicKey: ed25519.keygen().publicKey,
    };
    expect(await service.validateCredentialBatch([[x509]])).toEqual({ kind: "error", error: "bad_credential_type" });
    expect(await service.validateCredentialBatch([[custom]])).toEqual({ kind: "error", error: "bad_credential_type" });
  });

  it("rejects a certificate created more than a day in the future", async () => {
    const future = leaf({ createdAt: NOW + MAX_CLOCK_SKEW_SECONDS + 1 });
    expect(await service.validateCredentialBatch([[future.item]])).toEqual({ kind: "error", error: "created_in_future" });
  });

  it("lets a device rotate its leaf key but not change its user or device", async () => {
    const before = leaf();
    const rotated = leaf({ uik: before.uik, deviceId: before.deviceId });
    const otherUser = leaf({ deviceId: before.deviceId });
    const otherDevice = leaf({ uik: before.uik });
    const update = (next: ReturnType<typeof leaf>) => ({ ...next.item, oldCredential: before.item });
    expect(await service.validateCredentialBatch([[update(rotated)]])).toEqual({ kind: "ok" });
    expect(await service.validateCredentialBatch([[update(otherUser)]])).toEqual({ kind: "error", error: "identity_changed" });
    expect(await service.validateCredentialBatch([[update(otherDevice)]])).toEqual({ kind: "error", error: "identity_changed" });
  });

  it("uses the real clock by default", async () => {
    const realClock = createAuthenticationService();
    expect(realClock.batchSize).toBe(64);
    expect(await realClock.validateCredentialBatch([[leaf({ createdAt: unixNow() }).item]])).toEqual({ kind: "ok" });
  });
});
