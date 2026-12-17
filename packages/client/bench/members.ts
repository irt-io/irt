// Measures what a prediction bubble of members with a `bytes` field costs a client: a snake
// arena where the stepper moves every snake and writes its trail, a ring buffer of TRAIL bytes,
// so every snake is a member and every replay compares every member's fields. The measured
// client is on a 100 ms round trip at 30 Hz; the room turns the other snakes at random, so
// replays move members as they do in a game. Reports the client's time per tick, the run's time
// less the same run without a prediction. It runs against the built packages:
//
//   npm run build && npm run bench -w packages/client [snakes] [trail bytes]
import { defineRoom } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { defineSchema, defineStepper, entity } from "@irtio/client";

const SNAKES = Number(process.argv[2] ?? 16);
const TRAIL = Number(process.argv[3] ?? 4096);
const TICKS = Number(process.env.TICKS ?? 600);
const RUNS = 3;

const Snake = entity("snake", { owner: "string", x: "f32", y: "f32", heading: "angle", head: "u16", trail: "bytes" });
const schema = defineSchema({ entities: [Snake] });

const stepper = defineStepper<number>({
  step(world, inputs, dt) {
    for (const s of world.all(Snake)) {
      s.heading += (inputs.get(s.owner) ?? 0) * 3 * dt;
      s.x += Math.cos(s.heading) * 6 * dt;
      s.y += Math.sin(s.heading) * 6 * dt;
      const point = new Uint8Array([s.x & 255, (s.x >> 8) & 255, s.y & 255, (s.y >> 8) & 255]);
      s.patch("trail", s.head, point);
      s.head = (s.head + 4) % TRAIL;
    }
  },
});

let seed = 1;
const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

const arena = defineRoom({
  tickRate: 30,
  schema,
  stepper,
  onCreate({ room }) {
    for (let i = 1; i < SNAKES; i++) room.entities.create(Snake, { owner: `bot${i}`, x: 100 + i * 10, y: 100, trail: new Uint8Array(TRAIL) });
  },
  onJoin(conn, { room }) {
    room.entities.create(Snake, { owner: conn.player, x: 100, y: 100, trail: new Uint8Array(TRAIL) });
  },
  onTick({ room }) {
    for (const s of room.entities.all(Snake)) if (s.owner.startsWith("bot") && random() < 0.1) s.heading += (random() - 0.5) * 2;
  },
});

async function run(predict: boolean): Promise<{ ms: number; members: number; memberRate: number }> {
  seed = 1;
  const t = testRoom(arena);
  const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
  let n = 0;
  const me = predict
    ? alice.predict(stepper, { find: (r) => [...r.entities.all(Snake)].find((s) => s.owner === r.player), sample: () => (n++ % 60 < 30 ? 1 : -1) })
    : undefined;
  await t.host.tick(30);
  const start = performance.now();
  await t.host.tick(TICKS);
  const ms = performance.now() - start;
  return { ms, members: me ? me.bubble.size - 1 : 0, memberRate: me?.bubbleDrift.rate ?? 0 };
}

const best = async (predict: boolean) => {
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await run(predict));
  return runs.sort((a, b) => a.ms - b.ms)[0]!;
};

await best(true);
const without = await best(false);
const withPrediction = await best(true);
const perTick = (withPrediction.ms - without.ms) / TICKS;
console.log(`${SNAKES} snakes, ${TRAIL}-byte trails, ${TICKS} ticks at 30 Hz, 100 ms round trip, best of ${RUNS}`);
console.log(`  members ${withPrediction.members}, members mispredicted in ${(withPrediction.memberRate * 100).toFixed(0)}% of replays`);
console.log(`  run without prediction ${without.ms.toFixed(0)} ms, with ${withPrediction.ms.toFixed(0)} ms`);
console.log(`  prediction's time per tick ${perTick.toFixed(3)} ms`);
