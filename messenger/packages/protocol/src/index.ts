export { ProtocolError } from "./errors.ts";
export { bytesEqual, compareBytes, concatBytes, fromBase64Url, fromUtf8, toBase64Url, utf8 } from "./bytes.ts";
export {
  DEVICE_ID_LENGTH,
  DEVICE_KEY_LENGTH,
  IDENTITY_LENGTH,
  MAX_CLOCK_SKEW_SECONDS,
  UIK_LENGTH,
  decodeDeviceCertificate,
  encodeDeviceCertificate,
  generateDeviceId,
  generateUserIdentityKey,
  issueDeviceCertificate,
  unixNow,
  verifyDeviceCertificate,
  type DeviceCertificate,
  type UserIdentityKey,
} from "./identity.ts";
export { certificateOfLeaf, createAuthenticationService, type AuthenticationServiceOptions } from "./auth-service.ts";
export { fingerprint, matchesSafetyNumberQr, safetyNumber, safetyNumberGroups, safetyNumberQr } from "./safety-number.ts";
