import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encodeQr, encodeQrWithMask, type QrModules } from "./qr.js";

// The vectors come from two other encoders at level M in byte mode: python-qrcode 8.2 for a
// given mask, and Nayuki's qrcodegen 1.8.0 for the mask its penalty rules choose. A matrix is
// written as rows of 0 and 1 joined by newlines; long ones are compared by a SHA-256 prefix.

const capacities = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666, 711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911, 1989, 2099, 2213, 2331];

const fixedMask = ["264e1a1f71f07cd8", "6c94e64e21c11915", "d7e799ea6fffe8e4", "a53dacf9df9f765e", "c1b05d8282595941", "88ea1601c72db41c", "dfc919abc94ad80d", "348f0a64a54576c0", "bc1d45e5aed83903", "405ebcd3b24e0e48", "e3447f0552189974", "57d01da45bc81721", "c1849363b7de15d2", "2851a8a761b6fc48", "f92b8c1daed926d7", "2a4d2fd73a6f7c01", "c5526c16c5eda6df", "b6254761f9ee1c13", "4bc66b551cbbaa0f", "2707da4e60c1eec3", "5db85f692f177fe0", "81027dd42db0d739", "d1a2b206fa030f12", "e4b5812d7d44d349", "0ce471cbe1294eb4", "9d1b7765f00a05ca", "c66c16eb373182cb", "3f37d43c8622376c", "85bdc26843e6b53c", "5f5e17aaaafbfadd", "b0c9acddcbddd774", "28e3b83600e45b6a", "3b063eaf6be00d67", "1c662b142b660c81", "4a985b122071adc2", "e201fc0ec92a2bbd", "e5354e7ccbceae0f", "1c1a746e34d699ed", "5470b8c4f6c4ad60", "753773f5508769f2"];

const autoMask = ["b0ab3f80e4260a3d", "e3fb85a18a233666", "daab11a88bd71401", "df9e2f5f78d77914", "1f138f5dbcc0fa8b", "82c0ecc4be702107", "97b0bf013610a4f2", "f92cbba34b58b850", "e808c49e89a06765", "133f94fee821d8d6", "aae0c6890f076441", "cc4d79205079fcac", "b7d1f43e88f2d011", "40e855b732115a0b", "0ac0f0b63464516c", "76fc5346c6043416", "0d949d9a4ad0138b", "a181a320881e0f75", "0e5cbcf9d299ff30", "4ab83e3214856d14", "e1bb9eeb30778fca", "fcbda54d54810bad", "c71c5277d4e7f65d", "24b9e23711aeef9a", "473fbc839f1e0685", "32dc87fcd1ef1798", "da78b0788134b4e4", "67ee2b3a44e1a8a1", "ac80ee857b782686", "222e1723b836a901", "1b47d84dae9fd26b", "12b75575c7bff976", "ef02fb24d8ecb3c3", "3965785c1b89f96d", "c3af3026cc633000", "cf032fb9fe610557", "debf30bc14b73b07", "8096c027d989da15", "aa40fc3ec3b049b8", "8e400c71703a7679"];

function text(n: number): string {
  return Array.from({ length: n }, (_, i) => String.fromCharCode(97 + ((i * 7 + n) % 26))).join("");
}

function rows(m: QrModules): string {
  return m.map((r) => r.map((dark) => (dark ? "1" : "0")).join("")).join("\n");
}

function digest(m: QrModules): string {
  return createHash("sha256").update(rows(m)).digest("hex").slice(0, 16);
}

describe("encodeQr", () => {
  it("encodes a share link like Nayuki's qrcodegen", () => {
    const m = encodeQr("https://my-game.irt-serve.com/?code=ABCDEF");
    expect(m).toHaveLength(29);
    expect(digest(m)).toBe("229a359a825916f4");
  });

  it("encodes a version 1 symbol module for module", () => {
    expect(rows(encodeQr("HELLO WORLD"))).toBe(
      [
        "111111101100101111111",
        "100000100001001000001",
        "101110100101001011101",
        "101110101001001011101",
        "101110101110101011101",
        "100000101001001000001",
        "111111101010101111111",
        "000000001001100000000",
        "100010111111011111001",
        "000100001011100001111",
        "001111110011011010010",
        "111110001100010000000",
        "111110101010101100110",
        "000000001010111101011",
        "111111101110101011010",
        "100000100101110110011",
        "101110101101011000110",
        "101110100100100011011",
        "101110100111000111000",
        "100000100001010000000",
        "111111101111111110101",
      ].join("\n"),
    );
  });

  it("encodes text as UTF-8", () => {
    expect(digest(encodeQr("é"))).toBe("d8e93fdbc07a065e");
    expect(digest(encodeQr("http://127.0.0.1:7350/?room=k3j9x2m4q8w1"))).toBe("f15687bed902fd4d");
  });

  it("fills every version to capacity like python-qrcode with the same mask", () => {
    const got = capacities.map((n, i) => digest(encodeQrWithMask(new TextEncoder().encode(text(n)), (i + 1) % 8)));
    expect(got).toEqual(fixedMask);
  });

  it("pads and picks the mask in every version like qrcodegen", () => {
    const got = capacities.map((n) => digest(encodeQr(text(Math.max(1, n - 7)))));
    expect(got).toEqual(autoMask);
  });

  it("uses the smallest version that holds the text", () => {
    expect(encodeQr(text(14))).toHaveLength(21);
    expect(encodeQr(text(15))).toHaveLength(25);
  });

  it("rejects text past version 40", () => {
    expect(() => encodeQr(text(2332))).toThrow(RangeError);
  });
});
