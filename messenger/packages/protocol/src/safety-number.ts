import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { bytesEqual, compareBytes, concatBytes, fromBase64Url, toBase64Url, utf8 } from "./bytes.ts";
import { ProtocolError } from "./errors.ts";
import { UIK_LENGTH } from "./identity.ts";

// Fingerprints and safety numbers, docs/02-protocol.md §2.3.

const FINGERPRINT_CONTEXT = utf8("mitsu-fp-v1");
const SAFETY_CONTEXT = utf8("mitsu-safety-v1");
/** 12 groups x 5 bytes. Shorter numbers fall to a birthday attack (decision D12). */
const SAFETY_NUMBER_LENGTH = 60;
const GROUP_BYTES = 5;
const QR_PREFIX = "mitsu-sn:1:";

/** SHA-256("mitsu-fp-v1" || uik). Invite links carry the first 16 bytes. */
export function fingerprint(uik: Uint8Array): Uint8Array {
  requireUik(uik);
  return sha256(concatBytes(FINGERPRINT_CONTEXT, uik));
}

/** Order-independent: safetyNumber(a, b) equals safetyNumber(b, a). */
export function safetyNumber(uikA: Uint8Array, uikB: Uint8Array): Uint8Array {
  requireUik(uikA);
  requireUik(uikB);
  const [low, high] = compareBytes(uikA, uikB) <= 0 ? [uikA, uikB] : [uikB, uikA];
  return sha512(concatBytes(SAFETY_CONTEXT, low, high)).slice(0, SAFETY_NUMBER_LENGTH);
}

/** Twelve 5-digit groups for display: each 5-byte group read as uint40, mod 100000. */
export function safetyNumberGroups(uikA: Uint8Array, uikB: Uint8Array): string[] {
  const sn = safetyNumber(uikA, uikB);
  const groups: string[] = [];
  for (let offset = 0; offset < sn.length; offset += GROUP_BYTES) {
    let value = 0;
    for (let i = 0; i < GROUP_BYTES; i++) value = value * 256 + sn[offset + i]!;
    groups.push(String(value % 100_000).padStart(5, "0"));
  }
  return groups;
}

/** Content of the QR code shown for in-person verification. */
export function safetyNumberQr(uikA: Uint8Array, uikB: Uint8Array): string {
  return QR_PREFIX + toBase64Url(safetyNumber(uikA, uikB));
}

/** True only when a scanned QR code carries exactly the safety number of this pair. */
export function matchesSafetyNumberQr(scanned: string, uikA: Uint8Array, uikB: Uint8Array): boolean {
  if (!scanned.startsWith(QR_PREFIX)) return false;
  let scannedNumber: Uint8Array;
  try {
    scannedNumber = fromBase64Url(scanned.slice(QR_PREFIX.length));
  } catch {
    return false;
  }
  return bytesEqual(scannedNumber, safetyNumber(uikA, uikB));
}

function requireUik(uik: Uint8Array): void {
  if (uik.length !== UIK_LENGTH) throw new ProtocolError("bad_uik");
}
