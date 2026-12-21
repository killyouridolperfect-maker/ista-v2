import { sha256 } from "@noble/hashes/sha2.js";
import {
  clientStateDecoder,
  clientStateEncoder,
  createApplicationMessage,
  createCommit,
  createGroup as createMlsGroup,
  createProposal,
  decode,
  defaultCredentialTypes,
  defaultKeyPackageEqualityConfig,
  defaultKeyRetentionConfig,
  defaultLifetimeConfig,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  generateSignatureKeyPair,
  getCiphersuiteImpl,
  getLeafNodeAt,
  joinGroup,
  makeKeyPackageRef,
  mlsExporter,
  mlsMessageDecoder,
  mlsMessageEncoder,
  processKeyPackage,
  processMessage,
  protocolVersions,
  wireformats,
  zeroOutUint8Array,
  type AuthenticationService,
  type CiphersuiteName,
  type ClientConfig,
  type ClientState,
  type CreateCommitResult,
  type Credential,
  type KeyPackage,
  type MlsContext,
  type MlsMessage,
  type PrivateKeyPackage,
  type Proposal,
  type SignatureKeyPair,
} from "ts-mls";
import { createAuthenticationService } from "./auth-service.ts";
import { bytesEqual, toBase64Url, utf8 } from "./bytes.ts";
import { ProtocolError } from "./errors.ts";
import { decodeDeviceCertificate, generateDeviceId, issueDeviceCertificate, unixNow, type UserIdentityKey } from "./identity.ts";

// Thin wrapper over ts-mls (docs/02-protocol.md §2.2 to §2.6). The rest of the app never imports
// ts-mls directly, so the MLS implementation can be replaced after the audit (decision D2).

/** Post-quantum default: X-Wing (X25519 + ML-KEM-768), ChaCha20-Poly1305, Ed25519 (decision D3). */
export const DEFAULT_CIPHERSUITE: CiphersuiteName = "MLS_256_XWING_CHACHA20POLY1305_SHA256_Ed25519";
/** Devices per group (docs/02 §2.2). A 50-device key update commit is about 63 KB. */
export const MAX_GROUP_DEVICES = 50;
/** Largest MLSMessage accepted for decoding: the relay's limit for one group queue entry (docs/03). */
export const MAX_MLS_MESSAGE_BYTES = 256 * 1024;
const WRITE_TOKEN_LABEL = "mitsu relay write v1";
const WRITE_TOKEN_LENGTH = 32;

/** docs/02 §2.2. `defaultClientConfig` is not exported by ts-mls 2.0.0, so it is assembled here. */
export const clientConfig: ClientConfig = {
  keyRetentionConfig: defaultKeyRetentionConfig,
  lifetimeConfig: defaultLifetimeConfig,
  keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
  paddingConfig: { kind: "padUntilLength", padUntilLength: 1024 },
};

export type MitsuMlsContext = MlsContext & { clientConfig: ClientConfig };

export async function createMlsContext(
  options: { cipherSuite?: CiphersuiteName; authService?: AuthenticationService; now?: () => number } = {},
): Promise<MitsuMlsContext> {
  const authOptions = options.now ? { now: options.now } : {};
  return {
    cipherSuite: await getCiphersuiteImpl(options.cipherSuite ?? DEFAULT_CIPHERSUITE),
    authService: options.authService ?? createAuthenticationService(authOptions),
    clientConfig,
  };
}

// ---------------------------------------------------------------------------------------------
// Devices and key packages

export interface Device {
  uik: Uint8Array;
  deviceId: Uint8Array;
  signatureKeyPair: SignatureKeyPair;
  /** BasicCredential carrying the 123-byte device certificate (docs/02 §2.3). */
  credential: Credential;
}

export interface KeyPackageBundle {
  publicPackage: KeyPackage;
  privatePackage: PrivateKeyPackage;
}

