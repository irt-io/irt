// Measures, per world, the memory and step time of the physics stepper at a few body counts:
// boxes dropped in a grid onto a ground, stepped at 30 Hz. It runs against the built packages:
//
//   npm run build && npm run bench -w packages/physics
//
// Each engine and body count runs in a process of its own, since Wasm memory freed by one run
// would be reused by the next. "after free" is the memory still held once the worlds are
// released, since Wasm memory never shrinks, and "after reuse" once as many worlds are made
// again.
import { entity, type Entity, type Kind, type Stepper, type World } from "@irtio/protocol";
import { execFileSync } from "node:child_process";

const WORLDS = 10;
const DT = 1 / 30;

// Rapier doesn't expose its Wasm memory, so keep each instance's as it's made.
const memories: WebAssembly.Memory[] = [];
const instantiate = WebAssembly.instantiate;
WebAssembly.instantiate = (async (...args: Parameters<typeof WebAssembly.instantiate>) => {
  const out = (await instantiate.apply(WebAssembly, args)) as WebAssembly.Instance | WebAssembly.WebAssemblyInstantiatedSource;
  memories.push(("instance" in out ? out.instance : out).exports.memory as WebAssembly.Memory);
  return out;
}) as typeof WebAssembly.instantiate;

const gc = (globalThis as { gc?: () => void }).gc!;

/** Wasm memory after collecting garbage and running finalizers, which free Rapier's objects. */
async function wasmBytes(): Promise<number> {
  gc();
  await new Promise((resolve) => setTimeout(resolve, 500));
  gc();
  return memories.reduce((n, m) => n + m.buffer.byteLength, 0);
}

function fakeWorld(entities: Entity[]): World {
  const byId = new Map(entities.map((e) => [e.id, e]));
  return {
    all: <K extends Kind<any>>(kind: K) => entities.filter((e) => e.kind === kind) as unknown as Entity<K>[],
    get: (id) => byId.get(id),
  };
}

async function engine(name: string): Promise<{ stepper: Stepper<unknown>; entities(n: number): Entity[] }> {
  if (name === "2d") {
    const P = await import("@irtio/physics/rapier2d");
    const Box = entity("box", { x: "f32", y: "f32", angle: "angle" });
    const Ground = entity("ground", { x: "f32", y: "f32" });
    return {
      stepper: P.physics({
        gravity: { x: 0, y: -10 },
        bodies: [
          P.body(Box, { type: "dynamic", colliders: () => P.RAPIER.ColliderDesc.cuboid(0.5, 0.5) }),
          P.body(Ground, { type: "fixed", colliders: () => P.RAPIER.ColliderDesc.cuboid(500, 0.5) }),
        ],
      }),
      entities(n) {
        const out = [{ id: 1, kind: Ground, x: 0, y: -0.5 } as Entity];
        const side = Math.ceil(Math.sqrt(n));
        for (let i = 0; i < n; i++) out.push({ id: i + 2, kind: Box, x: (i % side) * 1.5 - side, y: 1 + Math.floor(i / side) * 1.5, angle: 0 } as Entity);
        return out;
      },
    };
  }
  const P = await import("@irtio/physics/rapier3d");
  const Box = entity("box", { x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32" });
  const Ground = entity("ground", { x: "f32", y: "f32", z: "f32" });
  return {
    stepper: P.physics({
      gravity: { x: 0, y: -10, z: 0 },
      bodies: [
        P.body(Box, { type: "dynamic", colliders: () => P.RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5) }),
        P.body(Ground, { type: "fixed", colliders: () => P.RAPIER.ColliderDesc.cuboid(500, 0.5, 500) }),
      ],
    }),
    entities(n) {
      const out = [{ id: 1, kind: Ground, x: 0, y: -0.5, z: 0 } as Entity];
      const side = Math.ceil(Math.cbrt(n));
      for (let i = 0; i < n; i++) {
        const [a, b, c] = [i % side, Math.floor(i / side) % side, Math.floor(i / side / side)];
        out.push({ id: i + 2, kind: Box, x: a * 1.5 - side, y: 1 + c * 1.5, z: b * 1.5 - side, qx: 0, qy: 0, qz: 0, qw: 1 } as Entity);
      }
      return out;
    },
  };
}

function timed(stepper: Stepper<unknown>, worlds: World[], ticks: number): number[] {
  const times: number[] = [];
  for (let t = 0; t < ticks; t++) {
    for (const w of worlds) {
      const start = performance.now();
      stepper.step(w, new Map(), DT);
      times.push(performance.now() - start);
    }
  }
  return times.sort((a, b) => a - b);
}

const percentile = (sorted: number[], p: number) => +sorted[Math.floor(sorted.length * p)]!.toFixed(3);

async function run(name: string, n: number): Promise<Record<string, string | number>> {
  const { stepper, entities } = await engine(name);
  const base = await wasmBytes();
  let worlds = Array.from({ length: WORLDS }, () => fakeWorld(entities(n)));
  // The first second, while the boxes fall and land.
  const falling = timed(stepper, worlds, 30);
  const used = await wasmBytes();
  const saved = (stepper.save!(worlds[0]!) as Uint8Array).length;
  timed(stepper, worlds, 600);
  const asleep = timed(stepper, worlds, 30);
  // As the room host does when a room leaves it; NO_RELEASE=1 leaves it to the finalizers.
  if (!process.env.NO_RELEASE) for (const w of worlds) stepper.release!(w);
  worlds = [];
  const afterFree = await wasmBytes();
  worlds = Array.from({ length: WORLDS }, () => fakeWorld(entities(n)));
  timed(stepper, worlds, 30);
  const reused = await wasmBytes();
  return {
    engine: name,
    bodies: n,
    "KB per world": Math.round((used - base) / WORLDS / 1024),
    "saved KB": +(saved / 1024).toFixed(1),
    "step ms p50": percentile(falling, 0.5),
    "step ms p99": percentile(falling, 0.99),
    "asleep ms p50": percentile(asleep, 0.5),
    "MB after free": +((afterFree - base) / 1024 / 1024).toFixed(1),
    "MB after reuse": +((reused - base) / 1024 / 1024).toFixed(1),
  };
}

const [name, count] = process.argv.slice(2);
if (name) {
  console.log(JSON.stringify(await run(name, Number(count))));
} else {
  const rows = [];
  for (const e of ["2d", "3d"]) {
    for (const n of [10, 100, 1000]) {
      const out = execFileSync(process.execPath, [...process.execArgv, process.argv[1]!, e, String(n)], { encoding: "utf8" });
      rows.push(JSON.parse(out.trim().split("\n").at(-1)!));
    }
  }
  console.table(rows);
}
