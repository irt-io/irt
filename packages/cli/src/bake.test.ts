import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Io } from "./api.js";
import { run } from "./main.js";

interface Primitive {
  positions: number[];
  indices?: number[];
  mode?: number;
}

/** A binary glTF of `nodes`, with each of `meshes` a list of primitives stored as f32 positions and u32 indices. */
function glb(nodes: Record<string, unknown>[], meshes: Primitive[][], extra: Record<string, unknown> = {}): Uint8Array {
  const parts: Buffer[] = [];
  let length = 0;
  const accessors: Record<string, unknown>[] = [];
  const bufferViews: Record<string, unknown>[] = [];
  const add = (bytes: Buffer, accessor: Record<string, unknown>) => {
    bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length });
    parts.push(bytes);
    length += bytes.length;
    accessors.push({ ...accessor, bufferView: bufferViews.length - 1 });
    return accessors.length - 1;
  };
  const gltfMeshes = meshes.map((primitives) => ({
    primitives: primitives.map((p) => ({
      attributes: { POSITION: add(Buffer.from(new Float32Array(p.positions).buffer), { componentType: 5126, count: p.positions.length / 3, type: "VEC3" }) },
      ...(p.indices && { indices: add(Buffer.from(new Uint32Array(p.indices).buffer), { componentType: 5125, count: p.indices.length, type: "SCALAR" }) }),
      ...(p.mode !== undefined && { mode: p.mode }),
    })),
  }));
  const children = new Set(nodes.flatMap((n) => (n.children as number[] | undefined) ?? []));
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i).filter((i) => !children.has(i)) }],
    nodes,
    meshes: gltfMeshes,
    accessors,
    bufferViews,
    buffers: [{ byteLength: length }],
    ...extra,
  };
  return pack(json, Buffer.concat(parts));
}

/** A binary glTF of `json` and its BIN chunk as given. */
function pack(json: unknown, data: Buffer): Uint8Array {
  const pad = (b: Buffer, fill: number) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4, fill)]);
  const text = pad(Buffer.from(JSON.stringify(json)), 0x20);
  const bin = pad(data, 0);
  const chunk = (type: number, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(body.length, 0);
    head.writeUInt32LE(type, 4);
    return Buffer.concat([head, body]);
  };
  const body = Buffer.concat([chunk(0x4e4f534a, text), chunk(0x004e4942, bin)]);
  const header = Buffer.alloc(12);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + body.length, 8);
  return Buffer.concat([header, body]);
}

/** A box of half extents (hx, hy, hz) as an exporter writes it: four vertices a face, wound outward. */
function box(hx: number, hy: number, hz: number): Primitive {
  const h = [hx, hy, hz];
  const positions: number[] = [];
  const indices: number[] = [];
  // For each face, the axis, its side, and two axes whose cross product points out.
  const faces: [number, number, number, number][] = [
    [0, 1, 1, 2],
    [0, -1, 2, 1],
    [1, 1, 2, 0],
    [1, -1, 0, 2],
    [2, 1, 0, 1],
    [2, -1, 1, 0],
  ];
  for (const [axis, side, u, v] of faces) {
    const base = positions.length / 3;
    for (const [a, b] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      const p = [0, 0, 0];
      p[axis] = side * h[axis]!;
      p[u] = a! * h[u]!;
      p[v] = b! * h[v]!;
      positions.push(...p);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions, indices };
}

/** A flat square of `n` by `n` quads, each `step` wide, in the xz plane. */
function grid(n: number, step: number): Primitive {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let z = 0; z <= n; z++) for (let x = 0; x <= n; x++) positions.push(x * step, 0, z * step);
  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      const i = z * (n + 1) + x;
      indices.push(i, i + n + 1, i + 1, i + 1, i + n + 1, i + n + 2);
    }
  }
  return { positions, indices };
}

