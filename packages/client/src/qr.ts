// A QR code encoder for share links: byte mode at error correction level M, versions 1 to 40,
// following ISO/IEC 18004. Level M survives about 15% damage, enough for a link on a screen.

// Per version, from the standard's table 9 for level M; index 0 is unused.
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];

/** The modules of a QR code, by row then column; true is dark. */
export type QrModules = boolean[][];

/**
 * Encodes `text` as UTF-8 in the smallest version that holds it, with the mask the standard's
 * penalty rules pick. Throws a RangeError past version 40's 2,331 bytes.
 */
export function encodeQr(text: string): QrModules {
  const data = new TextEncoder().encode(text);
  let best: QrModules | undefined;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const modules = encodeQrWithMask(data, mask);
    const score = penalty(modules);
    if (score < bestScore) [best, bestScore] = [modules, score];
  }
  return best!;
}

/** Encodes bytes with a given mask, 0 to 7. */
export function encodeQrWithMask(data: Uint8Array, mask: number): QrModules {
  let version = 1;
  while (dataCodewords(version) * 8 < 4 + (version < 10 ? 8 : 16) + data.length * 8) {
    if (++version > 40) throw new RangeError(`${data.length} bytes don't fit in a QR code at level M; the limit is 2331`);
  }
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => {
    modules[y]![x] = dark;
    reserved[y]![x] = true;
  };

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
      }
    }
  }
  const align = alignmentPositions(version);
  for (const [i, ax] of align.entries()) {
    for (const [j, ay] of align.entries()) {
      const last = align.length - 1;
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  drawFormat(set, size, mask);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }

  const codewords = interleave(version, pad(version, data));
  let bit = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let v = 0; v < size; v++) {
      const y = upward ? size - 1 - v : v;
      for (const x of [right, right - 1]) {
        if (reserved[y]![x]) continue;
        // Modules past the last codeword are remainder bits, which are zero before masking.
        const dark = bit < codewords.length * 8 && ((codewords[bit >>> 3]! >>> (7 - (bit & 7))) & 1) === 1;
        bit++;
        modules[y]![x] = dark !== masked(mask, x, y);
      }
    }
  }
  return modules;
}

function rawModules(version: number): number {
  let n = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (version >= 7) n -= 36;
  }
  return n;
}

function dataCodewords(version: number): number {
  return Math.floor(rawModules(version) / 8) - ECC_PER_BLOCK[version]! * BLOCKS[version]!;
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  const out = [6];
  for (let pos = version * 4 + 10; out.length < count; pos -= step) out.splice(1, 0, pos);
  return out;
}

function drawFormat(set: (x: number, y: number, dark: boolean) => void, size: number, mask: number): void {
  // Level M's two format bits are 00, so the data is the mask alone.
  let rem = mask;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((mask << 10) | rem) ^ 0x5412;
  const at = (i: number) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(8, i, at(i));
  set(8, 7, at(6));
  set(8, 8, at(7));
  set(7, 8, at(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, at(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, at(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, at(i));
  set(8, size - 8, true);
}

function pad(version: number, data: Uint8Array): Uint8Array {
  const capacity = dataCodewords(version);
  const out = new Uint8Array(capacity);
  let bits = 0;
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--, bits++) if ((value >>> i) & 1) out[bits >>> 3]! |= 0x80 >>> (bits & 7);
  };
  put(0b0100, 4);
  put(data.length, version < 10 ? 8 : 16);
  for (const b of data) put(b, 8);
  // The terminator and the bits up to the byte boundary are already zero; pad bytes alternate.
  bits = Math.min(bits + 4, capacity * 8);
  for (let i = Math.ceil(bits / 8), pad = 0xec; i < capacity; i++, pad ^= 0xec ^ 0x11) out[i] = pad;
  return out;
}

function interleave(version: number, data: Uint8Array): number[] {
  const blocks = BLOCKS[version]!;
  const ecc = ECC_PER_BLOCK[version]!;
  const raw = Math.floor(rawModules(version) / 8);
  const short = blocks - (raw % blocks);
  const shortLength = Math.floor(raw / blocks) - ecc;
  const divisor = rsDivisor(ecc);
  const split: { data: Uint8Array; ecc: number[] }[] = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const block = data.subarray(k, (k += shortLength + (i < short ? 0 : 1)));
    split.push({ data: block, ecc: rsRemainder(block, divisor) });
  }
  const out: number[] = [];
  for (let i = 0; i <= shortLength; i++) for (const b of split) if (i < b.data.length) out.push(b.data[i]!);
  for (let i = 0; i < ecc; i++) for (const b of split) out.push(b.ecc[i]!);
  return out;
}

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree: number): number[] {
  const out = new Array<number>(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      out[j] = gfMultiply(out[j]!, root);
      if (j + 1 < degree) out[j]! ^= out[j + 1]!;
    }
    root = gfMultiply(root, 0x02);
  }
  return out;
}

function rsRemainder(data: Uint8Array, divisor: number[]): number[] {
  const out = new Array<number>(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ out.shift()!;
    out.push(0);
    for (const [i, d] of divisor.entries()) out[i]! ^= gfMultiply(d, factor);
  }
  return out;
}

function masked(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}


// The standard's four penalty rules, scored with the format bits drawn. Finder-like patterns are
// runs in the ratio 1:1:3:1:1 at any scale with light four times the unit on one side, and the
// quiet zone counts as light. Readers don't depend on the choice, so this follows Nayuki's
// widely used qrcodegen, whose choices the tests compare against.
function penalty(modules: QrModules): number {
  const size = modules.length;
  let score = 0;
  const lines: boolean[][] = [...modules, ...modules.map((_, x) => modules.map((row) => row[x]!))];
  for (const line of lines) {
    const runs = [0];
    for (const [i, m] of line.entries()) {
      if (m === (runs.length % 2 === 0)) runs[runs.length - 1]!++;
      else runs.push(1);
      if (i === size - 1 || line[i + 1] !== m) {
        const run = runs[runs.length - 1]!;
        if (run >= 5) score += run - 2;
      }
    }
    if (runs.length % 2 === 0) runs.push(0);
    runs[0]! += size;
    runs[runs.length - 1]! += size;
    for (let c = 3; c + 3 < runs.length; c += 2) {
      const n = runs[c - 2]!;
      if (n === 0 || runs[c - 1] !== n || runs[c] !== n * 3 || runs[c + 1] !== n || runs[c + 2] !== n) continue;
      const before = runs[c - 3]!;
      const after = runs[c + 3]!;
      if (before >= n * 4 && after >= n) score += 40;
      if (after >= n * 4 && before >= n) score += 40;
    }
  }
  let dark = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const m = modules[y]![x]!;
      if (m) dark++;
      if (x > 0 && y > 0 && m === modules[y]![x - 1] && m === modules[y - 1]![x] && m === modules[y - 1]![x - 1]) score += 3;
    }
  }
  const total = size * size;
  return score + (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
}
