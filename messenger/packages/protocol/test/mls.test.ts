import {
  defaultCredentialTypes,
  unsafeTestingAuthenticationService,
  type AuthenticationService,
  type CiphersuiteName,
  type ClientState,
} from "ts-mls";
import { beforeAll, describe, expect, it } from "vitest";
import { bytesEqual, fromUtf8, utf8 } from "../src/bytes.ts";
import { MAX_CLOCK_SKEW_SECONDS, generateUserIdentityKey, issueDeviceCertificate, unixNow, type UserIdentityKey } from "../src/identity.ts";
import * as mls from "../src/mls.ts";
import type { Device, KeyPackageBundle, MitsuMlsContext } from "../src/mls.ts";

const SUITES: CiphersuiteName[] = [
  "MLS_256_XWING_CHACHA20POLY1305_SHA256_Ed25519",
  "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
];

interface Person {
  uik: UserIdentityKey;
  device: Device;
  kp: KeyPackageBundle;
  state: ClientState;
}

async function person(ctx: MitsuMlsContext, createdAt?: number): Promise<Person> {
  const uik = generateUserIdentityKey();
  const device = await mls.createDevice(ctx, uik, createdAt);
  // `state` is set when the person creates or joins a group.
  return { uik, device, kp: await mls.createKeyPackage(ctx, device), state: undefined as unknown as ClientState };
}

async function send(ctx: MitsuMlsContext, from: Person, text: string): Promise<Uint8Array> {
  const { message, newState } = await mls.encryptMessage(ctx, from.state, utf8(text));
  from.state = newState;
  return message;
}

async function receive(ctx: MitsuMlsContext, to: Person, bytes: Uint8Array): Promise<mls.Incoming> {
  const incoming = await mls.processIncoming(ctx, to.state, bytes);
  to.state = incoming.newState;
  return incoming;
}

async function receiveText(ctx: MitsuMlsContext, to: Person, bytes: Uint8Array): Promise<string> {
  const incoming = await receive(ctx, to, bytes);
  if (incoming.kind !== "application") throw new Error("expected an application message");
  return fromUtf8(incoming.plaintext);
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? "unexpected_error";
  }
  return "accepted";
}

function leafOf(state: ClientState, p: Person): number {
  const member = mls.membersOf(state).find((m) => bytesEqual(m.uik, p.uik.publicKey));
  if (!member) throw new Error("not a member");
  return member.leafIndex;
}

/** A device whose BasicCredential carries the given (possibly invalid) identity bytes. */
function withIdentity(device: Device, identity: Uint8Array): Device {
  return { ...device, credential: { credentialType: defaultCredentialTypes.basic, identity } };
}

function identityOf(device: Device): Uint8Array {
  if (!("identity" in device.credential)) throw new Error("not a basic credential");
  return device.credential.identity;
}

