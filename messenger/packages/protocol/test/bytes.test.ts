import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bytesEqual, compareBytes, concatBytes, fromBase64Url, fromUtf8, toBase64Url, utf8 } from "../src/bytes.ts";
import { ProtocolError } from "../src/errors.ts";

describe("base64url", () => {
  it("matches the RFC 4648 test vectors (url alphabet, no padding)", () => {
    const vectors: [string, string][] = [
      ["", ""],
      ["f", "Zg"],
      ["fo", "Zm8"],
      ["foo", "Zm9v"],
      ["foob", "Zm9vYg"],
      ["fooba", "Zm9vYmE"],
      ["foobar", "Zm9vYmFy"],
    ];
    for (const [plain, encoded] of vectors) {
      expect(toBase64Url(utf8(plain))).toBe(encoded);
      expect(fromUtf8(fromBase64Url(encoded))).toBe(plain);
    }
    expect(toBase64Url(new Uint8Array([0xfb, 0xff, 0xbf]))).toBe("-_-_");
  });

  it("round-trips any byte string", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 512 }), (bytes) => {
        expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
      }),
    );
  });

  it.each(["Zg==", "Zm 9v", "Zm9v+", "Zm9v/", "a", "Zh", "Zm9"])("rejects malformed or non-canonical input %j", (text) => {
    expect(() => fromBase64Url(text)).toThrow(ProtocolError);
  });

  it("decodes only canonical text: re-encoding gives the input back", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(..."ABCabc019-_"), maxLength: 24 }), (text) => {
        let decoded: Uint8Array;
        try {
          decoded = fromBase64Url(text);
        } catch (error) {
          expect(error).toBeInstanceOf(ProtocolError);
          return;
        }
        expect(toBase64Url(decoded)).toBe(text);
      }),
    );
  });
});

describe("utf8 and concat", () => {
  it("rejects malformed UTF-8 instead of replacing it", () => {
    expect(() => fromUtf8(new Uint8Array([0xc3, 0x28]))).toThrow(ProtocolError);
  });

  it("concatenates in order", () => {
    expect(concatBytes(new Uint8Array([1]), new Uint8Array(), new Uint8Array([2, 3]))).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe("compareBytes and bytesEqual", () => {
  it("order byte strings lexicographically", async () => {
    expect(compareBytes(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(-1);
    expect(compareBytes(new Uint8Array([2]), new Uint8Array([1, 9]))).toBe(1);
    expect(compareBytes(new Uint8Array([1]), new Uint8Array([1, 0]))).toBe(-1);
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 8 }), fc.uint8Array({ maxLength: 8 }), (a, b) => {
        expect(compareBytes(a, b) + compareBytes(b, a)).toBe(0);
        expect(bytesEqual(a, b)).toBe(compareBytes(a, b) === 0);
        expect(bytesEqual(a, a.slice())).toBe(true);
      }),
    );
  });
});