/** docs/02 §2.3 steps 2 to 4: a new device ID, MLS signature key and device certificate. */
export async function createDevice(ctx: MitsuMlsContext, uik: UserIdentityKey, createdAt = unixNow()): Promise<Device> {
  const deviceId = generateDeviceId();
  const signatureKeyPair = await generateSignatureKeyPair(ctx.cipherSuite);
  const identity = issueDeviceCertificate({
    uikSecretKey: uik.secretKey,
    devicePublicKey: signatureKeyPair.publicKey,
    deviceId,
    createdAt,
  });
  return {
    uik: uik.publicKey,
    deviceId,
    signatureKeyPair,
    credential: { credentialType: defaultCredentialTypes.basic, identity },
  };
}

export function createKeyPackage(ctx: MitsuMlsContext, device: Device): Promise<KeyPackageBundle> {
  return generateKeyPackageWithKey({
    credential: device.credential,
    signatureKeyPair: device.signatureKeyPair,
    cipherSuite: ctx.cipherSuite,
  });
}

/** MLSMessage(KeyPackage), as sent in contact requests and kp-stash. */
export function encodeKeyPackage(keyPackage: KeyPackage): Uint8Array {
  return encode(mlsMessageEncoder, { version: protocolVersions.mls10, wireformat: wireformats.mls_key_package, keyPackage });
}

export function decodeKeyPackage(bytes: Uint8Array): KeyPackage {
  const message = decodeMlsMessage(bytes);
  if (message.wireformat !== wireformats.mls_key_package) throw new ProtocolError("bad_key_package");
  return message.keyPackage;
}

/** KeyPackageRef (RFC 9420 §5.2), matched against Welcome.secrets[].new_member (docs/02 §2.6). */
export function keyPackageRef(ctx: MitsuMlsContext, keyPackage: KeyPackage): Promise<Uint8Array> {
  return makeKeyPackageRef(keyPackage, ctx.cipherSuite.hash);
}

// ---------------------------------------------------------------------------------------------
// Groups

/** A new group (epoch 0) that holds only this device. groupId is 32 random bytes (docs/02 §2.4). */
export function createGroup(ctx: MitsuMlsContext, keyPackage: KeyPackageBundle, groupId = randomGroupId()): Promise<ClientState> {
  return createMlsGroup({
    context: ctx,
    groupId,
    keyPackage: keyPackage.publicPackage,
    privateKeyPackage: keyPackage.privatePackage,
  });
}

/**
 * A commit that has been created but not yet confirmed by the relay (invariant I5).
 * Exactly one of commitAccepted (relay answered 201) or commitRejected (409) must be called;
 * each zeroes the secrets that its outcome no longer needs (invariant I7).
 */
export interface PendingCommit {
  /** MLSMessage bytes for the group queue. */
  commit: Uint8Array;
  /** MLSMessage(Welcome) bytes when members were added. */
  welcome: Uint8Array | undefined;
  /** The relay accepts the commit only while the queue is still at this epoch. */
  epoch: bigint;
  /** SHA-256 of the next epoch's write token, sent as X-Next-Write-Hash (docs/02 §2.4). */
  nextWriteTokenHash: Uint8Array;
  newState: ClientState;
  newStateOnReject: ClientState;
  consumed: Uint8Array[];
  consumedOnReject: Uint8Array[];
}

export function commitAccepted(pending: PendingCommit): ClientState {
  zeroAll(pending.consumed);
  return pending.newState;
}

export function commitRejected(pending: PendingCommit): ClientState {
  zeroAll(pending.consumedOnReject);
  return pending.newStateOnReject;
}

/** Adds one device per key package. Each credential and key package is validated first. */
export async function addMembers(ctx: MitsuMlsContext, state: ClientState, keyPackages: KeyPackage[]): Promise<PendingCommit> {
  if (keyPackages.length === 0) throw new ProtocolError("nothing_to_add");
  if (membersOf(state).length + keyPackages.length > MAX_GROUP_DEVICES) throw new ProtocolError("group_full");
  const proposals: Proposal[] = [];
  for (const keyPackage of keyPackages) {
    try {
      proposals.push(await processKeyPackage({ context: ctx, state, keyPackage }));
    } catch (cause) {
      throw new ProtocolError("bad_key_package", { cause });
    }
  }
  return commit(ctx, state, proposals);
}