// The twelve Phase 0 spike checks (spike/mls-flows.mjs), now with real device certificates.
describe.each(SUITES)("spike checks with production credentials, %s", (suite) => {
  let ctx: MitsuMlsContext;
  let authChecks = 0;
  let alice: Person;
  let bob: Person;
  let carol: Person;

  beforeAll(async () => {
    const base = await mls.createMlsContext({ cipherSuite: suite });
    const counting: AuthenticationService = {
      batchSize: base.authService.batchSize,
      validateCredentialBatch: (batches) => {
        authChecks += batches.flat().length;
        return base.authService.validateCredentialBatch(batches);
      },
    };
    ctx = { ...base, authService: counting };
    [alice, bob, carol] = [await person(ctx), await person(ctx), await person(ctx)];
  });

  it("01 Bob joins from the Welcome alone (the ratchet tree travels inside it)", async () => {
    alice.state = await mls.createGroup(ctx, alice.kp);
    const pending = await mls.addMembers(ctx, alice.state, [bob.kp.publicPackage]);
    alice.state = mls.commitAccepted(pending);
    bob.state = (await mls.joinFromWelcome(ctx, pending.welcome!, [bob.kp])).state;
    expect(mls.epochOf(bob.state)).toBe(1n);
    expect(mls.epochOf(alice.state)).toBe(1n);
  });

  it("02 the AuthenticationService checks the credentials", () => {
    expect(authChecks).toBeGreaterThan(0);
  });

  it("03 Alice -> Bob decrypts, and Bob sees Alice's UIK as the sender", async () => {
    const incoming = await receive(ctx, bob, await send(ctx, alice, "こんにちは Bob"));
    expect(incoming.kind).toBe("application");
    if (incoming.kind !== "application") return;
    expect(fromUtf8(incoming.plaintext)).toBe("こんにちは Bob");
    expect(incoming.sender.uik).toEqual(alice.uik.publicKey);
    expect(incoming.sender.deviceId).toEqual(alice.device.deviceId);
  });

  it("04 Bob -> Alice decrypts", async () => {
    expect(await receiveText(ctx, alice, await send(ctx, bob, "やあ Alice"))).toBe("やあ Alice");
  });

  it("05 state survives encode and decode", async () => {
    bob.state = mls.decodeState(mls.encodeState(bob.state));
    expect(await receiveText(ctx, bob, await send(ctx, alice, "after restore"))).toBe("after restore");
  });

  it("06 out-of-order delivery within an epoch decrypts", async () => {
    const first = await send(ctx, alice, "first");
    const second = await send(ctx, alice, "second");
    expect(await receiveText(ctx, bob, second)).toBe("second");
    expect(await receiveText(ctx, bob, first)).toBe("first");
  });

  it("07 a non-creator adds Carol and all three converge", async () => {
    const pending = await mls.addMembers(ctx, bob.state, [carol.kp.publicPackage]);
    bob.state = mls.commitAccepted(pending);
    await receive(ctx, alice, pending.commit);
    carol.state = (await mls.joinFromWelcome(ctx, pending.welcome!, [carol.kp])).state;
    const hello = await send(ctx, carol, "はじめまして");
    expect(await receiveText(ctx, alice, hello)).toBe("はじめまして");
    expect(await receiveText(ctx, bob, hello)).toBe("はじめまして");
  });

  it("08 two commits race in one epoch: the relay takes Alice's, Carol rolls back", async () => {
    const epoch = mls.epochOf(alice.state);
    const fromAlice = await mls.updateKeys(ctx, alice.state);
    const fromCarol = await mls.updateKeys(ctx, carol.state);
    expect(fromAlice.epoch).toBe(epoch);
    expect(fromCarol.epoch).toBe(epoch);
    alice.state = mls.commitAccepted(fromAlice); // relay answered 201
    carol.state = mls.commitRejected(fromCarol); // relay answered 409
    await receive(ctx, carol, fromAlice.commit);
    await receive(ctx, bob, fromAlice.commit);
    expect(mls.epochOf(carol.state)).toBe(epoch + 1n);
    expect(mls.epochOf(bob.state)).toBe(epoch + 1n);
    expect(mls.epochOf(alice.state)).toBe(epoch + 1n);
  });

  it("09 messages flow after the race", async () => {
    expect(await receiveText(ctx, alice, await send(ctx, carol, "conflict resolved"))).toBe("conflict resolved");
  });

  let removal: mls.PendingCommit;
  let afterRemoval: Uint8Array;

  it("10 after Bob is removed, the remaining members still read", async () => {
    removal = await mls.removeMembers(ctx, alice.state, [leafOf(alice.state, bob)]);
    alice.state = mls.commitAccepted(removal);
    await receive(ctx, carol, removal.commit);
    afterRemoval = await send(ctx, alice, "Bob には読めない");
    expect(await receiveText(ctx, carol, afterRemoval)).toBe("Bob には読めない");
    expect(mls.membersOf(alice.state).map((m) => m.uik)).not.toContainEqual(bob.uik.publicKey);
  });

  it("11 the removed member learns it was removed and cannot decrypt the new epoch", async () => {
    const incoming = await receive(ctx, bob, removal.commit);
    expect(incoming.kind === "handshake" && incoming.removedFromGroup).toBe(true);
    expect(await errorCode(mls.processIncoming(ctx, bob.state, afterRemoval))).toBe("mls_rejected");
  });

  it("12 every member derives the same write token for the epoch, and the removed member cannot", async () => {
    const tokenAlice = await mls.relayWriteToken(ctx, alice.state);
    const tokenCarol = await mls.relayWriteToken(ctx, carol.state);
    expect(tokenAlice).toEqual(tokenCarol);
    expect(tokenAlice).toHaveLength(32);
    expect(await mls.relayWriteTokenHash(ctx, carol.state)).toEqual(removal.nextWriteTokenHash);
    // Bob has processed his own removal and still cannot derive the new epoch's token.
    expect(await mls.relayWriteTokenHash(ctx, bob.state)).not.toEqual(removal.nextWriteTokenHash);
    expect(mls.queueIdOf(alice.state.groupContext.groupId)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("certificates are enforced inside MLS", () => {
  let ctx: MitsuMlsContext;
  let permissive: MitsuMlsContext;

  beforeAll(async () => {
    ctx = await mls.createMlsContext();
    // A malicious or buggy creator that skips certificate checks.
    permissive = await mls.createMlsContext({ authService: unsafeTestingAuthenticationService });
  });

  async function welcomeWithIntruder(intruder: Device): Promise<{ welcome: Uint8Array; bob: Person }> {
    const eve = await person(permissive);
    const bob = await person(ctx);
    eve.state = await mls.createGroup(permissive, eve.kp);
    const intruderKp = await mls.createKeyPackage(permissive, intruder);
    const pending = await mls.addMembers(permissive, eve.state, [intruderKp.publicPackage, bob.kp.publicPackage]);
    return { welcome: pending.welcome!, bob };
  }

  it("refuses to join a Welcome whose tree holds a tampered certificate", async () => {
    const mallory = await person(permissive);
    const tampered = identityOf(mallory.device).slice();
    tampered[10]! ^= 0x01;
    const { welcome, bob } = await welcomeWithIntruder(withIdentity(mallory.device, tampered));
    expect(await errorCode(mls.joinFromWelcome(ctx, welcome, [bob.kp]))).toBe("join_failed");
  });

  it("refuses to join when a certificate was issued for another leaf key", async () => {
    const mallory = await person(permissive);
    const other = await person(permissive);
    const { welcome, bob } = await welcomeWithIntruder(withIdentity(mallory.device, identityOf(other.device)));
    expect(await errorCode(mls.joinFromWelcome(ctx, welcome, [bob.kp]))).toBe("join_failed");
  });

  it("refuses to join when a certificate is dated more than a day ahead", async () => {
    const future = await person(permissive, unixNow() + MAX_CLOCK_SKEW_SECONDS + 3600);
    const { welcome, bob } = await welcomeWithIntruder(future.device);
    expect(await errorCode(mls.joinFromWelcome(ctx, welcome, [bob.kp]))).toBe("join_failed");
  });

  it("joins the same kind of Welcome when every certificate is valid", async () => {
    const valid = await person(permissive);
    const { welcome, bob } = await welcomeWithIntruder(valid.device);
    const joined = await mls.joinFromWelcome(ctx, welcome, [bob.kp]);
    expect(mls.membersOf(joined.state)).toHaveLength(3);
  });

  it("rejects a commit that adds a member with an invalid certificate", async () => {
    const eve = await person(permissive);
    const bob = await person(ctx);
    eve.state = await mls.createGroup(permissive, eve.kp);
    const invite = await mls.addMembers(permissive, eve.state, [bob.kp.publicPackage]);
    eve.state = mls.commitAccepted(invite);
    bob.state = (await mls.joinFromWelcome(ctx, invite.welcome!, [bob.kp])).state;

    const mallory = await person(permissive);
    const tampered = identityOf(mallory.device).slice();
    tampered[100]! ^= 0x01;
    const badKp = await mls.createKeyPackage(permissive, withIdentity(mallory.device, tampered));
    const sneaky = await mls.addMembers(permissive, eve.state, [badKp.publicPackage]);
    expect(await errorCode(mls.processIncoming(ctx, bob.state, sneaky.commit))).toBe("mls_rejected");
  });

  it("refuses to add a key package whose certificate does not verify", async () => {
    const alice = await person(ctx);
    alice.state = await mls.createGroup(ctx, alice.kp);
    const mallory = await person(ctx);
    const forged = issueDeviceCertificate({
      uikSecretKey: generateUserIdentityKey().secretKey,
      devicePublicKey: (await person(ctx)).device.signatureKeyPair.publicKey,
      deviceId: mallory.device.deviceId,
      createdAt: unixNow(),
    });
    const badKp = await mls.createKeyPackage(ctx, withIdentity(mallory.device, forged));
    expect(await errorCode(mls.addMembers(ctx, alice.state, [badKp.publicPackage]))).toBe("bad_key_package");
  });
});

describe("key packages, joining, leaving and limits", () => {
  let ctx: MitsuMlsContext;

  beforeAll(async () => {
    ctx = await mls.createMlsContext();
  });

  it("encodes key packages as MLSMessage and decodes them back", async () => {
    const alice = await person(ctx);
    const bytes = mls.encodeKeyPackage(alice.kp.publicPackage);
    expect(mls.encodeKeyPackage(mls.decodeKeyPackage(bytes))).toEqual(bytes);
  });

  it("rejects bytes that are not a key package or not MLS at all", async () => {
    const alice = await person(ctx);
    const bob = await person(ctx);
    alice.state = await mls.createGroup(ctx, alice.kp);
    const pending = await mls.addMembers(ctx, alice.state, [bob.kp.publicPackage]);
    expect(await errorCode(Promise.resolve().then(() => mls.decodeKeyPackage(pending.welcome!)))).toBe("bad_key_package");
    expect(await errorCode(Promise.resolve().then(() => mls.decodeKeyPackage(new Uint8Array([1, 2, 3]))))).toBe("bad_mls_message");
    const oversized = new Uint8Array(mls.MAX_MLS_MESSAGE_BYTES + 1);
    expect(await errorCode(mls.processIncoming(ctx, alice.state, oversized))).toBe("too_large");
    expect(await errorCode(mls.processIncoming(ctx, alice.state, pending.welcome!))).toBe("not_a_group_message");
    expect(await errorCode(mls.joinFromWelcome(ctx, pending.commit, [bob.kp]))).toBe("bad_welcome");
    expect(await errorCode(Promise.resolve().then(() => mls.decodeState(new Uint8Array([9, 9]))))).toBe("bad_state");
  });

  it("joins with whichever stashed key package the Welcome was made for", async () => {
    const alice = await person(ctx);
    const bob = await person(ctx);
    const stash = [bob.kp, await mls.createKeyPackage(ctx, bob.device), await mls.createKeyPackage(ctx, bob.device)];
    alice.state = await mls.createGroup(ctx, alice.kp);
    const pending = await mls.addMembers(ctx, alice.state, [stash[1]!.publicPackage]);
    const joined = await mls.joinFromWelcome(ctx, pending.welcome!, stash);
    expect(joined.keyPackageIndex).toBe(1);
    expect(await errorCode(mls.joinFromWelcome(ctx, pending.welcome!, [stash[0]!, stash[2]!]))).toBe("no_matching_key_package");
  });

  it("lets a member leave by proposal, committed by another member", async () => {
    const [alice, bob, carol] = [await person(ctx), await person(ctx), await person(ctx)];
    alice.state = await mls.createGroup(ctx, alice.kp);
    const invite = await mls.addMembers(ctx, alice.state, [bob.kp.publicPackage, carol.kp.publicPackage]);
    alice.state = mls.commitAccepted(invite);
    bob.state = (await mls.joinFromWelcome(ctx, invite.welcome!, [bob.kp])).state;
    carol.state = (await mls.joinFromWelcome(ctx, invite.welcome!, [carol.kp])).state;

    const leave = await mls.proposeLeave(ctx, bob.state);
    bob.state = leave.newState;
    await receive(ctx, alice, leave.message);
    await receive(ctx, carol, leave.message);
    const pending = await mls.updateKeys(ctx, alice.state);
    alice.state = mls.commitAccepted(pending);
    await receive(ctx, carol, pending.commit);

    expect(mls.membersOf(alice.state)).toHaveLength(2);
    expect(mls.membersOf(carol.state).map((m) => m.uik)).not.toContainEqual(bob.uik.publicKey);
    expect(await receiveText(ctx, carol, await send(ctx, alice, "またね"))).toBe("またね");
  });

  it("refuses to remove itself by commit", async () => {
    const alice = await person(ctx);
    alice.state = await mls.createGroup(ctx, alice.kp);
    expect(await errorCode(mls.removeMembers(ctx, alice.state, [mls.ownLeafIndex(alice.state)]))).toBe("cannot_remove_self");
  });

  it("holds 50 devices, lets the newest join from a 50-member Welcome, and refuses a 51st", async () => {
    const creator = await person(ctx);
    const others: Person[] = [];
    for (let i = 1; i < mls.MAX_GROUP_DEVICES; i++) others.push(await person(ctx));
    creator.state = await mls.createGroup(ctx, creator.kp);
    const pending = await mls.addMembers(ctx, creator.state, others.map((p) => p.kp.publicPackage));
    creator.state = mls.commitAccepted(pending);
    expect(pending.welcome!.length).toBeLessThanOrEqual(mls.MAX_MLS_MESSAGE_BYTES);
    const newest = others[others.length - 1]!;
    newest.state = (await mls.joinFromWelcome(ctx, pending.welcome!, [newest.kp])).state;
    expect(mls.membersOf(newest.state)).toHaveLength(mls.MAX_GROUP_DEVICES);
    const late = await person(ctx);
    expect(await errorCode(mls.addMembers(ctx, creator.state, [late.kp.publicPackage]))).toBe("group_full");
  }, 120_000);
});
