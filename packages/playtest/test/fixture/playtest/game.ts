import { definePlaytest } from "@irtio/playtest";
import { Crate, Hero } from "../src/schema.js";

export default definePlaytest({
  async join(ctx, { name }) {
    if (sessionStorage.getItem("failJoin")) throw new Error("join refused");
    if (!location.search.includes("menu")) return;
    await ctx.page.fill("#name", name);
    await ctx.page.click("#play");
  },

  describe(ctx) {
    const me = ctx.room.entities.get(Hero, ctx.room.player);
    return {
      me: me && { x: me.x, y: me.y },
      heroes: [...ctx.room.entities.all(Hero)].map((h) => ({ owner: h.owner, x: h.x })),
      crates: [...ctx.room.entities.all(Crate)].map((c) => ({ id: c.id, x: c.x, open: c.open })),
    };
  },

  labels(ctx) {
    return [...ctx.room.entities.all(Crate)].map((c) => ({ x: c.x, y: c.y, text: `crate ${c.id}` }));
  },

  commands: {
    walkTo: {
      description: "Walk left or right to x, stopping within 10 units of it",
      args: { x: "number" },
      async run(ctx, { x }) {
        for (;;) {
          const me = ctx.room.entities.get(Hero, ctx.room.player)!;
          if (Math.abs(me.x - x) < 10) return { x: me.x };
          await ctx.hold(me.x < x ? "ArrowRight" : "ArrowLeft", 100);
        }
      },
    },
    toggleCrate: {
      description: "Press t, which opens or closes the first crate",
      async run(ctx) {
        await ctx.page.press("t");
      },
    },
    shout: {
      description: "Says hey",
      run(ctx) {
        ctx.say("hey");
      },
    },
  },

  events(ctx) {
    ctx.on("presence", (p) => ctx.emit("arrived", p));
  },

  reflexes: {
    ticker: {
      description: "Emits a tick event every 10 frames",
      args: { every: "number?" },
      start(ctx, { every = 10 }) {
        let n = 0;
        ctx.everyFrame(() => {
          if (++n % every === 0) ctx.emit("tick", { n });
        });
      },
    },
  },
});