export async function removeMembers(ctx: MitsuMlsContext, state: ClientState, leafIndices: number[]): Promise<PendingCommit> {
  if (leafIndices.length === 0) throw new ProtocolError("nothing_to_remove");
  if (leafIndices.includes(ownLeafIndex(state))) throw new ProtocolError("cannot_remove_self");
  return await commit(
    ctx,
    state,
    leafIndices.map((removed) => ({ proposalType: defaultProposalTypes.remove, remove: { removed } })),
  );
}

/**
 * Empty commit: rotates this device's keys (post-compromise security, docs/02 §2.6) and
 * commits any proposals received so far, such as another member's request to leave.
 */
export function updateKeys(ctx: MitsuMlsContext, state: ClientState): Promise<PendingCommit> {
  return commit(ctx, state, []);
}

/** Leaving: MLS cannot commit one's own removal, so the device proposes it (docs/02 §2.6). */
export async function proposeLeave(ctx: MitsuMlsContext, state: ClientState): Promise<{ message: Uint8Array; newState: ClientState }> {
  const result = await createProposal({
    context: ctx,
    state,
    proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: ownLeafIndex(state) } },
  });
  zeroAll(result.consumed);
  return { message: encode(mlsMessageEncoder, result.message), newState: result.newState };
}

/**
 * Joins with whichever of this device's unused key packages the Welcome was made for.
 * Every credential in the ratchet tree passes the AuthenticationService, or the join fails.
 */
export async function joinFromWelcome(
  ctx: MitsuMlsContext,
  welcomeBytes: Uint8Array,
  keyPackages: KeyPackageBundle[],
): Promise<{ state: ClientState; keyPackageIndex: number }> {
  const message = decodeMlsMessage(welcomeBytes);
  if (message.wireformat !== wireformats.mls_welcome) throw new ProtocolError("bad_welcome");
  const welcome = message.welcome;
  for (const [index, candidate] of keyPackages.entries()) {
    const ref = await keyPackageRef(ctx, candidate.publicPackage);
    if (!welcome.secrets.some((secret) => bytesEqual(secret.newMember, ref))) continue;
    try {
      const state = await joinGroup({
        context: ctx,
        welcome,
        keyPackage: candidate.publicPackage,
        privateKeys: candidate.privatePackage,
      });
      return { state, keyPackageIndex: index };
    } catch (cause) {
      throw new ProtocolError("join_failed", { cause });
    }
  }
  throw new ProtocolError("no_matching_key_package");
}

// ---------------------------------------------------------------------------------------------
// Messages

/** Encrypts an application message. The previous state object must not be reused afterwards. */
export async function encryptMessage(
  ctx: MitsuMlsContext,
  state: ClientState,
  plaintext: Uint8Array,
): Promise<{ message: Uint8Array; newState: ClientState }> {
  const result = await createApplicationMessage({ context: ctx, state, message: plaintext });
  zeroAll(result.consumed);
  return { message: encode(mlsMessageEncoder, result.message), newState: result.newState };
}

export interface Member {
  leafIndex: number;
  uik: Uint8Array;
  deviceId: Uint8Array;
  signaturePublicKey: Uint8Array;
}

export type Incoming =
  | { kind: "application"; plaintext: Uint8Array; sender: Member; newState: ClientState }
  | { kind: "handshake"; newState: ClientState; removedFromGroup: boolean };

/**
 * Processes a message from the group queue (not this device's own: detect echoes first, docs/04 §4.6).
 * The previous state object must not be reused afterwards; on a persistence failure, reload it.
 */
export async function processIncoming(ctx: MitsuMlsContext, state: ClientState, bytes: Uint8Array): Promise<Incoming> {
  const message = decodeMlsMessage(bytes);
  if (message.wireformat !== wireformats.mls_private_message && message.wireformat !== wireformats.mls_public_message) {
    throw new ProtocolError("not_a_group_message");
  }
  let result: Awaited<ReturnType<typeof processMessage>>;
  try {
    result = await processMessage({ context: ctx, state, message });
  } catch (cause) {
    throw new ProtocolError("mls_rejected", { cause });
  }
  zeroAll(result.consumed);
  if (result.kind === "applicationMessage") {
    return {
      kind: "application",
      plaintext: result.message,
      sender: memberAt(result.newState, result.senderLeafIndex),
      newState: result.newState,
    };
  }
  return {
    kind: "handshake",
    newState: result.newState,
    removedFromGroup: result.newState.groupActiveState.kind === "removedFromGroup",
  };
}

