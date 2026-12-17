import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { CliError, type Io } from "./api.js";

/** A 4x4 matrix in glTF's order, column by column. */
type Mat = number[];

/** The parts of a glTF's JSON that bake reads, each checked where it's read. */
type Json = Record<string, unknown>;

interface LevelPoint {
  name: string;
  position: [number, number, number];
  rotation: [number, number, number, number];
}

interface Baked {
  /** The level as `trimesh()` in `@irtio/physics/rapier3d` reads it. */
  bytes: Uint8Array;
  vertices: number;
  triangles: number;
  /** The triangles the glTF's meshes had, before welding and simplifying. */
  sourceTriangles: number;
  /** The triangles `simplify` removed beyond those welding did. */
  simplified: number;
  points: string[];
  /** Primitives of points or lines, which have no surface to collide with. */
  skipped: number;
}

/** Extensions that change how a glTF's geometry is read, which bake doesn't read. */
const UNREAD = {
  KHR_draco_mesh_compression: "Draco mesh compression",
  EXT_meshopt_compression: "meshopt compression",
  KHR_meshopt_compression: "meshopt compression",
  EXT_mesh_gpu_instancing: "GPU instancing",
} as const;

/**
 * Required extensions that leave positions, indices and node transforms as plain glTF has them,
 * besides the KHR_materials_ family. Any other is refused, since bake can't tell whether it
 * changes the shape.
 */
const HARMLESS = new Set(["KHR_mesh_quantization", "KHR_texture_transform", "KHR_texture_basisu", "EXT_texture_webp", "EXT_texture_avif", "KHR_lights_punctual"]);

/** Index component types: glTF allows only unsigned bytes, shorts and ints. */
const INDEX_TYPES = new Set([5121, 5123, 5125]);

const isObject = (x: unknown): x is Json => typeof x === "object" && x !== null && !Array.isArray(x);
const isIndex = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 0;

/**
 * Bakes a binary glTF level into one collision mesh in the scene's space and its named points,
 * as the CLI reference's `irt physics bake` says. Throws a CliError for what it can't read.
 */
