import { describe, expect, it } from "vitest";
import {
  decryptSegment,
  encryptSegment,
  generateSegmentKey,
  importSegmentKey,
  ivForSequence,
} from "../src/crypto/aes";
import { bytesToHex, hexToBytes, utf8 } from "../src/crypto/encoding";
import { unwrapKey, wrapKey } from "../src/crypto/key-wrap";
import { signViewerToken, verifyViewerToken } from "../src/crypto/viewer-token";

describe("AES-128 segment encryption", () => {
  it("derives the IV from the media sequence number, 128-bit big-endian", () => {
    expect(bytesToHex(ivForSequence(0))).toBe("00".repeat(16));
    expect(bytesToHex(ivForSequence(1520))).toBe("000000000000000000000000000005f0");
    expect(bytesToHex(ivForSequence(2 ** 32 + 5))).toBe("00000000000000000000000100000005");
    expect(bytesToHex(ivForSequence(Number.MAX_SAFE_INTEGER))).toBe("0000000000000000001fffffffffffff");
    expect(() => ivForSequence(-1)).toThrow();
  });

  it("matches an OpenSSL known-answer vector (aes-128-cbc, PKCS#7)", async () => {
    // printf 'hello hls segment!' | openssl enc -aes-128-cbc \
    //   -K 000102030405060708090a0b0c0d0e0f -iv 000000000000000000000000000005f0
    const key = await importSegmentKey(hexToBytes("000102030405060708090a0b0c0d0e0f"));
    const ct = await encryptSegment(key, ivForSequence(1520), utf8("hello hls segment!"));
    expect(bytesToHex(new Uint8Array(ct))).toBe(
      "2469f5ca16f1604b129e349c888a25ed74c196704631786059fb3dafac6cd1c6",
    );
  });

  it("decrypts back to the source bytes with the IV rule", async () => {
    const key = await importSegmentKey(generateSegmentKey());
    const src = crypto.getRandomValues(new Uint8Array(188 * 37)); // TS-sized, not block aligned
    for (const seq of [0, 1, 1521, 99999]) {
      const ct = await encryptSegment(key, ivForSequence(seq), src);
      expect(ct.byteLength % 16).toBe(0);
      expect(ct.byteLength).toBeGreaterThan(src.byteLength); // PKCS#7 always pads
      const pt = new Uint8Array(await decryptSegment(key, ivForSequence(seq), ct));
      expect(pt).toEqual(src);
      // Wrong IV (e.g. off-by-one sequence) corrupts the first block.
      const wrong = new Uint8Array(await decryptSegment(key, ivForSequence(seq + 1), ct));
      expect(wrong.slice(0, 16)).not.toEqual(src.slice(0, 16));
      expect(wrong.slice(16)).toEqual(src.slice(16));
    }
  });
});

describe("key wrapping", () => {
  it("round-trips and binds the stream ID", async () => {
    const raw = generateSegmentKey();
    const wrapped = await wrapKey("kek", "stream-a", raw);
    expect(await unwrapKey("kek", "stream-a", wrapped)).toEqual(raw);
    await expect(unwrapKey("kek", "stream-b", wrapped)).rejects.toThrow();
    await expect(unwrapKey("other", "stream-a", wrapped)).rejects.toThrow();
  });
});

describe("viewer tokens", () => {
  const payload = { viewerId: "v1", streamId: "s1", exp: 2000, sid: "sid1" };

  it("signs and verifies", async () => {
    const t = await signViewerToken("secret", payload);
    expect(await verifyViewerToken("secret", t, 1000)).toEqual({ ok: true, payload });
  });

  it("rejects expired, tampered and malformed tokens", async () => {
    const t = await signViewerToken("secret", payload);
    expect(await verifyViewerToken("secret", t, 2000)).toEqual({ ok: false, reason: "expired" });
    expect(await verifyViewerToken("wrong", t, 1000)).toMatchObject({ ok: false, reason: "bad_signature" });
    const [body, sig] = t.split(".");
    const forged = btoa(JSON.stringify({ ...payload, streamId: "s2" })).replace(/=+$/, "");
    expect(await verifyViewerToken("secret", `${forged}.${sig}`, 1000)).toMatchObject({ ok: false });
    expect(await verifyViewerToken("secret", `${body}`, 1000)).toMatchObject({ reason: "malformed" });
    expect(await verifyViewerToken("secret", `${body}.!!`, 1000)).toMatchObject({ reason: "malformed" });
  });
});
