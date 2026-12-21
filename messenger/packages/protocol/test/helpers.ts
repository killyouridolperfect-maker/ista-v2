import { ProtocolError } from "../src/errors.ts";

/** Runs fn and reports how it ended: "accepted", a ProtocolError code, or "unexpected_error". */
export function outcome(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof ProtocolError ? error.code : "unexpected_error";
  }
  return "accepted";
}