/** Reads a baked level as its format says, apart from @irtio/physics's reader. */
function readLevel(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(Buffer.from(bytes.subarray(0, 4)).toString("ascii")).toBe("IRTL");
  expect(view.getUint16(4, true)).toBe(1);
  const wide = (view.getUint16(6, true) & 1) === 1;
  const [v, t, p] = [view.getUint32(8, true), view.getUint32(12, true), view.getUint32(16, true)];
  let at = 20;
  const vertices: [number, number, number][] = [];
  for (let i = 0; i < v; i++, at += 12) vertices.push([view.getFloat32(at, true), view.getFloat32(at + 4, true), view.getFloat32(at + 8, true)]);
  const triangles: [number, number, number][] = [];
  const index = () => {
    const i = wide ? view.getUint32(at, true) : view.getUint16(at, true);
    at += wide ? 4 : 2;
    return i;
  };
  for (let i = 0; i < t; i++) triangles.push([index(), index(), index()]);
  const points: { name: string; values: number[] }[] = [];
  for (let i = 0; i < p; i++) {
    const length = view.getUint16(at, true);
    const name = Buffer.from(bytes.subarray(at + 2, at + 2 + length)).toString("utf8");
    at += 2 + length;
    const values = Array.from({ length: 7 }, (_, n) => view.getFloat32(at + n * 4, true));
    at += 28;
    points.push({ name, values });
  }
  expect(at).toBe(bytes.length);
  return { wide, vertices, triangles, points };
}

function io(cwd: string): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { cwd, env: {}, lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l) };
}

async function bake(file: Uint8Array, ...flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "irt-bake-"));
  writeFileSync(join(dir, "level.glb"), file);
  const t = io(dir);
  const code = await run(["physics", "bake", "level.glb", ...flags], t);
  return { code, t, level: code === 0 ? readLevel(readFileSync(join(dir, "level.bin"))) : undefined };
}

/** Each triangle's normal, from its winding, dotted with the way from `center` to it. */
function outwardness(level: ReturnType<typeof readLevel>, center: [number, number, number]): number[] {
  return level.triangles.map(([a, b, c]) => {
    const [p, q, r] = [level.vertices[a]!, level.vertices[b]!, level.vertices[c]!];
    const u = q.map((x, i) => x - p[i]!);
    const v = r.map((x, i) => x - p[i]!);
    const n = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
    const mid = [0, 1, 2].map((i) => (p[i]! + q[i]! + r[i]!) / 3 - center[i]!);
    return n[0]! * mid[0]! + n[1]! * mid[1]! + n[2]! * mid[2]!;
  });
}

const half = Math.SQRT1_2;

