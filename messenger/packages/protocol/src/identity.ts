import { ed25519 } from "@noble/curves/ed25519.js";
import { concatBytes, utf8 } from "./bytes.ts";
import { ProtocolError } from "./errors.ts";

// User identity key (UIK) and device certificates, docs/02-protocol.md §2.3.
//
// Credential identity layout (123 bytes, carried in an MLS BasicCredential):
//   0  3  magic "MT1"
//   3  32 UIK public key (Ed25519)
//   35 16 deviceId
//   51 8  createdAt, unix seconds, big-endian
//   59 64 Ed25519 signature by the UIK over
//         "mitsu-device-cert-v1" || device signature public key (32) || deviceId || createdAt

export const UIK_LENGTH = 32;
export const DEVICE_ID_LENGTH = 16;
export const DEVICE_KEY_LENGTH = 32;
export const SIGNATURE_LENGTH = 64;
export const IDENTITY_LENGTH = 123;
/** How far a certificate's createdAt may run ahead of the verifier's clock. */
export const MAX_CLOCK_SKEW_SECONDS = 86_400;

const MAGIC = Uint8Array.of(0x4d, 0x54, 0x31);
const CERT_CONTEXT = utf8("mitsu-device-cert-v1");
const OFFSET_UIK = 3;
const OFFSET_DEVICE_ID = 35;
const OFFSET_CREATED_AT = 51;
const OFFSET_SIGNATURE = 59;

export interface UserIdentityKey {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export interface DeviceCertificate {
  uik: Uint8Array;
  deviceId: Uint8Array;
  /** Unix seconds. */
  createdAt: number;
  signature: Uint8Array;
}

/** docs/02 §2.3 step 1. The user is this key: there is no other account identifier. */
export function generateUserIdentityKey(): UserIdentityKey {
  const { secretKey, publicKey } = ed25519.keygen();
  return { secretKey, publicKey };
}

/** docs/02 §2.3 step 2. */
export function generateDeviceId(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(DEVICE_ID_LENGTH));
}

export function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}

/** Signs the device's MLS signature key with the UIK and returns the 123-byte credential identity. */
export function issueDeviceCertificate(params: {
  uikSecretKey: Uint8Array;
  devicePublicKey: Uint8Array;
  deviceId: Uint8Array;
  createdAt: number;
}): Uint8Array {
  requireLength(params.uikSecretKey, 32, "bad_uik_secret_key");
  requireLength(params.devicePublicKey, DEVICE_KEY_LENGTH, "bad_device_key");
  requireLength(params.deviceId, DEVICE_ID_LENGTH, "bad_device_id");
  const uik = ed25519.getPublicKey(params.uikSecretKey);
  const message = certificateMessage(params.devicePublicKey, params.deviceId, params.createdAt);
  const signature = ed25519.sign(message, params.uikSecretKey);
  return encodeDeviceCertificate({ uik, deviceId: params.deviceId, createdAt: params.createdAt, signature });
}

export function encodeDeviceCertificate(cert: DeviceCertificate): Uint8Array {
  requireLength(cert.uik, UIK_LENGTH, "bad_uik");
  requireLength(cert.deviceId, DEVICE_ID_LENGTH, "bad_device_id");
  requireLength(cert.signature, SIGNATURE_LENGTH, "bad_signature");
  return concatBytes(MAGIC, cert.uik, cert.deviceId, encodeCreatedAt(cert.createdAt), cert.signature);
}

/** Parses the layout only. Use verifyDeviceCertificate before trusting any field. */
export function decodeDeviceCertificate(identity: Uint8Array): DeviceCertificate {
  if (identity.length !== IDENTITY_LENGTH) throw new ProtocolError("bad_identity_length");
  if (identity[0] !== MAGIC[0] || identity[1] !== MAGIC[1] || identity[2] !== MAGIC[2]) {
    throw new ProtocolError("bad_magic");
  }
  const createdAt = new DataView(identity.buffer, identity.byteOffset + OFFSET_CREATED_AT, 8).getBigUint64(0);
  if (createdAt > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProtocolError("bad_created_at");
  return {
    uik: identity.slice(OFFSET_UIK, OFFSET_DEVICE_ID),
    deviceId: identity.slice(OFFSET_DEVICE_ID, OFFSET_CREATED_AT),
    createdAt: Number(createdAt),
    signature: identity.slice(OFFSET_SIGNATURE),
  };
}

/**
 * Checks a credential identity against the signature key of the MLS leaf that carries it
 * (docs/02 §2.3, AuthenticationService checks 1 to 3). Throws ProtocolError on any failure.
 * Cryptographic validity only: whether to trust this UIK is decided in the UI (verified or not).
 */
export function verifyDeviceCertificate(
  identity: Uint8Array,
  devicePublicKey: Uint8Array,
  nowSeconds: number,
): DeviceCertificate {
  const cert = decodeDeviceCertificate(identity);
  requireLength(devicePublicKey, DEVICE_KEY_LENGTH, "bad_device_key");
  const message = certificateMessage(devicePublicKey, cert.deviceId, cert.createdAt);
  let valid: boolean;
  try {
    // zip215: false = strict RFC 8032 verification, which rejects non-canonical encodings.
    valid = ed25519.verify(cert.signature, message, cert.uik, { zip215: false });
  } catch {
    valid = false;
  }
  if (!valid) throw new ProtocolError("bad_signature");
  if (cert.createdAt > nowSeconds + MAX_CLOCK_SKEW_SECONDS) throw new ProtocolError("created_in_future");
  return cert;
}

function certificateMessage(devicePublicKey: Uint8Array, deviceId: Uint8Array, createdAt: number): Uint8Array {
  return concatBytes(CERT_CONTEXT, devicePublicKey, deviceId, encodeCreatedAt(createdAt));
}

function encodeCreatedAt(createdAt: number): Uint8Array {
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new ProtocolError("bad_created_at");
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(createdAt));
  return out;
}

function requireLength(bytes: Uint8Array, length: number, code: string): void {
  if (bytes.length !== length) throw new ProtocolError(code);
}