function bakeLevel(data: Uint8Array, options: { file: string; simplify?: number }): Baked {
  const { file } = options;
  const fail = (message: string): never => {
    throw new CliError(`${file}: ${message}`);
  };
  const { json, bin } = readGlb(data, file);
  const list = (name: string): unknown[] => {
    const x = json[name] ?? [];
    return Array.isArray(x) ? x : fail(`its ${name} isn't a list`);
  };
  for (const ext of list("extensionsRequired")) {
    if (typeof ext !== "string") fail("its extensionsRequired isn't a list of names");
    const name = ext as string;
    if (name in UNREAD) throw new CliError(`${file} needs ${UNREAD[name as keyof typeof UNREAD]}, which irt physics bake doesn't read; export it without`);
    if (!HARMLESS.has(name) && !name.startsWith("KHR_materials_")) {
      throw new CliError(`${file} needs the extension ${name}, which irt physics bake doesn't read; export it without`);
    }
  }
  const buffers = list("buffers").map((b, i) => {
    if (!isObject(b)) return fail(`buffer ${i} isn't an object`);
    if (b.uri === undefined) {
      if (i !== 0 || !bin) fail(`buffer ${i} has no data`);
      return bin!;
    }
    const data = typeof b.uri === "string" ? /^data:[^,]*;base64,(.*)$/s.exec(b.uri) : null;
    if (!data) return fail(`buffer ${i} is the separate file ${String(b.uri)}; export the level as one glTF Binary (.glb) file`);
    return new Uint8Array(Buffer.from(data[1]!, "base64"));
  });
  const read = (index: unknown, type: "VEC3" | "SCALAR") => readAccessor(list("accessors"), list("bufferViews"), buffers, fail, index, type);

  const positions: number[] = [];
  const triangles: number[] = [];
  const points: LevelPoint[] = [];
  let skipped = 0;
  const nodes = list("nodes");
  const meshes = list("meshes");
  const scenes = list("scenes");
  const children = (node: Json, index: number): number[] => {
    const c = node.children ?? [];
    if (!Array.isArray(c) || !c.every(isIndex)) fail(`node ${index}'s children aren't a list of node indices`);
    return c as number[];
  };
  const sceneIndex = json.scene ?? 0;
  if (!isIndex(sceneIndex)) fail(`its scene ${String(json.scene)} isn't a scene index`);
  const scene = scenes[sceneIndex as number];
  let roots: unknown;
  if (scene === undefined) {
    const reached = new Set(nodes.flatMap((n, i) => (isObject(n) ? children(n, i) : [])));
    roots = nodes.map((_, i) => i).filter((i) => !reached.has(i));
  } else {
    roots = isObject(scene) ? (scene.nodes ?? []) : undefined;
  }
  if (!Array.isArray(roots) || !roots.every(isIndex)) return fail(`scene ${String(sceneIndex)}'s nodes aren't a list of node indices`);

  // A stack rather than recursion, so a deep hierarchy can't overflow it, and each node visited
  // once, so a node with two parents, or in a cycle, is refused rather than baked twice.
  const visited = new Set<number>();
  const stack = [...roots].reverse().map((index) => ({ index: index as number, parent: IDENTITY }));
  while (stack.length > 0) {
    const { index, parent } = stack.pop()!;
    const node = nodes[index];
    if (!isObject(node)) fail(`node ${index} doesn't exist`);
    if (visited.has(index)) fail(`node ${index} is reached twice, through two parents or a cycle; a glTF's nodes form a tree`);
    visited.add(index);
    const n = node as Json;
    const label = typeof n.name === "string" ? `node ${n.name}` : `node ${index}`;
    const extensions = isObject(n.extensions) ? n.extensions : {};
    if (extensions.EXT_mesh_gpu_instancing) fail(`${label} uses GPU instancing, which irt physics bake doesn't read; export it without`);
    const world = multiply(parent, local(n, label, fail));
    if (n.mesh !== undefined) {
      const mesh = isIndex(n.mesh) ? meshes[n.mesh] : undefined;
      if (!isObject(mesh)) return fail(`${label} names mesh ${String(n.mesh)}, which doesn't exist`);
      if (!Array.isArray(mesh.primitives)) return fail(`mesh ${String(n.mesh)} has no list of primitives`);
      for (const p of mesh.primitives) {
        if (!isObject(p)) return fail(`mesh ${String(n.mesh)} has a primitive that isn't an object`);
        skipped += addPrimitive(p, read, fail, world, positions, triangles) ? 0 : 1;
      }
    } else if (typeof n.name === "string" && n.name !== "" && children(n, index).length === 0 && n.camera === undefined && !extensions.KHR_lights_punctual) {
      points.push({ name: n.name, position: [world[12]!, world[13]!, world[14]!], rotation: rotationOf(world) });
    }
    for (const child of [...children(n, index)].reverse()) stack.push({ index: child, parent: world });
  }

  const seen = new Set<string>();
  for (const { name } of points) {
    if (seen.has(name)) fail(`two empty nodes are named ${name}, and a level's points need unique names; rename one`);
    seen.add(name);
  }
  const sourceTriangles = triangles.length / 3;
  const welded = weld(positions, triangles, undefined);
  const mesh = options.simplify === undefined ? welded : weld(Array.from(welded.vertices), Array.from(welded.indices), options.simplify);
  if (mesh.indices.length === 0) {
    throw new CliError(`${file} has no triangles${sourceTriangles > 0 ? " left once those with no area are removed" : ""} in its default scene; a level needs a mesh to collide with`);
  }
  return {
    bytes: encodeLevel(mesh.vertices, mesh.indices, points),
    vertices: mesh.vertices.length / 3,
    triangles: mesh.indices.length / 3,
    sourceTriangles,
    simplified: (welded.indices.length - mesh.indices.length) / 3,
    points: points.map((p) => p.name),
    skipped,
  };
}