describe("irt physics bake", () => {
  it("welds a box's split vertices and places it by its nodes' transforms, wound outward", async () => {
    // A parent turned 90 degrees about y and moved 10 along x; its child doubles the box and
    // moves it to (0, 1, 3), which the turn takes to (3, 1, 0).
    const nodes = [
      { name: "ground", translation: [10, 0, 0], rotation: [0, half, 0, half], children: [1, 2] },
      { name: "block", translation: [0, 1, 3], scale: [2, 2, 2], mesh: 0 },
      { name: "spawn", translation: [0, 0, 5] },
    ];
    const { code, t, level } = await bake(glb(nodes, [[box(0.5, 0.5, 0.5)]]));
    expect(t.errors).toEqual([]);
    expect(code).toBe(0);
    expect(t.lines).toEqual([`baked level.glb into level.bin: 12 triangles from 12, 8 vertices, 1 point (spawn), ${(readFileSync(join(t.cwd, "level.bin")).length / 1024).toFixed(1)} KB`]);
    expect(level!.wide).toBe(false);
    const axis = (i: number) => level!.vertices.map((v) => v[i]!);
    expect([Math.min(...axis(0)), Math.max(...axis(0))]).toEqual([expect.closeTo(12, 5), expect.closeTo(14, 5)]);
    expect([Math.min(...axis(1)), Math.max(...axis(1))]).toEqual([expect.closeTo(0, 5), expect.closeTo(2, 5)]);
    expect([Math.min(...axis(2)), Math.max(...axis(2))]).toEqual([expect.closeTo(-1, 5), expect.closeTo(1, 5)]);
    for (const d of outwardness(level!, [13, 1, 0])) expect(d).toBeGreaterThan(0);
    const [spawn] = level!.points;
    expect(spawn!.name).toBe("spawn");
    const expected = [15, 0, 0, 0, half, 0, half];
    spawn!.values.forEach((x, i) => expect(x).toBeCloseTo(expected[i]!, 5));
  });

  it("keeps triangles facing out under a mirroring scale", async () => {
    const { level } = await bake(glb([{ scale: [-1, 1, 1], translation: [4, 0, 0], mesh: 0 }], [[box(1, 1, 1)]]));
    for (const d of outwardness(level!, [4, 0, 0])) expect(d).toBeGreaterThan(0);
  });

  it("takes a node's matrix, column by column", async () => {
    // Moved to (0, 5, 0) and scaled by 3 along z.
    const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 3, 0, 0, 5, 0, 1];
    const { level } = await bake(glb([{ matrix, mesh: 0 }], [[box(1, 1, 1)]]));
    expect(Math.max(...level!.vertices.map((v) => v[1]!))).toBeCloseTo(6, 5);
    expect(Math.max(...level!.vertices.map((v) => v[2]!))).toBeCloseTo(3, 5);
  });

  it("makes points only of named nodes with no mesh, children, camera or light", async () => {
    const nodes = [
      { mesh: 0 },
      { name: "flag-red", translation: [1, 2, 3] },
      { name: "pickups", children: [3] },
      { name: "pickup-1" },
      { name: "camera", camera: 0 },
      { name: "sun", extensions: { KHR_lights_punctual: { light: 0 } } },
      { translation: [0, 0, 0] },
    ];
    const { t, level } = await bake(glb(nodes, [[box(1, 1, 1)]], { cameras: [{ type: "perspective", perspective: { yfov: 1, znear: 0.1 } }] }));
    expect(level!.points.map((p) => p.name)).toEqual(["flag-red", "pickup-1"]);
    expect(t.lines[0]).toContain("2 points (flag-red, pickup-1)");
  });

  it("drops triangles with no area, repeated indices or a repeat in either winding", async () => {
    const positions = [0, 0, 0, 1, 0, 0, 0, 0, 1, 2, 0, 0, 0, 0, 0];
    // A good triangle, it again wound the other way, a straight line, an index twice, and a
    // triangle whose corners are two vertices at one place.
    const indices = [0, 1, 2, 0, 2, 1, 0, 1, 3, 0, 0, 2, 0, 4, 1];
    const { level, t } = await bake(glb([{ mesh: 0 }], [[{ positions, indices }]]));
    expect(level!.triangles).toEqual([[0, 1, 2]]);
    expect(level!.vertices).toHaveLength(3);
    expect(t.lines[0]).toContain("1 triangle from 5");
  });

  it("reads triangle strips and fans, and skips lines", async () => {
    const strip = { positions: [0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 1], mode: 5 };
    const fan = { positions: [0, 1, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1], mode: 6 };
    const line = { positions: [0, 0, 0, 5, 5, 5], mode: 1 };
    const { level, t } = await bake(glb([{ mesh: 0 }], [[strip, fan, line]]));
    expect(level!.triangles).toHaveLength(4);
    // Both strips' triangles face the same way: up, as their first does.
    for (const [a, b, c] of level!.triangles.slice(0, 2)) {
      const [p, q, r] = [level!.vertices[a]!, level!.vertices[b]!, level!.vertices[c]!];
      expect((q[2]! - p[2]!) * (r[0]! - p[0]!) - (q[0]! - p[0]!) * (r[2]! - p[2]!)).toBeGreaterThan(0);
    }
    expect(t.lines[1]).toBe("skipped 1 primitive of points or lines, which have no surface to collide with");
  });

  it("merges vertices with --simplify, moving none further than its tolerance", async () => {
    const square = grid(50, 0.02);
    const plain = await bake(glb([{ mesh: 0 }], [[square]]));
    expect(plain.level!.vertices).toHaveLength(51 * 51);
    const { level, t } = await bake(glb([{ mesh: 0 }], [[square]]), "--simplify", "0.1");
    expect(level!.vertices.length).toBeLessThan((51 * 51) / 4);
    expect(t.lines[1]).toBe(`--simplify 0.1 removed ${5000 - level!.triangles.length} triangles; detail thinner than 0.1 m, such as a post or a railing, can be gone, so check it`);
    // Each source vertex went to its cell's mean, so one of the merged vertices is within 0.1 of it.
    let furthest = 0;
    for (let i = 0; i < square.positions.length; i += 3) {
      const [x, y, z] = square.positions.slice(i, i + 3) as [number, number, number];
      furthest = Math.max(furthest, Math.min(...level!.vertices.map(([vx, vy, vz]) => Math.hypot(vx - x, vy - y, vz - z))));
    }
    expect(furthest).toBeGreaterThan(0.01);
    expect(furthest).toBeLessThanOrEqual(0.1);
  });

  it("writes u32 indices for a mesh of over 65536 vertices", async () => {
    const { level } = await bake(glb([{ mesh: 0 }], [[grid(260, 1)]]));
    expect(level!.wide).toBe(true);
    expect(level!.vertices).toHaveLength(261 * 261);
    expect(level!.triangles.reduce((m, t) => Math.max(m, ...t), 0)).toBe(261 * 261 - 1);
  });

  it("reads u8 and u16 indices, strided, offset and quantized positions, and embedded buffers", async () => {
    const triangle = (positions: Record<string, unknown>, indices: Record<string, unknown>, views: Record<string, unknown>[], bin: Buffer, buffer: Record<string, unknown> = {}) =>
      pack(
        {
          asset: { version: "2.0" },
          scenes: [{ nodes: [0] }],
          nodes: [{ mesh: 0 }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
          accessors: [
            { bufferView: 0, count: 3, type: "VEC3", ...positions },
            { bufferView: 1, count: 3, type: "SCALAR", ...indices },
          ],
          bufferViews: views,
          buffers: [{ byteLength: bin.length, ...buffer }],
        },
        Object.keys(buffer).length ? Buffer.alloc(0) : bin,
      );
    const expected = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 0, 1],
    ];
    // Positions interleaved with a fourth float, 8 bytes into their view, and u8 indices.
    const interleaved = Buffer.concat([Buffer.alloc(8), Buffer.from(new Float32Array([0, 0, 0, 9, 1, 0, 0, 9, 0, 0, 1, 9]).buffer), Buffer.from([0, 1, 2, 0])]);
    const strided = triangle({ componentType: 5126, byteOffset: 8 }, { componentType: 5121 }, [
      { buffer: 0, byteOffset: 0, byteLength: 56, byteStride: 16 },
      { buffer: 0, byteOffset: 56, byteLength: 3 },
    ], interleaved);
    // KHR_mesh_quantization: normalized i16 positions, padded to 8 bytes each, and u16 indices.
    const shorts = Buffer.concat([Buffer.from(new Int16Array([0, 0, 0, 0, 32767, 0, 0, 0, 0, 0, 32767, 0]).buffer), Buffer.from(new Uint16Array([0, 1, 2, 0]).buffer)]);
    const quantized = triangle({ componentType: 5122, normalized: true }, { componentType: 5123 }, [
      { buffer: 0, byteOffset: 0, byteLength: 24, byteStride: 8 },
      { buffer: 0, byteOffset: 24, byteLength: 6 },
    ], shorts);
    const plain = Buffer.concat([Buffer.from(new Float32Array(expected.flat()).buffer), Buffer.from(new Uint16Array([0, 1, 2, 0]).buffer)]);
    const views = [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ];
    const embedded = triangle({ componentType: 5126 }, { componentType: 5123 }, views, plain, { uri: `data:application/octet-stream;base64,${plain.toString("base64")}` });
    for (const file of [strided, quantized, embedded]) {
      const { level, t } = await bake(file);
      expect(t.errors).toEqual([]);
      expect(level!.vertices.map((v) => v.map((x) => Math.round(x * 1000) / 1000))).toEqual(expected);
      expect(level!.triangles).toEqual([[0, 1, 2]]);
    }
  });

  it("writes to --out in a directory it makes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "irt-bake-"));
    writeFileSync(join(dir, "arena.glb"), glb([{ mesh: 0 }], [[box(1, 1, 1)]]));
    const t = io(dir);
    expect(await run(["physics", "bake", "arena.glb", "--out", "web/levels/arena.bin"], t)).toBe(0);
    expect(readLevel(readFileSync(join(dir, "web", "levels", "arena.bin"))).triangles).toHaveLength(12);
  });

  it("writes to --out, relative to the current directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "irt-bake-"));
    writeFileSync(join(dir, "arena.glb"), glb([{ mesh: 0 }], [[box(1, 1, 1)]]));
    const t = io(dir);
    expect(await run(["physics", "bake", "arena.glb", "--out", "collision.bin"], t)).toBe(0);
    expect(t.lines[0]).toMatch(/^baked arena\.glb into collision\.bin: 12 triangles/);
    expect(readLevel(readFileSync(join(dir, "collision.bin"))).triangles).toHaveLength(12);
  });

  it("bakes a hierarchy 20000 nodes deep", async () => {
    const nodes: Record<string, unknown>[] = Array.from({ length: 20000 }, (_, i) => ({ children: [i + 1], translation: [0, 0.001, 0] }));
    nodes.push({ mesh: 0 });
    const { level } = await bake(glb(nodes, [[box(1, 1, 1)]]));
    expect(Math.max(...level!.vertices.map((v) => v[1]!))).toBeCloseTo(21, 2);
  });

  it("refuses what it can't read, with what to do instead", async () => {
    // A box whose accessors, positions then indices, are changed by `positions` and `indices`.
    const boxWith = (positions: Record<string, unknown>, indices: Record<string, unknown> = {}) =>
      glb([{ mesh: 0 }], [[box(1, 1, 1)]], {
        accessors: [
          { bufferView: 0, componentType: 5126, count: 24, type: "VEC3", ...positions },
          { bufferView: 1, componentType: 5125, count: 36, type: "SCALAR", ...indices },
        ],
      });
    const cases: [Uint8Array, string][] = [
      [new TextEncoder().encode('{"asset":{"version":"2.0"}}'), "irt: level.glb isn't a binary glTF file; export the level as glTF Binary (.glb)"],
      [glb([{ mesh: 0 }], [[box(1, 1, 1)]], { extensionsRequired: ["KHR_draco_mesh_compression"] }), "irt: level.glb needs Draco mesh compression, which irt physics bake doesn't read; export it without"],
      [glb([{ mesh: 0 }, { name: "spawn" }, { name: "spawn" }], [[box(1, 1, 1)]]), "irt: level.glb: two empty nodes are named spawn, and a level's points need unique names; rename one"],
      [glb([{ name: "spawn" }], []), "irt: level.glb has no triangles in its default scene; a level needs a mesh to collide with"],
      [glb([{ mesh: 0 }], [[box(1, 1, 1)]], { buffers: [{ uri: "level0.bin", byteLength: 1 }] }), "irt: level.glb: buffer 0 is the separate file level0.bin; export the level as one glTF Binary (.glb) file"],
      [glb([{ mesh: 0 }], [[box(1, 1, 1)]], { extensionsRequired: ["EXT_meshopt_compression"] }), "irt: level.glb needs meshopt compression, which irt physics bake doesn't read; export it without"],
      [glb([{ mesh: 0 }], [[box(1, 1, 1)]], { extensionsRequired: ["KHR_materials_variants", "ACME_warp"] }), "irt: level.glb needs the extension ACME_warp, which irt physics bake doesn't read; export it without"],
      [glb([{ mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: {} } } }], [[box(1, 1, 1)]]), "irt: level.glb: node 0 uses GPU instancing, which irt physics bake doesn't read; export it without"],
      [Buffer.from(glb([{ mesh: 0 }], [[box(1, 1, 1)]])).subarray(0, 100), "irt: level.glb is cut short: its header says 896 bytes, and it has 100"],
      [pack([1], Buffer.alloc(0)), "irt: level.glb: its JSON isn't a glTF object"],
      [glb([{ mesh: 0 }], [[box(1, 1, 1)]], { nodes: { a: 1 } }), "irt: level.glb: its nodes isn't a list"],
      [glb([{ mesh: 0, matrix: [1, 0, 0] }], [[box(1, 1, 1)]]), "irt: level.glb: node 0's matrix isn't 16 numbers"],
      [glb([{ mesh: 0, translation: ["a", 0, 0] }], [[box(1, 1, 1)]]), "irt: level.glb: node 0's translation isn't 3 numbers"],
      [glb([{ mesh: 0, scale: [1, null, 1] }], [[box(1, 1, 1)]]), "irt: level.glb: node 0's scale isn't 3 numbers"],
      [glb([{ mesh: 0 }], [[box(1, 1, 1)]], { meshes: [{}] }), "irt: level.glb: mesh 0 has no list of primitives"],
      [glb([{ mesh: 0 }], [[box(1, 1, 1)]], { meshes: [{ primitives: [{}] }] }), "irt: level.glb: a mesh primitive has no POSITION"],
      [glb([{ mesh: 0 }], [[{ positions: [0, 0, 0, Number.POSITIVE_INFINITY, 0, 0, 0, 0, 1] }]]), "irt: level.glb: a primitive's vertex 1 is at (Infinity, NaN, NaN), which isn't a place"],
      [glb([{ children: [1, 1] }, { mesh: 0 }], [[box(1, 1, 1)]]), "irt: level.glb: node 1 is reached twice, through two parents or a cycle; a glTF's nodes form a tree"],
      [boxWith({ sparse: { count: 1 } }), "irt: level.glb: accessor 0 is sparse, which irt physics bake doesn't read; apply its morph targets and modifiers before exporting"],
      [boxWith({ byteOffset: -8 }), "irt: level.glb: accessor 0's byteOffset -8 isn't a whole number"],
      [boxWith({ count: 1e15 }), "irt: level.glb: accessor 0 reads past the end of its buffer view"],
      [boxWith({}, { componentType: 5120 }), "irt: level.glb: accessor 1 holds indices as component type 5120, where glTF allows only unsigned whole numbers"],
    ];
    for (const [file, message] of cases) {
      const { code, t } = await bake(file);
      expect(code).toBe(1);
      expect(t.errors).toEqual([message]);
    }
    expect((await bake(glb([{ mesh: 0 }], [[box(1, 1, 1)]]), "--simplify", "0")).t.errors).toEqual([
      "irt: --simplify 0 isn't a distance; give the most a vertex may move, in metres, such as --simplify 0.05",
    ]);
  });

  it("needs its subcommand and a file, and has usage", async () => {
    const t = io(tmpdir());
    expect(await run(["physics"], t)).toBe(1);
    expect(await run(["physics", "bake"], t)).toBe(1);
    expect(await run(["physics", "bake", "missing.glb"], t)).toBe(1);
    expect(t.errors).toEqual([
      "irt: irt physics needs a subcommand; run irt physics bake <file.glb>",
      "irt: irt physics bake needs a .glb file, as in irt physics bake level.glb",
      "irt: can't read missing.glb: no such file",
    ]);
    expect(await run(["help", "physics"], t)).toBe(0);
    expect(t.lines[0]!.split("\n")[0]).toBe("usage: irt physics bake <file.glb> [--out <file.bin>] [--simplify <metres>]");
  });
});
