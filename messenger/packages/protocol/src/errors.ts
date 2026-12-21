/**
 * Every rejection in the protocol layer throws this, so callers and tests can branch on `code`
 * instead of parsing messages. Messages never contain key material or identifiers (invariant I1).
 */
export class ProtocolError extends Error {
  readonly code: string;

  constructor(code: string, options?: { cause?: unknown }) {
    super(code, options);
    this.name = "ProtocolError";
    this.code = code;
  }
}
