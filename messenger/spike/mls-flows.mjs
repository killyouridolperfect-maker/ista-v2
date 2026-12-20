// Phase 0 spike: verifies that ts-mls covers every protocol flow docs/02-protocol.md depends on.
// Portable: runs unchanged in Node (run-node.mjs) and in a browser (run-browser.mjs).
// Not production code. The checks are meant to be ported to packages/protocol tests (card P1-3).

const te = new TextEncoder();
const td = new TextDecoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));
const ms = async (fn) => {
  const t = performance.now();
  const r = await fn();
  return [r, +(performance.now() - t).toFixed(1)];
};

export async function runSpike(mls, csName, groupSize = 50) {
  const {
    createApplicationMessage, createCommit, createGroup, defaultCredentialTypes, joinGroup,
    processMessage, processKeyPackage, getCiphersuiteImpl, generateKeyPackage, encode, decode,
    mlsMessageEncoder, mlsMessageDecoder, protocolVersions, wireformats, zeroOutUint8Array,
    clientStateEncoder, clientStateDecoder, defaultProposalTypes, getCredentialFromLeafIndex,
    defaultKeyRetentionConfig, defaultLifetimeConfig, defaultKeyPackageEqualityConfig, mlsExporter,
  } = mls;

  const results = [];
  const check = (name, cond, extra = "") => results.push({ name, ok: !!cond, extra });
  const impl = await getCiphersuiteImpl(csName);

  // App-defined AuthenticationService. The real one verifies a device certificate (docs/02 §2.1);
  // here it only checks the identity layout and counts calls, to prove the hook is invoked.
  let authCalls = 0;
  const authService = {
    batchSize: 64,
    async validateCredentialBatch(batches) {
      for (const batch of batches) {
        for (const item of batch) {
          authCalls++;
          try {
            const id = JSON.parse(td.decode(item.credential.identity));
            if (!/^[0-9a-f]{64}$/.test(id.u) || typeof id.d !== "string") return { kind: "error", error: "bad identity" };
          } catch {
            return { kind: "error", error: "unparseable identity" };
          }
        }
      }
      return { kind: "ok" };
    },
  };
  // defaultClientConfig is NOT exported from the ts-mls 2.0.0 index: assemble it from the exported parts.
  const clientConfig = {
    keyRetentionConfig: defaultKeyRetentionConfig,
    lifetimeConfig: defaultLifetimeConfig,
    keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
    paddingConfig: { kind: "padUntilLength", padUntilLength: 1024 },
  };
  const context = { cipherSuite: impl, authService, clientConfig };

  const newDevice = async (label) => {
    const credential = {
      credentialType: defaultCredentialTypes.basic,
      identity: te.encode(JSON.stringify({ u: hex(rnd(32)), d: label })),
    };
    return { label, kp: await generateKeyPackage({ credential, cipherSuite: impl }), state: null };
  };
  const wire = (m) => encode(mlsMessageEncoder, m);
  const unwire = (b) => decode(mlsMessageDecoder, b);
  const recv = async (dev, bytes) => {
    const r = await processMessage({ context, state: dev.state, message: unwire(bytes) });
    dev.state = r.newState;
    r.consumed.forEach(zeroOutUint8Array);
    return r;
  };
  const send = async (dev, text) => {
    const r = await createApplicationMessage({ context, state: dev.state, message: te.encode(text) });
    dev.state = r.newState;
    r.consumed.forEach(zeroOutUint8Array);
    return wire(r.message);
  };
  const leafIndexOf = (state, label) => {
    for (let i = 0; i * 2 < state.ratchetTree.length; i++) {
      if (!state.ratchetTree[i * 2]) continue;
      const id = JSON.parse(td.decode(getCredentialFromLeafIndex(state.ratchetTree, i).identity));
      if (id.d === label) return i;
    }
    return undefined;
  };
  const textOf = (r) => (r.kind === "applicationMessage" ? td.decode(r.message) : null);

  const sizes = {};
  const timesMs = {};
  const [alice, tKp] = await ms(() => newDevice("alice"));
  timesMs.keyPackageGen = tKp;
  const bob = await newDevice("bob");
  const carol = await newDevice("carol");
  sizes.keyPackage = encode(mlsMessageEncoder, {
    keyPackage: bob.kp.publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10,
  }).length;

  // 1) Alice creates a group and adds Bob. Bob joins from the Welcome alone (ratchet tree travels inside it).
  alice.state = await createGroup({ context, groupId: rnd(32), keyPackage: alice.kp.publicPackage, privateKeyPackage: alice.kp.privatePackage });
  const addBob = await processKeyPackage({ context, state: alice.state, keyPackage: bob.kp.publicPackage });
  const [c1, tCommit] = await ms(() => createCommit({ context, state: alice.state, extraProposals: [addBob], ratchetTreeExtension: true }));
  timesMs.commitAddOne = tCommit;
  alice.state = c1.newState;
  c1.consumed.forEach(zeroOutUint8Array);
  const welcomeBytes = wire(c1.welcome);
  sizes.welcome2 = welcomeBytes.length;
  bob.state = await joinGroup({ context, welcome: unwire(welcomeBytes).welcome, keyPackage: bob.kp.publicPackage, privateKeys: bob.kp.privatePackage });
  check("01 Bob joins from the Welcome alone (no out-of-band ratchet tree)", bob.state.groupContext.epoch === alice.state.groupContext.epoch);
  check("02 custom AuthenticationService is invoked", authCalls > 0, `calls=${authCalls}`);

  // 2) Messages in both directions
  const [m1, tEnc] = await ms(() => send(alice, "こんにちは Bob"));
  timesMs.encrypt = tEnc;
  sizes.shortMessagePadded = m1.length;
  const [r1, tDec] = await ms(() => recv(bob, m1));
  timesMs.decrypt = tDec;
  check("03 Alice -> Bob decrypts", textOf(r1) === "こんにちは Bob");
  check("04 Bob -> Alice decrypts", textOf(await recv(alice, await send(bob, "やあ Alice"))) === "やあ Alice");

  // 3) Persist and restore state (IndexedDB round trip)
  const bobStateBytes = encode(clientStateEncoder, bob.state);
  sizes.state2 = bobStateBytes.length;
  bob.state = decode(clientStateDecoder, bobStateBytes);
  check("05 state survives encode/decode", textOf(await recv(bob, await send(alice, "after restore"))) === "after restore");

  // 4) Out-of-order delivery within an epoch
  const o1 = await send(alice, "first");
  const o2 = await send(alice, "second");
  const ro2 = await recv(bob, o2);
  const ro1 = await recv(bob, o1);
  check("06 out-of-order delivery decrypts", textOf(ro2) === "second" && textOf(ro1) === "first");

  // 5) A non-creator (Bob) adds Carol; all three converge
  const addCarol = await processKeyPackage({ context, state: bob.state, keyPackage: carol.kp.publicPackage });
  const c2 = await createCommit({ context, state: bob.state, extraProposals: [addCarol], ratchetTreeExtension: true });
  bob.state = c2.newState;
  await recv(alice, wire(c2.commit));
  carol.state = await joinGroup({ context, welcome: unwire(wire(c2.welcome)).welcome, keyPackage: carol.kp.publicPackage, privateKeys: carol.kp.privatePackage });
  const gm = await send(carol, "はじめまして");
  check("07 three-member group fan-out", textOf(await recv(alice, gm)) === "はじめまして" && textOf(await recv(bob, gm)) === "はじめまして");

  // 6) Two commits race in one epoch. The relay accepts Alice's and answers 409 to Carol, who rolls back.
  const epochBefore = alice.state.groupContext.epoch;
  const ca = await createCommit({ context, state: alice.state }); // empty commit = key update (post-compromise security)
  const cc = await createCommit({ context, state: carol.state });
  alice.state = ca.newState;
  carol.state = cc.newStateOnReject;
  await recv(carol, wire(ca.commit));
  await recv(bob, wire(ca.commit));
  check("08 commit race resolves via newStateOnReject",
    carol.state.groupContext.epoch === alice.state.groupContext.epoch && alice.state.groupContext.epoch === epochBefore + 1n);
  check("09 messages flow after the race", textOf(await recv(alice, await send(carol, "conflict resolved"))) === "conflict resolved");

  // 7) Remove Bob; Bob cannot read the new epoch
  const bobLeaf = leafIndexOf(alice.state, "bob");
  const c3 = await createCommit({
    context, state: alice.state,
    extraProposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: bobLeaf } }],
  });
  alice.state = c3.newState;
  const removal = wire(c3.commit);
  await recv(carol, removal);
  try { await recv(bob, removal); } catch { /* a removed member may reject its own removal: fine */ }
  const secret = await send(alice, "Bob には読めない");
  const carolReads = textOf(await recv(carol, secret));
  let bobReads = null;
  try { bobReads = textOf(await recv(bob, secret)); } catch { bobReads = null; }
  check("10 remaining member reads after removal", carolReads === "Bob には読めない");
  check("11 removed member cannot decrypt the new epoch", bobReads === null);

  // 8) MLS exporter -> per-epoch relay write token; every member derives the same value
  const label = "mitsu relay write v1";
  const tokA = await mlsExporter(alice.state.keySchedule.exporterSecret, label, new Uint8Array(), 32, impl);
  const tokC = await mlsExporter(carol.state.keySchedule.exporterSecret, label, new Uint8Array(), 32, impl);
  check("12 exporter yields the same per-epoch token for all members", hex(tokA) === hex(tokC));

  // 9) Scale: one commit adds groupSize-1 members, the newest member joins, then sends a key-update commit
  const devs = [];
  for (let i = 0; i < groupSize; i++) devs.push(await newDevice(`m${i}`));
  devs[0].state = await createGroup({ context, groupId: rnd(32), keyPackage: devs[0].kp.publicPackage, privateKeyPackage: devs[0].kp.privatePackage });
  const adds = [];
  for (let i = 1; i < groupSize; i++) adds.push(await processKeyPackage({ context, state: devs[0].state, keyPackage: devs[i].kp.publicPackage }));
  const [big, tBig] = await ms(() => createCommit({ context, state: devs[0].state, extraProposals: adds, ratchetTreeExtension: true }));
  devs[0].state = big.newState;
  timesMs[`commitAdd${groupSize - 1}`] = tBig;
  const bigWelcome = wire(big.welcome);
  sizes[`welcome${groupSize}`] = bigWelcome.length;
  const last = devs[groupSize - 1];
  const [, tJoin] = await ms(async () => {
    last.state = await joinGroup({ context, welcome: unwire(bigWelcome).welcome, keyPackage: last.kp.publicPackage, privateKeys: last.kp.privatePackage });
  });
  timesMs[`join${groupSize}`] = tJoin;
  const [upd, tUpd] = await ms(() => createCommit({ context, state: last.state }));
  timesMs[`updateCommit${groupSize}`] = tUpd;
  sizes[`updateCommit${groupSize}`] = wire(upd.commit).length;
  sizes[`state${groupSize}`] = encode(clientStateEncoder, last.state).length;
  const [, tProc] = await ms(() => recv(devs[0], wire(upd.commit)));
  timesMs[`processCommit${groupSize}`] = tProc;

  const passed = results.filter((r) => r.ok).length;
  return {
    ciphersuite: csName,
    passed: `${passed}/${results.length}`,
    allPassed: passed === results.length,
    failures: results.filter((r) => !r.ok),
    sizesBytes: sizes,
    timesMs,
  };
}