function readGlb(data: Uint8Array, file: string): { json: Json; bin: Uint8Array | undefined } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.byteLength < 12 || view.getUint32(0, true) !== 0x46546c67) {
    throw new CliError(`${file} isn't a binary glTF file; export the level as glTF Binary (.glb)`);
  }
  if (view.getUint32(4, true) !== 2) throw new CliError(`${file} is glTF version ${view.getUint32(4, true)}; irt physics bake reads glTF 2.0`);
  const total = view.getUint32(8, true);
  if (total > data.byteLength) throw new CliError(`${file} is cut short: its header says ${total} bytes, and it has ${data.byteLength}`);
  let json: unknown;
  let bin: Uint8Array | undefined;
  for (let at = 12; at + 8 <= total; ) {
    const length = view.getUint32(at, true);
    const type = view.getUint32(at + 4, true);
    if (at + 8 + length > total) throw new CliError(`${file} is cut short: a chunk runs past its end`);
    const chunk = data.subarray(at + 8, at + 8 + length);
    if (type === 0x4e4f534a) {
      try {
        json = JSON.parse(new TextDecoder().decode(chunk));
      } catch (e) {
        throw new CliError(`${file}: its JSON doesn't parse: ${(e as Error).message}`);
      }
    } else if (type === 0x004e4942 && !bin) {
      bin = chunk;
    }
    at += 8 + length;
  }
  if (json === undefined) throw new CliError(`${file} has no JSON chunk`);
  if (!isObject(json)) throw new CliError(`${file}: its JSON isn't a glTF object`);
  return { json, bin };
}

type Fail = (message: string) => never;
type Read = (index: unknown, type: "VEC3" | "SCALAR") => Float64Array;

/** Adds a primitive's triangles, placed by `world`, and returns false for one of points or lines. */
function addPrimitive(p: Json, read: Read, fail: Fail, world: Mat, positions: number[], triangles: number[]): boolean {
  const mode = p.mode ?? 4;
  if (!Number.isInteger(mode) || (mode as number) < 0 || (mode as number) > 6) fail(`a primitive has mode ${String(mode)}, which isn't a glTF mode`);
  if ((mode as number) < 4) return false;
  for (const ext of Object.keys(isObject(p.extensions) ? p.extensions : {})) {
    if (ext in UNREAD) fail(`a primitive uses ${UNREAD[ext as keyof typeof UNREAD]}, which irt physics bake doesn't read; export it without`);
  }
  if (!isObject(p.attributes) || p.attributes.POSITION === undefined) fail("a mesh primitive has no POSITION");
  const local = read((p.attributes as Json).POSITION, "VEC3");
  const base = positions.length / 3;
  for (let i = 0; i < local.length; i += 3) {
    const [x, y, z] = [local[i]!, local[i + 1]!, local[i + 2]!];
    const placed = [
      Math.fround(world[0]! * x + world[4]! * y + world[8]! * z + world[12]!),
      Math.fround(world[1]! * x + world[5]! * y + world[9]! * z + world[13]!),
      Math.fround(world[2]! * x + world[6]! * y + world[10]! * z + world[14]!),
    ];
    if (!placed.every(Number.isFinite)) fail(`a primitive's vertex ${i / 3} is at (${placed.join(", ")}), which isn't a place`);
    positions.push(...placed);
  }
  const count = local.length / 3;
  const order = p.indices === undefined ? Array.from({ length: count }, (_, i) => i) : Array.from(read(p.indices, "SCALAR"));
  for (const i of order) if (i >= count) fail(`a primitive's index ${i} is past its ${count} vertices`);
  // A mirroring transform turns triangles inside out, so their order is swapped back to keep
  // which side faces out.
  const mirrored = determinant(world) < 0;
  const add = (a: number, b: number, c: number) => (mirrored ? triangles.push(base + a, base + c, base + b) : triangles.push(base + a, base + b, base + c));
  if (mode === 4) for (let i = 0; i + 2 < order.length; i += 3) add(order[i]!, order[i + 1]!, order[i + 2]!);
  else if (mode === 5) for (let i = 0; i + 2 < order.length; i++) i % 2 === 0 ? add(order[i]!, order[i + 1]!, order[i + 2]!) : add(order[i + 1]!, order[i]!, order[i + 2]!);
  else for (let i = 1; i + 1 < order.length; i++) add(order[0]!, order[i]!, order[i + 1]!);
  return true;
}

