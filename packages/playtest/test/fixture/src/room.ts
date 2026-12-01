import { defineRoom } from "@irtio/room";
import { Crate, Hero, schema } from "./schema.js";

export default defineRoom({
  schema,
  // Each hero's owner speaks for it, so everyone hears everyone, when the project has voice.
  voice: {},
  onCreate({ room }) {
    room.entities.create(Crate, { x: 300, y: 200, open: false });
    room.entities.create(Crate, { x: 600, y: 200, open: false });
  },
  onJoin(connection, { room }) {
    if (!room.entities.get(Hero, connection.player)) room.entities.create(Hero, { owner: connection.player, x: 100, y: 300 });
  },
  onPlayerLeave(player, { room }) {
    const hero = room.entities.get(Hero, player);
    if (hero) room.entities.delete(hero);
  },
  calls: {
    move({ dx, dy }, { room, connection }) {
      const hero = room.entities.get(Hero, connection.player);
      if (!hero) return;
      hero.x = Math.min(900, Math.max(0, hero.x + Math.sign(dx) * 10));
      hero.y = Math.min(500, Math.max(0, hero.y + Math.sign(dy) * 10));
    },
    toggle(_, { room }) {
      const [crate] = room.entities.all(Crate);
      if (crate) crate.open = !crate.open;
    },
  },
});
