import { defaultCredentialTypes, type AuthenticationService, type Credential, type CredentialBatchItem } from "ts-mls";
import { bytesEqual } from "./bytes.ts";
import { ProtocolError } from "./errors.ts";
import { decodeDeviceCertificate, unixNow, verifyDeviceCertificate, type DeviceCertificate } from "./identity.ts";

// ts-mls calls this for every leaf it accepts: key packages, the ratchet tree in a Welcome,
// and leaf updates in commits (docs/02 §2.3 "AuthenticationService").

export interface AuthenticationServiceOptions {
  /** Clock in unix seconds. Injected by tests. */
  now?: () => number;
  batchSize?: number;
}

export function createAuthenticationService(options: AuthenticationServiceOptions = {}): AuthenticationService {
  const now = options.now ?? unixNow;
  return {
    batchSize: options.batchSize ?? 64,
    validateCredentialBatch(batches: CredentialBatchItem[][]) {
      const nowSeconds = now();
      try {
        for (const batch of batches) {
          for (const item of batch) checkItem(item, nowSeconds);
        }
        return Promise.resolve({ kind: "ok" as const });
      } catch (error) {
        const code = error instanceof ProtocolError ? error.code : "invalid_credential";
        return Promise.resolve({ kind: "error" as const, error: code });
      }
    },
  };
}

/** Verified device certificate of an MLS leaf; throws ProtocolError when it does not check out. */
export function certificateOfLeaf(credential: Credential, signaturePublicKey: Uint8Array, nowSeconds: number): DeviceCertificate {
  return verifyDeviceCertificate(identityOf(credential), signaturePublicKey, nowSeconds);
}

function checkItem(item: CredentialBatchItem, nowSeconds: number): void {
  const cert = certificateOfLeaf(item.credential, item.signaturePublicKey, nowSeconds);
  if (item.oldCredential) {
    // Check 4: a leaf update keeps the same user and device.
    const before = decodeDeviceCertificate(identityOf(item.oldCredential.credential));
    if (!bytesEqual(before.uik, cert.uik) || !bytesEqual(before.deviceId, cert.deviceId)) {
      throw new ProtocolError("identity_changed");
    }
  }
}

function identityOf(credential: Credential): Uint8Array {
  if (credential.credentialType !== defaultCredentialTypes.basic || !("identity" in credential)) {
    throw new ProtocolError("bad_credential_type");
  }
  return credential.identity;
}