function readAccessor(accessors: unknown[], views: unknown[], buffers: Uint8Array[], fail: Fail, index: unknown, type: "VEC3" | "SCALAR"): Float64Array {
  const a = isIndex(index) ? accessors[index] : undefined;
  if (!isObject(a)) return fail(`accessor ${String(index)} doesn't exist`);
  const name = `accessor ${String(index)}`;
  if (a.type !== type) fail(`${name} is ${String(a.type)} where ${type} was expected`);
  if (a.sparse !== undefined) fail(`${name} is sparse, which irt physics bake doesn't read; apply its morph targets and modifiers before exporting`);
  if (a.bufferView === undefined) fail(`${name} has no buffer view, so no data`);
  if (!isIndex(a.count)) fail(`${name}'s count ${String(a.count)} isn't a whole number`);
  if (a.byteOffset !== undefined && !isIndex(a.byteOffset)) fail(`${name}'s byteOffset ${String(a.byteOffset)} isn't a whole number`);
  const componentType = a.componentType as number;
  const size = ({ 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 } as Record<number, number>)[componentType];
  if (size === undefined) fail(`${name} has component type ${String(a.componentType)}, which isn't a glTF type`);
  if (type === "SCALAR" && (!INDEX_TYPES.has(componentType) || a.normalized)) fail(`${name} holds indices as component type ${componentType}, where glTF allows only unsigned whole numbers`);
  const v = isIndex(a.bufferView) ? views[a.bufferView] : undefined;
  if (!isObject(v)) return fail(`${name}'s buffer view ${String(a.bufferView)} doesn't exist`);
  const buffer = isIndex(v.buffer) ? buffers[v.buffer] : undefined;
  if (!buffer) return fail(`buffer view ${String(a.bufferView)}'s buffer ${String(v.buffer)} doesn't exist`);
  if ((v.byteOffset !== undefined && !isIndex(v.byteOffset)) || !isIndex(v.byteLength) || (v.byteStride !== undefined && !isIndex(v.byteStride))) {
    fail(`buffer view ${String(a.bufferView)}'s byteOffset, byteLength or byteStride isn't a whole number`);
  }
  const viewStart = (v.byteOffset as number | undefined) ?? 0;
  const viewEnd = viewStart + (v.byteLength as number);
  if (viewEnd > buffer.byteLength) fail(`buffer view ${String(a.bufferView)} runs past the end of its buffer`);
  const n = type === "VEC3" ? 3 : 1;
  const count = a.count as number;
  const stride = (v.byteStride as number | undefined) ?? size! * n;
  const start = viewStart + ((a.byteOffset as number | undefined) ?? 0);
  if (count > 0 && start + stride * (count - 1) + size! * n > viewEnd) fail(`${name} reads past the end of its buffer view`);
  const out = new Float64Array(count * n);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < n; c++) {
      const at = start + i * stride + c * size!;
      let x: number;
      switch (componentType) {
        case 5120:
          x = view.getInt8(at);
          if (a.normalized) x = Math.max(x / 127, -1);
          break;
        case 5121:
          x = view.getUint8(at);
          if (a.normalized) x /= 255;
          break;
        case 5122:
          x = view.getInt16(at, true);
          if (a.normalized) x = Math.max(x / 32767, -1);
          break;
        case 5123:
          x = view.getUint16(at, true);
          if (a.normalized) x /= 65535;
          break;
        case 5125:
          x = view.getUint32(at, true);
          break;
        default:
          x = view.getFloat32(at, true);
      }
      out[i * n + c] = x;
    }
  }
  return out;
}

const IDENTITY: Mat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function local(node: Json, label: string, fail: Fail): Mat {
  const numbers = (key: string, length: number, otherwise: number[]): number[] => {
    const x = node[key] ?? otherwise;
    if (!Array.isArray(x) || x.length !== length || !x.every(Number.isFinite)) fail(`${label}'s ${key} isn't ${length} numbers`);
    return x as number[];
  };
  if (node.matrix !== undefined) return numbers("matrix", 16, []);
  const [tx, ty, tz] = numbers("translation", 3, [0, 0, 0]);
  const [x, y, z, w] = numbers("rotation", 4, [0, 0, 0, 1]);
  const [sx, sy, sz] = numbers("scale", 3, [1, 1, 1]);
  return [
    (1 - 2 * (y! * y! + z! * z!)) * sx!,
    2 * (x! * y! + z! * w!) * sx!,
    2 * (x! * z! - y! * w!) * sx!,
    0,
    2 * (x! * y! - z! * w!) * sy!,
    (1 - 2 * (x! * x! + z! * z!)) * sy!,
    2 * (y! * z! + x! * w!) * sy!,
    0,
    2 * (x! * z! + y! * w!) * sz!,
    2 * (y! * z! - x! * w!) * sz!,
    (1 - 2 * (x! * x! + y! * y!)) * sz!,
    0,
    tx!,
    ty!,
    tz!,
    1,
  ];
}