// ---------------------------------------------------------------------------------------------
// Group facts, relay tokens and persistence

export function membersOf(state: ClientState): Member[] {
  const members: Member[] = [];
  for (let leafIndex = 0; leafIndex * 2 < state.ratchetTree.length; leafIndex++) {
    if (state.ratchetTree[leafIndex * 2] !== undefined) members.push(memberAt(state, leafIndex));
  }
  return members;
}

export function ownLeafIndex(state: ClientState): number {
  return state.privatePath.leafIndex;
}

export function epochOf(state: ClientState): bigint {
  return state.groupContext.epoch;
}

/** Relay queue ID of a group: base64url of the 32-byte group ID, 43 characters (docs/02 §2.4). */
export function queueIdOf(groupId: Uint8Array): string {
  return toBase64Url(groupId);
}

/** Per-epoch relay write token. Every member derives the same value; removed members cannot. */
export function relayWriteToken(ctx: MitsuMlsContext, state: ClientState): Promise<Uint8Array> {
  const context = utf8(queueIdOf(state.groupContext.groupId));
  return mlsExporter(state.keySchedule.exporterSecret, WRITE_TOKEN_LABEL, context, WRITE_TOKEN_LENGTH, ctx.cipherSuite);
}

/** What the relay stores and compares: SHA-256 of the write token. */
export async function relayWriteTokenHash(ctx: MitsuMlsContext, state: ClientState): Promise<Uint8Array> {
  return sha256(await relayWriteToken(ctx, state));
}

/** Serialized state for the encrypted local database (docs/04 §4.4). */
export function encodeState(state: ClientState): Uint8Array {
  return encode(clientStateEncoder, state);
}

export function decodeState(bytes: Uint8Array): ClientState {
  const state = decode(clientStateDecoder, bytes);
  if (!state) throw new ProtocolError("bad_state");
  return state;
}

function decodeMlsMessage(bytes: Uint8Array): MlsMessage {
  if (bytes.length > MAX_MLS_MESSAGE_BYTES) throw new ProtocolError("too_large");
  let message: MlsMessage | undefined;
  try {
    message = decode(mlsMessageDecoder, bytes);
  } catch (cause) {
    throw new ProtocolError("bad_mls_message", { cause });
  }
  if (!message) throw new ProtocolError("bad_mls_message");
  return message;
}

async function commit(ctx: MitsuMlsContext, state: ClientState, extraProposals: Proposal[]): Promise<PendingCommit> {
  let result: CreateCommitResult;
  try {
    result = await createCommit({ context: ctx, state, extraProposals, ratchetTreeExtension: true });
  } catch (cause) {
    throw new ProtocolError("commit_failed", { cause });
  }
  return {
    commit: encode(mlsMessageEncoder, result.commit),
    welcome: result.welcome ? encode(mlsMessageEncoder, result.welcome) : undefined,
    epoch: state.groupContext.epoch,
    nextWriteTokenHash: await relayWriteTokenHash(ctx, result.newState),
    newState: result.newState,
    newStateOnReject: result.newStateOnReject,
    consumed: result.consumed,
    consumedOnReject: result.consumedOnReject,
  };
}

function memberAt(state: ClientState, leafIndex: number): Member {
  const leaf = getLeafNodeAt(state, leafIndex);
  if (leaf.credential.credentialType !== defaultCredentialTypes.basic || !("identity" in leaf.credential)) {
    throw new ProtocolError("bad_credential_type");
  }
  const cert = decodeDeviceCertificate(leaf.credential.identity);
  return { leafIndex, uik: cert.uik, deviceId: cert.deviceId, signaturePublicKey: leaf.signaturePublicKey };
}

function randomGroupId(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

function zeroAll(secrets: Uint8Array[]): void {
  for (const secret of secrets) zeroOutUint8Array(secret);
}
