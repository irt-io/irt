import { call, defineCalls, defineSchema, entity } from "@irtio/client";

export const Hero = entity("hero", { owner: "string", x: "f32", y: "f32" }, { key: "owner" });
export const Crate = entity("crate", { x: "f32", y: "f32", open: "bool" });

export const schema = defineSchema({
  entities: [Hero, Crate],
  calls: defineCalls({ move: call({ dx: "i8", dy: "i8" }), toggle: call({}) }),
});