function multiply(a: Mat, b: Mat): Mat {
  const out: Mat = [];
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r]! * b[c * 4 + k]!;
      out.push(s);
    }
  }
  return out;
}

function determinant(m: Mat): number {
  return m[0]! * (m[5]! * m[10]! - m[9]! * m[6]!) - m[4]! * (m[1]! * m[10]! - m[9]! * m[2]!) + m[8]! * (m[1]! * m[6]! - m[5]! * m[2]!);
}

/** The rotation of a matrix with its scale taken out, as a unit quaternion x, y, z, w. */
function rotationOf(m: Mat): [number, number, number, number] {
  const sx = Math.hypot(m[0]!, m[1]!, m[2]!) * (determinant(m) < 0 ? -1 : 1);
  const sy = Math.hypot(m[4]!, m[5]!, m[6]!);
  const sz = Math.hypot(m[8]!, m[9]!, m[10]!);
  if (sx === 0 || sy === 0 || sz === 0) return [0, 0, 0, 1];
  const [m00, m10, m20] = [m[0]! / sx, m[1]! / sx, m[2]! / sx];
  const [m01, m11, m21] = [m[4]! / sy, m[5]! / sy, m[6]! / sy];
  const [m02, m12, m22] = [m[8]! / sz, m[9]! / sz, m[10]! / sz];
  let q: [number, number, number, number];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    q = [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s];
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
  }
  const length = Math.hypot(...q) * (q[3] < 0 ? -1 : 1);
  return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}

/**
 * Merges vertices at the same place, or with `simplify` in the same cell of a grid whose cells'
 * diagonal is `simplify`, at their mean, so none moves further than that. Then drops triangles
 * left with no area and repeats of a triangle, in either winding, and vertices no triangle uses.
 */
function weld(positions: number[], triangles: number[], simplify: number | undefined): { vertices: Float32Array; indices: Uint32Array } {
  const cell = simplify === undefined ? 0 : simplify / Math.sqrt(3);
  const slot = new Map<string, number>();
  const sums: number[] = [];
  const counts: number[] = [];
  const remap = new Uint32Array(positions.length / 3);
  for (let i = 0; i < remap.length; i++) {
    const [x, y, z] = [positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!];
    const key = cell ? `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}` : `${x},${y},${z}`;
    let s = slot.get(key);
    if (s === undefined) {
      s = counts.length;
      slot.set(key, s);
      sums.push(0, 0, 0);
      counts.push(0);
    }
    sums[s * 3]! += x;
    sums[s * 3 + 1]! += y;
    sums[s * 3 + 2]! += z;
    counts[s]!++;
    remap[i] = s;
  }
  const merged = new Float32Array(sums.length);
  for (let s = 0; s < counts.length; s++) for (let c = 0; c < 3; c++) merged[s * 3 + c] = sums[s * 3 + c]! / counts[s]!;

  const kept: number[] = [];
  const seen = new Set<string>();
  const at = (i: number, c: number) => merged[i * 3 + c]!;
  for (let t = 0; t < triangles.length; t += 3) {
    const [a, b, c] = [remap[triangles[t]!]!, remap[triangles[t + 1]!]!, remap[triangles[t + 2]!]!];
    if (a === b || b === c || a === c) continue;
    const u = [at(b, 0) - at(a, 0), at(b, 1) - at(a, 1), at(b, 2) - at(a, 2)] as const;
    const v = [at(c, 0) - at(a, 0), at(c, 1) - at(a, 1), at(c, 2) - at(a, 2)] as const;
    const w = [at(c, 0) - at(b, 0), at(c, 1) - at(b, 1), at(c, 2) - at(b, 2)] as const;
    const cross = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
    const longest = Math.max(Math.hypot(...u), Math.hypot(...v), Math.hypot(...w));
    // A sliver whose angles are all within about 1e-6 radians of a line has no surface to speak
    // of, and gives Rapier contact normals that point anywhere.
    if (cross <= 1e-6 * longest * longest) continue;
    const key = [a, b, c].sort((x, y) => x - y).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(a, b, c);
  }

  const used = new Map<number, number>();
  const indices = new Uint32Array(kept.length);
  for (let i = 0; i < kept.length; i++) {
    let n = used.get(kept[i]!);
    if (n === undefined) used.set(kept[i]!, (n = used.size));
    indices[i] = n;
  }
  const vertices = new Float32Array(used.size * 3);
  for (const [from, to] of used) vertices.set(merged.subarray(from * 3, from * 3 + 3), to * 3);
  return { vertices, indices };
}

