# CLAUDE.md — Mitsu（仮称）messenger

Rules for any Claude session that implements this project. The specs in `docs/` are the source of truth.

## Read first

1. `docs/00-overview.md` (decisions)
2. The task card you are working on in `docs/05-roadmap.md`
3. Only the spec sections that card lists (`docs/01`–`docs/04`)

## Workflow

- One card per session. Do not widen the scope of the card.
- A card is done only when its acceptance criteria pass as automated tests and CI is green.
- If the implementation must differ from the spec, update the spec first and append the reason to the decision log in `docs/00-overview.md`.
- Tick the card in `docs/05-roadmap.md` when done.
- Code, identifiers and code comments in English. UI strings in plain Japanese, no jargon ("E2EE" → 「あなたと相手の端末だけが読めます」).

## Security invariants (never break; same as docs/01 §1.5)

- I1 Never log plaintext, keys, tokens, queue IDs or IP addresses. No `console.*` in `packages/relay` or `packages/protocol` (enforced by lint).
- I2 Only MLSMessage bytes or HPKE-sealed bytes are sent to the relay.
- I3 Never implement crypto primitives. Allowed: ts-mls, @noble/*, @hpke/*, WebCrypto.
- I4 Persist MLS state, sync cursor and decrypted message in one transaction.
- I5 Adopt a commit's `newState` only after the relay answers 201. On 409 adopt `newStateOnReject`, then resync.
- I6 Validate every inbound payload with zod and enforce size limits.
- I7 Zero consumed secrets with `zeroOutUint8Array`.
- I8 Exact dependency versions (no `^`/`~`), commit the lockfile, record why a new dependency is needed.
- I9 No analytics SDKs, external CDNs or external fonts. CSP `default-src 'self'` baseline.
- I10 Never commit signing keys or secrets. Use GitHub Secrets and `wrangler secret`.

## Known pitfalls (verified; Phase 0 details in spike/RESULTS.md)

- ts-mls 2.0.0 does not export `defaultClientConfig` from its index. Build `ClientConfig` from `defaultKeyRetentionConfig`, `defaultLifetimeConfig`, `defaultKeyPackageEqualityConfig` and a `PaddingConfig`; otherwise you get "Cannot read properties of undefined (reading 'maximumTotalLifetime')".
- Importing `ts-mls` requires `@noble/hashes` even though the README dependency table does not list it.
- Pass `ratchetTreeExtension: true` to `createCommit` whenever a Welcome is produced, so joiners need no out-of-band ratchet tree.
- A client cannot process its own commit or decrypt its own application message. Detect echoes by the SHA-256 of the ciphertext (docs/04 §4.6).
- Never `await` WebCrypto or `fetch` inside a Dexie/IndexedDB transaction: compute and encrypt first, then write in one transaction (docs/04 §4.5).
- `processMessage` returns `kind: "newState"` (handshake) or `kind: "applicationMessage"`.
- fast-check 5 has no default export (`import * as fc from "fast-check"`) and `fc.assert` always returns a Promise: `await` it, or the property never fails the test.
- TypeScript stays on 6.0.x until typescript-eslint supports 7 (decision D11). Relative imports use the `.ts` extension.
- `createCommit` returns `consumed` (zero after 201) and `consumedOnReject` (zero after 409). Zeroing the wrong list corrupts the state you keep. Never call ts-mls directly outside `packages/protocol/src/mls.ts`: use `commitAccepted` / `commitRejected`.
- A function that returns a Promise must not throw synchronously: make it `async` so every failure is a rejection.

## Environment

- Node 22 (`node:sqlite` is available and used by the relay tests).
- Playwright and Chromium are pre-installed. Do not `npm install playwright`; from ESM load it with `createRequire(import.meta.url)("playwright")`.
- Install dependencies with `--ignore-scripts` unless a package needs its install script; say why if so.

## Commands

Phase 0 spike (exists now):

```bash
cd messenger/spike && npm ci --ignore-scripts && npm run spike && npm run spike:browser
```

Monorepo (from card P1-1):

```bash
cd messenger
npm ci --ignore-scripts
npm run typecheck && npm run lint && npm test
npm run e2e   # Playwright, from phase 2
```
