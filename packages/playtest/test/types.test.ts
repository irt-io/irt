// Checked by the package's typecheck; at run time the assertions do nothing.
import { defineSchema, entity } from "@irtio/client";
import { expectTypeOf, it } from "vitest";
import { definePlaytest } from "../src/index.js";

const State = entity("state", { turn: "u8", phase: "string" });
const Mine = entity("private", { coins: "u32" });
const Unit = entity("unit", { x: "f32" });
const schema = defineSchema({ state: State, private: Mine, entities: [Unit] });

it("types ctx.room from the schema the module names, in every function of the module", () => {
  definePlaytest({
    schema,
    join(ctx) {
      expectTypeOf(ctx.room.state.turn).toEqualTypeOf<number>();
    },
    describe(ctx) {
      expectTypeOf(ctx.room.private.coins).toEqualTypeOf<number>();
      expectTypeOf(ctx.rooms[0]!.state.phase).toEqualTypeOf<string>();
      // @ts-expect-error the state has no field score
      return ctx.room.state.score;
    },
    commands: {
      move: {
        description: "Moves",
        args: { x: "number" },
        run(ctx, { x }) {
          expectTypeOf(x).toEqualTypeOf<number>();
          expectTypeOf(ctx.room.state.phase).toEqualTypeOf<string>();
        },
      },
    },
    reflexes: {
      watch: {
        description: "Watches",
        start(ctx) {
          expectTypeOf(ctx.room.state.turn).toEqualTypeOf<number>();
        },
      },
    },
    chat(ctx, text) {
      expectTypeOf(text).toEqualTypeOf<string>();
      expectTypeOf(ctx.room.state.phase).toEqualTypeOf<string>();
      ctx.heard(text, "guest:bo");
    },
  });
});

it("leaves ctx.room's state untyped without a schema", () => {
  definePlaytest({
    describe(ctx) {
      expectTypeOf(ctx.room.state.anything).toBeAny();
    },
  });
});