/**
 * Writes a level in the format `trimesh()` in `packages/physics/src/rapier3d.ts` reads, which
 * documents it: format 1.
 */
function encodeLevel(vertices: Float32Array, indices: Uint32Array, points: LevelPoint[]): Uint8Array {
  const wide = vertices.length / 3 > 0x10000;
  const names = points.map((p) => new TextEncoder().encode(p.name));
  for (const [i, name] of names.entries()) if (name.length > 0xffff) throw new CliError(`a point's name is over 65535 bytes: ${points[i]!.name.slice(0, 40)}...`);
  const size = 20 + vertices.length * 4 + indices.length * (wide ? 4 : 2) + names.reduce((n, name) => n + 30 + name.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([0x49, 0x52, 0x54, 0x4c]);
  view.setUint16(4, 1, true);
  view.setUint16(6, wide ? 1 : 0, true);
  view.setUint32(8, vertices.length / 3, true);
  view.setUint32(12, indices.length / 3, true);
  view.setUint32(16, points.length, true);
  let at = 20;
  for (const v of vertices) {
    view.setFloat32(at, v, true);
    at += 4;
  }
  for (const i of indices) {
    if (wide) view.setUint32(at, i, true);
    else view.setUint16(at, i, true);
    at += wide ? 4 : 2;
  }
  for (const [i, p] of points.entries()) {
    view.setUint16(at, names[i]!.length, true);
    out.set(names[i]!, at + 2);
    at += 2 + names[i]!.length;
    for (const x of [...p.position, ...p.rotation]) {
      view.setFloat32(at, x, true);
      at += 4;
    }
  }
  return out;
}

/** `irt physics bake <file.glb> [--out <file.bin>] [--simplify <metres>]`. */
export function physicsCommand(io: Io, args: string[], flags: { out?: string; simplify?: string }): void {
  const [sub, file, extra] = args;
  if (sub !== "bake") throw new CliError(`${sub === undefined ? "irt physics needs a subcommand" : `irt physics has no subcommand ${sub}`}; run irt physics bake <file.glb>`);
  if (!file) throw new CliError("irt physics bake needs a .glb file, as in irt physics bake level.glb");
  if (extra !== undefined) throw new CliError(`irt physics bake takes one file, not ${extra} as well`);
  let simplify: number | undefined;
  if (flags.simplify !== undefined) {
    simplify = Number(flags.simplify);
    if (!Number.isFinite(simplify) || simplify <= 0) throw new CliError(`--simplify ${flags.simplify} isn't a distance; give the most a vertex may move, in metres, such as --simplify 0.05`);
  }
  const named = flags.out ?? `${file.slice(0, file.length - extname(file).length)}.bin`;
  const input = resolve(io.cwd, file);
  const out = resolve(io.cwd, named);
  if (out === input) throw new CliError(`irt physics bake would write over ${file}; pass --out with another file`);
  let data: Uint8Array;
  try {
    data = readFileSync(input);
  } catch (e) {
    throw new CliError(`can't read ${file}: ${(e as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : (e as Error).message}`);
  }
  const r = bakeLevel(data, { file, simplify });
  try {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, r.bytes);
  } catch (e) {
    throw new CliError(`can't write ${named}: ${(e as Error).message}; pass --out with a file you can write`);
  }
  const count = (n: number, noun: string, nouns = `${noun}s`) => `${n} ${n === 1 ? noun : nouns}`;
  const points = r.points.length === 0 ? "no points" : `${count(r.points.length, "point")} (${r.points.join(", ")})`;
  io.out(`baked ${file} into ${named}: ${count(r.triangles, "triangle")} from ${r.sourceTriangles}, ${count(r.vertices, "vertex", "vertices")}, ${points}, ${(r.bytes.length / 1024).toFixed(1)} KB`);
  if (simplify !== undefined) {
    io.out(`--simplify ${simplify} removed ${count(r.simplified, "triangle")}; detail thinner than ${simplify} m, such as a post or a railing, can be gone, so check it`);
  }
  if (r.skipped > 0) io.out(`skipped ${count(r.skipped, "primitive")} of points or lines, which have no surface to collide with`);
}
