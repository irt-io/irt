import { IrtError } from "@irtio/client";
import { call, CloseCode, decodeServer, defineCalls, defineSchema, encodeClient, entity, FLAG_JSON, HANDOFF_DEADLINE, PROTOCOL_VERSION, type ServerMessage } from "@irtio/protocol";
import { defineRoom, HandoffFailed, MAX_HANDOFF_DATA, type Room } from "@irtio/room";
import { type HostFrame, NativeHost } from "@irtio/room/host";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { createTestHost, type LobbyRoom, nativeTestHost, type TestClient, TestClock, type TestHandoff, type TestHost } from "./index.js";

const Score = entity("score", { points: "u16" });
const matchSchema = defineSchema({ state: Score });
const Hall = entity("hall", { seeks: "u16" });

/** The room lobbies hand off to: it records what it was told before onCreate. */
function match(log: string[] = []) {
  return defineRoom({ tickRate: 20,
    schema: matchSchema,
    bots: { racer: { start: (bot) => void log.push(`start ${bot.player}`) } },
    onCreate({ room }) {
      log.push(`create from ${room.from?.lobby ?? "nowhere"} with ${[...room.bots].map((b) => `${b.player} ${b.behaviour}`).join(", ") || "no bots"}`);
    },
  });
}

let hosts: TestHost<any, any, any, any>[] = [];
afterEach(() => {
  for (const h of hosts) h.parent.close();
  hosts = [];
});

function lobbyHost(type: LobbyRoom, log: string[] = [], matchRoom: ReturnType<typeof defineRoom> = match(log)) {
  const host = createTestHost(type, { types: { match: matchRoom } });
  hosts.push(host);
  return host;
}

const phase = (c: TestClient<any, any, any>) => c.client.lobby?.phase;
const moved = (c: TestClient<any, any, any>): TestHandoff => {
  expect(c.handoffs).toHaveLength(1);
  return c.handoffs[0]!;
};

describe("a lobby", () => {
  it("counts down once everyone is ready, then moves its people into a new room", async () => {
    const log: string[] = [];
    const host = lobbyHost({ lobby: { minPlayers: 2, maxPlayers: 4, countdown: 3, to: { type: "match" } } }, log);
    const lobby = host.room("lobby");
    const ada = await lobby.connect({ player: "ada" });
    const bob = await lobby.connect({ player: "bob" });
    await host.tick();
    expect(ada.client.lobby).toEqual({ phase: "waiting", ready: [], startsAt: null, min: 2, max: 4, failed: null });

    await ada.client.setLobbyReady(true);
    await host.tick();
    expect(phase(ada)).toBe("waiting");
    expect(ada.client.lobby?.ready).toEqual(["ada"]);
    await bob.client.setLobbyReady(true);
    await host.tick();
    expect(phase(bob)).toBe("countdown");
    expect(bob.client.lobby?.startsAt).toBe(host.clock.wall() - 50 + 3000);

    await host.advance(3000);
    await host.tick(4);
    const to = moved(ada);
    expect(to).toMatchObject({ type: "match" });
    expect(moved(bob).room).toBe(to.room);
    expect(ada.client.readyState).toBe("closed");
    const next = to.as(matchSchema);
    expectTypeOf(next).toEqualTypeOf<TestClient<typeof Score, typeof matchSchema.private, typeof matchSchema.calls>>();
    expect(next).toBe(to.client);
    expect(host.room(to.room).clients).toEqual([to.client, moved(bob).client]);
    expect(() => to.as(defineSchema({ state: Hall }))).toThrow(/room .* of type match has schema hash 0x[0-9a-f]{16}, not 0x[0-9a-f]{16}.*pass the schema targets gives match/);
    // An IrtError with 4004 would read as the live build changing, which reloads the page.
    expect(() => to.as(defineSchema({ state: Hall }))).toThrow(expect.not.objectContaining({ name: "IrtError" }));
    expect(next.client.readyState).toBe("open");
    expect(next.client.state.points).toBe(0);
    expect(next.client.schema.hash).toBe(matchSchema.hash);
    expect([next.client.id, next.client.type, next.client.player]).toEqual([to.room, "match", "ada"]);
    expect(next.client.url).toBe(to.url);
    expect(next.label).toBe(`client "ada" (connection ${next.client.connection}) in room ${host.project}/${to.room}`);
    expect([ada.client.id, ada.client.type]).toEqual(["lobby", "default"]);
    expect(log).toEqual(["create from lobby with no bots"]);
    const target = host.runtime(to.room)! as unknown as Room;
    expect(target.from).toEqual({ lobby: "lobby", players: [expect.objectContaining({ id: "ada" }), expect.objectContaining({ id: "bob" })], bots: [] });
    expect(target.maxPlayers).toBe(2);
    expect(host.storage.record("test", to.room)).toMatchObject({ type: "match", public: false, maxPlayers: 2 });
  });

  it("gives the room it moves people into its type's maxPlayers, so others can watch", async () => {
    const host = createTestHost({ lobby: { maxPlayers: 2, countdown: 0, to: { type: "match" } } }, { types: { match: { maxPlayers: 32, room: match() } } });
    hosts.push(host);
    const lobby = host.room("lobby");
    const ada = await lobby.connect({ player: "ada" });
    const bob = await lobby.connect({ player: "bob" });
    await host.tick();
    await ada.client.setLobbyReady(true);
    await bob.client.setLobbyReady(true);
    await host.tick(4);
    const to = moved(ada);
    await host.tick(2);
    expect((host.runtime(to.room)! as unknown as Room).maxPlayers).toBe(32);
    const carol = await host.room(to.room).connect({ player: "carol", type: "match" });
    expect(carol.client.readyState).toBe("open");
  });

  it("lets the leader start under any rule, and keeps the countdown when someone un-readies under another", async () => {
    for (const start of ["allReady", "full"] as const) {
      const host = lobbyHost({ lobby: { minPlayers: 2, maxPlayers: 4, start, countdown: 10, to: { type: "match" } } });
      const lobby = host.room("lobby");
      const [ada, bob] = [await lobby.connect({ player: "ada" }), await lobby.connect({ player: "bob" })];
      await ada.client.startCountdown();
      await host.tick();
      expect(phase(bob)).toBe("countdown");
      if (start === "allReady") {
        await bob.client.setLobbyReady(true);
        await bob.client.setLobbyReady(false);
        await host.tick();
        expect(phase(bob)).toBe("waiting");
      }
    }
  });

  it("follows a player through a chain of handoffs with a test client in each room, and settles on its calls", async () => {
    const calls = defineCalls({ score: call({ by: "u8" }).returns<number>() });
    const finalSchema = defineSchema({ state: Score, calls });
    const final = defineRoom({
      schema: finalSchema,
      calls: {
        score({ by }, { room }) {
          return (room.state.points += by);
        },
      },
    });
    const middle = defineRoom({
      tickRate: 20,
      schema: matchSchema,
      onJoin: (conn, { room }) => void room.handoff({ players: [conn.player], to: { type: "final" } }),
    });
    const host = createTestHost({ lobby: { maxPlayers: 2, countdown: 0, to: { type: "match" } } }, { types: { match: middle, final } });
    hosts.push(host);
    const ada = await host.room("lobby").connect({ player: "ada", network: { rttMs: 40 } });
    // Over the simulated link, the reply comes only as the clock moves.
    await host.room("lobby").settle(ada.client.setLobbyReady(true));
    const there = moved(ada).client!;
    expect(host.room(moved(ada).room).clients).toEqual([there]);
    const last = moved(there).as(finalSchema);
    expect(host.room(last.client.id).clients).toEqual([last]);
    expect([last.client.type, last.client.player]).toEqual(["final", "ada"]);
    const scored = last.client.calls.score({ by: 3 });
    await host.room(last.client.id).settle();
    expect(host.unsettled()).toEqual([]);
    expect(await scored).toBe(3);
    expect(last.wireState).not.toBe(ada.wireState);
  });

  it("keeps a person whose client couldn't reach the new room as a full member", async () => {
    const turnedAway = defineRoom({ tickRate: 20, schema: matchSchema, onJoin: (conn, { room }) => room.kick(conn, "not today") });
    const host = lobbyHost({ lobby: { maxPlayers: 4, countdown: 0, to: { type: "match" } } }, [], turnedAway);
    const ada = await host.room("lobby").connect({ player: "ada" });
    await ada.client.setLobbyReady(true);
    await host.tick(4);
    expect(ada.handoffs).toHaveLength(1);
    expect(ada.handoffs[0]!.error?.code).toBe(4006);
    expect(() => ada.handoffs[0]!.as(matchSchema)).toThrow(ada.handoffs[0]!.error);
    expect(host.room(ada.handoffs[0]!.room).clients).toEqual([]);
    expect(ada.client.readyState).toBe("open");
    expect(ada.client.lobby).toMatchObject({ phase: "waiting", ready: [] });
    await ada.client.setLobbyReady(true);
    await host.tick(4);
    expect(ada.handoffs).toHaveLength(2);
    expect(ada.handoffs[1]!.error?.code).toBe(4006);
  });

  it("accepts a token bound to the lobby at the room it handed off to, after the seat's hold", async () => {
    const host = lobbyHost({ lobby: { maxPlayers: 4, countdown: 0, to: { type: "match" } } });
    const ada = await host.room("lobby").connect({ player: "ada" });
    await ada.client.setLobbyReady(true);
    await host.tick(4);
    const to = moved(ada).room;
    moved(ada).client!.client.close();
    await host.advance(20_000);
    /** Says hello to the room with a token, as a client would, and gives what the parent answered. */
    const hello = async (player: string) => {
      const got: string[] = [];
      const handle = host.parent.accept({
        send: (data) => got.push(decodeServer(data).type),
        close: (code) => got.push(`close ${code}`),
      });
      const token = host.parent.token("test", player, { room: "lobby" });
      handle.message(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "test", room: to, token, schemaHash: matchSchema.hash, roomType: "match" }));
      await host.tick(4);
      handle.closed(1000);
      return got[0];
    };
    expect(await hello("ada")).toBe("welcome");
    expect(await hello("zed")).toBe(`close ${CloseCode.TokenInvalid}`);
  });

  it("goes back to waiting when someone un-readies, and lets only the leader start or cancel", async () => {
    const host = lobbyHost({ lobby: { minPlayers: 2, maxPlayers: 4, start: "leader", countdown: 10, to: { type: "match" } } });
    const lobby = host.room("lobby");
    const ada = await lobby.connect({ player: "ada" });
    const bob = await lobby.connect({ player: "bob" });
    await expect(bob.client.startCountdown()).rejects.toThrow("only the leader can start the lobby");
    await ada.client.startCountdown();
    await host.tick();
    expect(phase(bob)).toBe("countdown");
    await expect(bob.client.cancelCountdown()).rejects.toThrow("only the leader can cancel the countdown");
    await ada.client.cancelCountdown();
    await host.tick();
    expect(phase(bob)).toBe("waiting");
    expect(phase(bob)).toBe("waiting");
    await bob.close();
    await host.advance(11_000);
    await expect(ada.client.startCountdown()).rejects.toThrow("the lobby has fewer than its minPlayers");
  });

  it("drops a countdown under allReady when a person un-readies", async () => {
    const host = lobbyHost({ lobby: { minPlayers: 2, maxPlayers: 4, countdown: 10, to: { type: "match" } } });
    const lobby = host.room("lobby");
    const [ada, bob] = [await lobby.connect({ player: "ada" }), await lobby.connect({ player: "bob" })];
    await ada.client.setLobbyReady(true);
    await bob.client.setLobbyReady(true);
    await host.tick();
    expect(phase(ada)).toBe("countdown");
    await bob.client.setLobbyReady(false);
    await host.tick();
    expect(ada.client.lobby).toMatchObject({ phase: "waiting", ready: ["ada"], startsAt: null });
  });

  it("fills seats with bots after the wait, gives a person a bot's seat, and hands the bots off", async () => {
    const log: string[] = [];
    const host = lobbyHost({ lobby: { minPlayers: 2, maxPlayers: 3, start: "full", countdown: 1, to: { type: "match" }, bots: { wait: 2, upTo: "max", behaviour: "racer" } } }, log);
    const lobby = host.room("lobby");
    const ada = await lobby.connect({ player: "ada" });
    await host.advance(1000);
    expect(ada.client.lobby?.ready).toEqual([]);
    await host.advance(1100);
    expect(ada.client.lobby).toMatchObject({ phase: "countdown", ready: ["bot:1", "bot:2"] });
    expect([...ada.client.presence].map((p) => p.player).sort()).toEqual(["ada", "bot:1", "bot:2"]);
    const bob = await lobby.connect({ player: "bob" });
    await host.tick();
    expect(bob.client.lobby?.ready).toEqual(["bot:1"]);

    await host.advance(1000);
    await host.tick(4);
    const to = moved(ada);
    expect(moved(bob).room).toBe(to.room);
    expect(log).toEqual(["start bot:1", "create from lobby with bot:1 racer"]);
    const target = host.runtime(to.room)! as unknown as Room;
    expect(target.from?.behaviour).toBe("racer");
    expect(target.maxPlayers).toBe(3);
    target.bots.remove("bot:1");
    expect(target.bots.add("racer").player).toBe("bot:2");
  });

  it("fails a handoff it can't make, keeps everyone and says why", async () => {
    const host = lobbyHost({ lobby: { maxPlayers: 4, countdown: 0, to: { type: "nowhere" } } });
    const ada = await host.room("lobby").connect({ player: "ada" });
    await ada.client.setLobbyReady(true);
    await host.tick(2);
    expect(ada.client.lobby).toMatchObject({ phase: "waiting", ready: [], failed: "unavailable" });
    expect(ada.handoffs).toEqual([]);
    expect(ada.client.readyState).toBe("open");
  });

  it("keeps a party's people connected and back at waiting", async () => {
    const host = lobbyHost({ party: { maxPlayers: 4, countdown: 0, to: { type: "match" } } });
    const ada = await host.room("party").connect({ player: "ada" });
    await ada.client.setLobbyReady(true);
    await host.tick(4);
    const to = moved(ada);
    expect(to.client?.client.readyState).toBe("open");
    expect(ada.client.readyState).toBe("open");
    expect(ada.client.lobby).toMatchObject({ phase: "waiting", ready: [], failed: null });
  });

  it("takes a party into a public room whose meta matches, with space for all of it", async () => {
    const host = lobbyHost({ party: { maxPlayers: 2, countdown: 0, to: { type: "match", quickJoin: true } } });
    const party = await host.createRoom({ id: "party", meta: { mode: "duel" } });
    const [ada, bob] = [await host.room(party.id).connect({ player: "ada" }), await host.room(party.id).connect({ player: "bob" })];
    await ada.client.setLobbyReady(true);
    await bob.client.setLobbyReady(true);
    await host.tick(4);
    const to = moved(ada);
    expect(moved(bob).room).toBe(to.room);
    expect(host.storage.record("test", to.room)).toMatchObject({ public: true, meta: { mode: "duel" }, type: "match" });
    expect(host.storage.record("test", to.room)?.handoff).toBeUndefined();
  });

  it("refuses a native type that isn't a lobby or party", () => {
    expect(() => createTestHost({ native: true } as never)).toThrow("a room type is a definition, a lobby as { lobby: {...} } or a party as { party: {...} }");
    expect(() => createTestHost(match(), { types: { chat: { native: true } as never } })).toThrow("types.chat is { native: true, ... }");
  });

  it("sends nothing of the lobby to a native room without lobby settings", async () => {
    const host = nativeTestHost({ native: true });
    hosts.push(host);
    const ada = await host.room("chat").connect({ player: "ada" });
    await host.tick(2);
    expect(ada.client.lobby).toBeUndefined();
    await expect(ada.client.setLobbyReady(true)).rejects.toThrow(IrtError);
  });
});

describe("a lobby in a host made for its target type", () => {
  it("hands off to the definition the host was made with, named by its type in the config", async () => {
    const config = {
      settings: { players: { quickJoin: true } },
      rooms: { match: { room: "match.ts", maxPlayers: 4 }, lobby: { lobby: { maxPlayers: 2, to: { type: "match" } } } },
    };
    const host = createTestHost(match(), {
      config,
      type: "match",
      types: { lobby: { lobby: { maxPlayers: 2, start: "full", countdown: 0, to: { type: "match" } } } },
    });
    hosts.push(host);
    const ada = await host.room("hall").connect({ player: "ada", type: "lobby" });
    const bo = await host.room("hall").connect({ player: "bo", type: "lobby" });
    await host.room("hall").settle();
    expect(moved(ada).room).toBe(moved(bo).room);
    expect(moved(ada).type).toBe("match");
    // The host's type is the default for its own clients and requests, and there's no `default`
    // type in this build, as there isn't in production.
    const made = await host.createRoom({ joinCode: true });
    expect((await host.room(made.id).connect({ player: "cy" })).client.type).toBe("match");
    const quick = await host.quickJoin();
    expect((await host.room(quick.id).connect({ player: "ed" })).client.type).toBe("match");
    await expect(host.room("other").connect({ player: "di", type: "default" })).rejects.toMatchObject({ code: 4015 });
  });
});

describe("room.handoff", () => {
  function caller() {
    let room: Room | undefined;
    const lobby = defineRoom({ tickRate: 20,
      onCreate({ room: r }) {
        room = r;
      },
      bots: { idle: {} },
    });
    const host = createTestHost(lobby, { types: { match: match() } });
    hosts.push(host);
    return { host, room: () => room! };
  }

  it("moves the people room code names into a new room of the type", async () => {
    const { host, room } = caller();
    const ada = await host.room("hall").connect({ player: "ada" });
    const bob = await host.room("hall").connect({ player: "bob" });
    const handoff = room().handoff({ players: [...room().presence].filter((p) => p.player === "ada"), to: { type: "match", meta: { map: "dunes" } } });
    await host.tick(4);
    const to = await handoff;
    expect(to.type).toBe("match");
    expect(moved(ada).room).toBe(to.room);
    expect(bob.handoffs).toEqual([]);
    expect(ada.client.readyState).toBe("closed");
    expect(host.storage.record("test", to.room)).toMatchObject({ meta: { map: "dunes" }, maxPlayers: 1 });
  });

  it("answers a call that hands off its own caller before the client leaves", async () => {
    const seeker = defineRoom({ tickRate: 20,
      schema: defineSchema({ state: Hall, calls: defineCalls<{ seek(): { room: string } }>() }),
      calls: {
        async seek(_, { room, connection: conn }) {
          room.state.seeks += 1;
          return { room: (await room.handoff({ players: [conn.player], to: { type: "match" } })).room };
        },
      },
    });
    const host = createTestHost(seeker, { types: { match: match() } });
    hosts.push(host);
    const ada = await host.room("hall").connect({ player: "ada" });
    const { room } = await host.room("hall").settle(ada.client.calls.seek());
    expect(moved(ada).room).toBe(room);
    expect(ada.client.readyState).toBe("closed");
  });

  it("leaves the old room after 3 seconds when a call in flight there gets no reply", async () => {
    let room: Room | undefined;
    const hall = defineRoom({ tickRate: 20,
      schema: defineSchema({ calls: defineCalls<{ hang(): void }>() }),
      onCreate({ room: r }) {
        room = r;
      },
      calls: { hang: () => new Promise<void>(() => {}) },
    });
    const host = createTestHost(hall, { types: { match: match() } });
    hosts.push(host);
    const ada = await host.room("hall").connect({ player: "ada" });
    const hang = ada.client.calls.hang(undefined, { timeout: 60_000 });
    hang.catch(() => {});
    void room!.handoff({ players: ["ada"], to: { type: "match" } });
    await host.tick(4);
    expect(ada.handoffs).toEqual([]);
    expect(ada.client.readyState).toBe("open");
    await host.advance(3000);
    expect(moved(ada).client).toBeDefined();
    expect(ada.client.readyState).toBe("closed");
    await expect(hang).rejects.toThrow("the client left the room");
  });

  it("refuses bots, people who aren't here and an unknown type", async () => {
    const { host, room } = caller();
    await host.room("hall").connect({ player: "ada" });
    const bot = room().bots.add("idle");
    await expect(room().handoff({ players: [bot.player], to: { type: "match" } })).rejects.toThrow("bot:1 is a bot");
    await expect(room().handoff({ players: ["zed"], to: { type: "match" } })).rejects.toThrow("zed isn't connected to the room");
    const unknown = room().handoff({ players: ["ada"], to: { type: "nowhere" } });
    unknown.catch(() => {});
    await host.tick();
    await expect(unknown).rejects.toThrow(HandoffFailed);
    await expect(unknown).rejects.toMatchObject({ reason: "invalid" });
  });

  it("moves a player into new rooms at most 3 times a minute, refused handoffs not counted, and names who is over", async () => {
    const { host, room } = caller();
    await host.room("hall").connect({ player: "ada" });
    await host.room("hall").connect({ player: "bob" });
    const results: string[] = [];
    const failures: HandoffFailed[] = [];
    for (let i = 0; i < 5; i++) {
      room().handoff({ players: ["ada"], to: { type: i === 0 ? "nowhere" : "match" }, stay: true }).then(
        () => results.push("ok"),
        (e: HandoffFailed) => {
          results.push(e.reason);
          failures.push(e);
        },
      );
    }
    await host.tick(4);
    expect(results).toEqual(["invalid", "ok", "ok", "ok", "limit"]);
    expect(failures.at(-1)!.players).toEqual(["ada"]);
    expect(failures[0]!.players).toEqual([]);
    const both = room().handoff({ players: ["ada", "bob"], to: { type: "match" }, stay: true });
    both.catch(() => {});
    await host.tick();
    await expect(both).rejects.toMatchObject({ reason: "limit", players: ["ada"] });
    const bob = room().handoff({ players: ["bob"], to: { type: "match" }, stay: true });
    await host.tick();
    await expect(bob).resolves.toMatchObject({ type: "match" });
  });

  it("counts a quick join into an active room apart from one that creates a room", async () => {
    const { host, room } = caller();
    const arena = await host.createRoom({ type: "match", public: true, meta: { map: "dust" } });
    await host.room(arena.id).connect({ player: "cy", type: "match" });
    await host.room("hall").connect({ player: "ada" });
    for (let i = 0; i < 3; i++) {
      const made = room().handoff({ players: ["ada"], to: { type: "match" }, stay: true });
      await host.tick();
      await expect(made).resolves.toMatchObject({ type: "match" });
    }
    const quickJoin = (map: string) => {
      const h = room().handoff({ players: ["ada"], to: { type: "match", quickJoin: true, meta: { map } }, stay: true });
      h.catch(() => {});
      return h;
    };
    for (let i = 0; i < 2; i++) {
      const joined = quickJoin("dust");
      await host.tick();
      await expect(joined).resolves.toMatchObject({ room: arena.id });
    }
    const made = quickJoin("ice");
    await host.tick();
    await expect(made).rejects.toMatchObject({ reason: "limit", players: ["ada"] });
  });

  describe("into a named room", () => {
    /** A town that hands people into zones by ID, and zones that log who arrived from where with what. */
    function world() {
      let town: Room | undefined;
      const arrivals: string[] = [];
      const zone = defineRoom({
        tickRate: 20,
        schema: matchSchema,
        onJoin(conn, { room }) {
          arrivals.push(`${room.id} ${conn.player} from ${conn.handoff?.from ?? "nowhere"} with ${JSON.stringify(conn.handoff?.data ?? null)} (room.from ${room.from?.lobby ?? "null"})`);
        },
      });
      const host = createTestHost(
        defineRoom({ tickRate: 20, onCreate: ({ room }) => void (town = room) }),
        { types: { zone, match: match() } },
      );
      hosts.push(host);
      return { host, town: () => town!, arrivals };
    }

    it("creates the room when it doesn't exist and gives each person their data and where they came from in onJoin", async () => {
      const { host, town, arrivals } = world();
      const ada = await host.room("town").connect({ player: "ada" });
      await host.room("town").connect({ player: "bob" });
      const to = town().handoff({ players: [{ player: "ada", data: { x: 4, hp: 3 } }, "bob"], to: { type: "zone", room: "forest" } });
      await host.tick(4);
      await expect(to).resolves.toEqual({ room: "forest", type: "zone" });
      expect(moved(ada).room).toBe("forest");
      expect(arrivals.sort()).toEqual([
        'forest ada from town with {"hp":3,"x":4} (room.from null)',
        "forest bob from town with null (room.from null)",
      ]);
      expect(host.storage.record("test", "forest")).toMatchObject({ public: false, meta: null });
      expect(host.storage.record("test", "forest")?.handoff).toBeUndefined();
    });

    it("joins a running room of the type, counted apart from new rooms, and refuses one of another type", async () => {
      const { host, town, arrivals } = world();
      await host.room("forest").connect({ player: "cy", type: "zone" });
      await host.room("town").connect({ player: "ada" });
      for (let i = 0; i < 5; i++) {
        const back = town().handoff({ players: [{ player: "ada", data: i }], to: { type: "zone", room: "forest" }, stay: true });
        await host.tick(4);
        await expect(back).resolves.toMatchObject({ room: "forest" });
      }
      expect(arrivals.filter((a) => a.startsWith("forest ada"))).toHaveLength(5);
      expect(arrivals.at(-1)).toBe("forest ada from town with 4 (room.from null)");
      const wrong = town().handoff({ players: ["ada"], to: { type: "match", room: "forest" }, stay: true });
      wrong.catch(() => {});
      await host.tick();
      await expect(wrong).rejects.toMatchObject({ reason: "invalid" });
    });

    it("moves a player into active rooms at most 60 times a minute, apart from new rooms", async () => {
      const { host, town } = world();
      await host.room("forest").connect({ player: "cy", type: "zone" });
      await host.room("town").connect({ player: "ada" });
      await host.room("town").connect({ player: "bob" });
      const into = (players: string[], room: string) => {
        const h = town().handoff({ players, to: { type: "zone", room }, stay: true });
        h.catch(() => {});
        return h;
      };
      for (const [player, times] of [["ada", 60], ["bob", 59]] as const) {
        for (let i = 0; i < times; i++) {
          const back = into([player], "forest");
          await host.tick();
          await expect(back).resolves.toMatchObject({ room: "forest" });
        }
      }
      const over = into(["ada", "bob"], "forest");
      await host.tick();
      await expect(over).rejects.toMatchObject({ reason: "limit", players: ["ada"] });
      const bob = into(["bob"], "forest");
      const made = into(["ada"], "glade");
      await host.tick();
      await expect(bob).resolves.toMatchObject({ room: "forest" });
      await expect(made).resolves.toMatchObject({ room: "glade" });
      const full = into(["bob"], "forest");
      await host.tick();
      await expect(full).rejects.toMatchObject({ reason: "limit", players: ["bob"] });
    });

    it("counts a handoff that creates or wakes the named room", async () => {
      const { host, town } = world();
      await host.room("town").connect({ player: "ada" });
      const results: string[] = [];
      for (const id of ["a", "b", "c", "d"]) {
        town()
          .handoff({ players: ["ada"], to: { type: "zone", room: id }, stay: true })
          .then(
            () => results.push("ok"),
            (e: HandoffFailed) => results.push(e.reason),
          );
        await host.tick();
      }
      expect(results).toEqual(["ok", "ok", "ok", "limit"]);
    });

    it("takes the room's type when it gives none, and fails with full or missing", async () => {
      const { host, town } = world();
      await host.createRoom({ id: "camp", type: "zone", maxPlayers: 1 });
      for (const p of ["ada", "bob", "cy"]) await host.room("town").connect({ player: p });
      const into = (player: string, to: { room: string; type?: string; create?: boolean }) => {
        const h = town().handoff({ players: [player], to, stay: true });
        h.catch(() => {});
        return h;
      };
      const ada = into("ada", { room: "camp" });
      await host.tick();
      await expect(ada).resolves.toEqual({ room: "camp", type: "zone" });
      const bob = into("bob", { room: "camp" });
      const again = into("ada", { room: "camp" });
      await host.tick();
      await expect(bob).rejects.toMatchObject({ reason: "full" });
      await expect(again).resolves.toMatchObject({ room: "camp" });

      for (const to of [{ room: "nowhere" }, { room: "nor-here" }, { room: "nowhere", type: "zone", create: false }]) {
        const missing = into("cy", to);
        await host.tick();
        await expect(missing).rejects.toMatchObject({ reason: "missing" });
      }
      expect(host.storage.record("test", "nowhere")).toBeUndefined();
      const over = into("cy", { room: "y", type: "zone" });
      await host.tick();
      await expect(over).rejects.toMatchObject({ reason: "limit", players: ["cy"] });
    });

    it("refuses a bad room ID, quickJoin or meta beside room, create without type or room, and data over 4 KB", async () => {
      const { host, town } = world();
      await host.room("town").connect({ player: "ada" });
      await expect(town().handoff({ players: ["ada"], to: { type: "zone", room: "no spaces" } })).rejects.toThrow(TypeError);
      // @ts-expect-error: to.room takes no quickJoin
      await expect(town().handoff({ players: ["ada"], to: { type: "zone", room: "forest", quickJoin: true } })).rejects.toThrow("takes neither quickJoin nor meta");
      // @ts-expect-error: to.room takes no meta
      await expect(town().handoff({ players: ["ada"], to: { type: "zone", room: "forest", meta: {} } })).rejects.toThrow(TypeError);
      await expect(town().handoff({ players: ["ada"], to: { room: "forest", create: true } })).rejects.toThrow("needs to.type");
      // @ts-expect-error: create needs room
      await expect(town().handoff({ players: ["ada"], to: { type: "zone", create: true } })).rejects.toThrow("needs to.room");
      // @ts-expect-error: type is needed without room
      await expect(town().handoff({ players: ["ada"], to: {} })).rejects.toThrow("to.type must name");
      await expect(town().handoff({ players: [{ player: "ada", data: "x".repeat(MAX_HANDOFF_DATA) }], to: { type: "zone", room: "forest" } })).rejects.toThrow(RangeError);
      await expect(town().handoff({ players: [{ player: "ada", data: 1n }], to: { type: "zone", room: "forest" } })).rejects.toThrow("doesn't serialize as JSON");
    });

    it("fails as invalid when the people with their data are over 64 KB of JSON", async () => {
      const { host, town } = world();
      const people = [];
      for (let i = 0; i < 17; i++) {
        await host.room("town").connect({ player: `p${i}` });
        people.push({ player: `p${i}`, data: "x".repeat(MAX_HANDOFF_DATA - 2) });
      }
      const big = town().handoff({ players: people, to: { type: "zone", room: "forest" } });
      big.catch(() => {});
      await host.tick();
      await expect(big).rejects.toMatchObject({ reason: "invalid" });
      const fits = town().handoff({ players: people.slice(0, 15), to: { type: "zone", room: "forest" } });
      await host.tick(4);
      await expect(fits).resolves.toMatchObject({ room: "forest" });
    });

    it("gives the arrival to the connection the handoff let in, not to a reconnect or after the slot lapses", async () => {
      const { host, town, arrivals } = world();
      await host.room("town").connect({ player: "ada" });
      await town().handoff({ players: [{ player: "ada", data: { hp: 3 } }], to: { type: "zone", room: "forest" }, stay: true });
      await host.tick(4);
      await host.room("forest").connect({ player: "ada", type: "zone" });
      // A connection that ignores its handoffs, so bob's seat lapses.
      const bob = host.parent.accept({ send: () => {}, close: () => {} });
      bob.message(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "test", room: "town", token: host.parent.token("test", "bob", {}), schemaHash: defineSchema({}).hash }));
      await host.tick();
      await town().handoff({ players: [{ player: "bob", data: "late" }], to: { type: "zone", room: "forest" }, stay: true });
      await host.advance(11_000);
      await host.room("forest").connect({ player: "bob", type: "zone" });
      expect(arrivals).toEqual([
        'forest ada from town with {"hp":3} (room.from null)',
        "forest ada from nowhere with null (room.from null)",
        "forest bob from nowhere with null (room.from null)",
      ]);
    });

    it("gives the arrival to a room that wakes for it", async () => {
      const { host, town, arrivals } = world();
      await host.room("cave").connect({ player: "cy", type: "zone" });
      await host.room("cave").hibernate();
      await host.room("town").connect({ player: "ada" });
      const to = town().handoff({ players: [{ player: "ada", data: { torch: true } }], to: { type: "zone", room: "cave" }, stay: true });
      await host.tick(4);
      await expect(to).resolves.toEqual({ room: "cave", type: "zone" });
      await host.advance(1_000);
      expect(host.room("cave").status).toBe("active");
      expect(arrivals.at(-1)).toBe('cave ada from town with {"torch":true} (room.from null)');
    });

    it("hands off connections as people without data, whatever the room keeps in their data", async () => {
      let town: Room<any, any, any> | undefined;
      const arrivals: string[] = [];
      const host = createTestHost(
        defineRoom({
          tickRate: 20,
          schema: defineSchema({ entities: [Hall] }),
          onCreate: ({ room }) => void (town = room),
          onJoin(connection, { room }) {
            connection.data.hall = room.entities.create(Hall, { seeks: 1 });
            connection.data.big = "x".repeat(MAX_HANDOFF_DATA * 2);
            connection.data.self = connection.data;
          },
        }),
        { types: { zone: defineRoom({ tickRate: 20, schema: matchSchema, onJoin: (conn) => void arrivals.push(`${conn.player} with ${JSON.stringify(conn.handoff?.data ?? null)}`) }) } },
      );
      hosts.push(host);
      await host.room("town").connect({ player: "ada" });
      const to = town!.handoff({ players: town!.connections.values(), to: { type: "zone", room: "forest" } });
      await host.tick(4);
      await expect(to).resolves.toEqual({ room: "forest", type: "zone" });
      expect(arrivals).toEqual(["ada with null"]);
    });

    it("gives data with its objects' keys sorted, as the router does", async () => {
      const { host, town, arrivals } = world();
      await host.room("town").connect({ player: "ada" });
      await town().handoff({ players: [{ player: "ada", data: { z: 1, a: { y: 2, b: [{ d: 3, c: 4 }] } } }], to: { type: "zone", room: "forest" } });
      await host.tick(4);
      expect(arrivals).toEqual(['forest ada from town with {"a":{"b":[{"c":4,"d":3}],"y":2},"z":1} (room.from null)']);
    });

    it("refuses a handoff into the room itself and data with a lone surrogate", async () => {
      const { host, town } = world();
      await host.room("town").connect({ player: "ada" });
      await expect(town().handoff({ players: [{ player: "ada", data: { name: "\ud800" } }], to: { type: "zone", room: "forest" } })).rejects.toThrow("lone surrogate");
      const self = town().handoff({ players: ["ada"], to: { type: "default", room: "town" } });
      self.catch(() => {});
      await host.tick();
      await expect(self).rejects.toMatchObject({ reason: "invalid" });
    });

    it("hands a person with data into a native room, which runs without the arrival", async () => {
      let town: Room | undefined;
      const host = createTestHost(
        defineRoom({ tickRate: 20, onCreate: ({ room }) => void (town = room) }),
        { types: { hall: { lobby: { maxPlayers: 4, to: { type: "match" } } }, match: match() } },
      );
      hosts.push(host);
      const ada = await host.room("town").connect({ player: "ada" });
      const to = town!.handoff({ players: [{ player: "ada", data: { hp: 3 } }], to: { type: "hall", room: "hall" } });
      await host.tick(4);
      await expect(to).resolves.toEqual({ room: "hall", type: "hall" });
      expect(moved(ada).room).toBe("hall");
      await host.tick(2);
      expect(phase(moved(ada).client!)).toBe("waiting");
    });

    it("accepts a token bound to the room people came from while their seat is held", async () => {
      const { host, town } = world();
      // A connection that ignores its handoffs, so ada's seat in the zone stays held.
      const ada = host.parent.accept({ send: () => {}, close: () => {} });
      ada.message(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "test", room: "town", token: host.parent.token("test", "ada", { room: "town" }), schemaHash: defineSchema({}).hash }));
      await host.tick();
      const to = town().handoff({ players: [{ player: "ada", data: "map" }], to: { type: "zone", room: "forest" }, stay: true });
      await host.tick(4);
      await to;
      const got: string[] = [];
      const there = host.parent.accept({ send: (data) => got.push(decodeServer(data).type), close: (code) => got.push(`close ${code}`) });
      there.message(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "test", room: "forest", token: host.parent.token("test", "ada", { room: "town" }), schemaHash: matchSchema.hash, roomType: "zone" }));
      await host.tick(4);
      expect(got.slice(0, 2)).toEqual(["status", "welcome"]);
    });
  });

  it("holds one seat for a person quick joined into the same active room again and again", async () => {
    const { host, room } = caller();
    const arena = await host.createRoom({ type: "match", public: true, maxPlayers: 3 });
    await host.room(arena.id).connect({ player: "cy", type: "match" });
    // A connection that ignores its handoffs, so ada never takes the seat held for her.
    const ada = host.parent.accept({ send: () => {}, close: () => {} });
    ada.message(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "test", room: "hall", token: host.parent.token("test", "ada", {}), schemaHash: defineSchema({}).hash }));
    await host.room("hall").connect({ player: "bob" });
    for (const player of ["ada", "ada", "ada", "bob"]) {
      const joined = room().handoff({ players: [player], to: { type: "match", quickJoin: true }, stay: true });
      await host.tick();
      await expect(joined).resolves.toMatchObject({ room: arena.id });
    }
  });
});

describe("a lobby's handoff on the room host socket", () => {
  const ROOM = { project: "test", id: "lobby", generation: 1 };

  it("kicks a new connection while handing off, and fails as unavailable without a reply", async () => {
    const got: HostFrame[] = [];
    const clock = new TestClock();
    const host = new NativeHost({ default: { native: true, lobby: { maxPlayers: 4, countdown: 0, to: { type: "match" } } } }, (f) => got.push(f), clock);
    host.handle({ type: "start-room", room: ROOM, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(100);
    const open = (connection: number, player: string) =>
      host.handle({ type: "open", room: ROOM, connection, player, meta: "", schemaHash: defineSchema({}).hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    open(1, "ada");
    await clock.advance(100);
    const call = encodeClient({ type: "call", id: 1, name: "ready", flags: FLAG_JSON, payload: new TextEncoder().encode("true") });
    host.handle({ type: "data", room: ROOM, connection: 1, flags: 0, payload: call });
    await clock.advance(100);
    const handoff = got.find((f) => f.type === "handoff");
    expect(handoff && JSON.parse(handoff.json)).toEqual({ players: [{ id: "ada", name: "", status: null }], bots: [], stay: false });

    open(2, "bob");
    expect(got.at(-1)).toMatchObject({ type: "kick", connection: 2, code: CloseCode.RoomFull, reason: "the lobby is handing off" });

    await clock.advance(HANDOFF_DEADLINE);
    const lobby = got.flatMap((f) => (f.type === "send" && f.connection === 1 ? [decodeServer(f.payload)] : [])).filter((m): m is Extract<ServerMessage, { type: "lobby" }> => m.type === "lobby");
    expect(lobby.map((m) => m.lobby.phase)).toEqual(["waiting", "handing-off", "waiting"]);
    expect(lobby.at(-1)?.lobby.failed).toBe("unavailable");
    host.handle({ type: "handoff-reply", room: ROOM, request: (handoff as { request: number }).request, json: '{"room":"late","type":"match"}' });
    await clock.advance(100);
    host.close();
  });
  it("goes again without the people a limit names, and fails as limit when too few are left", async () => {
    const got: HostFrame[] = [];
    const clock = new TestClock();
    const host = new NativeHost({ default: { native: true, lobby: { minPlayers: 2, maxPlayers: 4, countdown: 0, start: "leader", to: { type: "match" } } } }, (f) => got.push(f), clock);
    host.handle({ type: "start-room", room: ROOM, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(100);
    for (const [connection, player] of [[1, "ada"], [2, "bob"], [3, "cy"]] as const) {
      host.handle({ type: "open", room: ROOM, connection, player, meta: "", schemaHash: defineSchema({}).hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    }
    await clock.advance(100);
    const start = encodeClient({ type: "call", id: 1, name: "start", flags: FLAG_JSON, payload: new TextEncoder().encode("null") });
    host.handle({ type: "data", room: ROOM, connection: 1, flags: 0, payload: start });
    await clock.advance(100);
    const handoffs = () => got.filter((f): f is Extract<HostFrame, { type: "handoff" }> => f.type === "handoff");
    const ids = (f: { json: string }) => (JSON.parse(f.json) as { players: { id: string }[] }).players.map((p) => p.id);
    expect(handoffs().map(ids)).toEqual([["ada", "bob", "cy"]]);
    host.handle({ type: "handoff-reply", room: ROOM, request: handoffs()[0]!.request, json: '{"error":"limit","players":["cy"]}' });
    await clock.advance(100);
    expect(handoffs().map(ids)).toEqual([["ada", "bob", "cy"], ["ada", "bob"]]);
    host.handle({ type: "handoff-reply", room: ROOM, request: handoffs()[1]!.request, json: '{"error":"limit","players":["bob"]}' });
    await clock.advance(100);
    expect(handoffs()).toHaveLength(2);
    const lobby = got.flatMap((f) => (f.type === "send" && f.connection === 1 ? [decodeServer(f.payload)] : [])).filter((m): m is Extract<ServerMessage, { type: "lobby" }> => m.type === "lobby");
    expect(lobby.at(-1)?.lobby).toMatchObject({ phase: "waiting", failed: "limit" });

    host.handle({ type: "data", room: ROOM, connection: 1, flags: 0, payload: start });
    await clock.advance(100);
    expect(handoffs().map(ids).at(-1)).toEqual(["ada", "bob", "cy"]);
    host.handle({ type: "handoff-reply", room: ROOM, request: handoffs().at(-1)!.request, json: '{"error":"limit","players":["zed"]}' });
    await clock.advance(100);
    expect(handoffs()).toHaveLength(3);
    host.close();
  });
});

describe("a client given several schemas", () => {
  const hallSchema = defineSchema({ state: Hall });
  function typedHost() {
    const host = createTestHost(defineRoom({ tickRate: 20, schema: hallSchema }), { types: { match: match() } });
    hosts.push(host);
    return host;
  }

  it("joins a lobby code and a match code through one join box, with each room's schema", async () => {
    const host = typedHost();
    const lobby = await host.createRoom({ joinCode: true });
    const arena = await host.createRoom({ type: "match", joinCode: true });
    const schemas = { default: hallSchema, match: matchSchema };
    for (const [code, type, schema] of [[arena.joinCode!, "match", matchSchema], [lobby.joinCode!, "default", hallSchema]] as const) {
      const id = await host.joinByCode(code.toLowerCase());
      const c = await host.room(id).connect({ schemas });
      expect([c.client.type, c.client.schema.hash]).toEqual([type, schema.hash]);
      expect(c.client.state).toBeDefined();
    }
  });

  it("closes with 4015 naming the room's type when the page has no schema for it", async () => {
    const host = typedHost();
    const arena = await host.createRoom({ type: "match" });
    const err = await host
      .room(arena.id)
      .connect({ schemas: { default: hallSchema, duel: matchSchema } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IrtError);
    expect(err).toMatchObject({ code: CloseCode.RoomTypeMismatch, reason: expect.stringContaining("of room type match, not default or duel") });
  });

  it("creates a room of the given type, or default, by connecting", async () => {
    const host = typedHost();
    const c = await host.room("fresh").connect({ schemas: { match: matchSchema, default: hallSchema }, type: "match" });
    expect(c.client.type).toBe("match");
    const d = await host.room("other").connect({ schemas: { match: matchSchema, default: hallSchema } });
    expect(d.client.type).toBe("default");
  });

  it("leaves a client given one schema as it was", async () => {
    const host = typedHost();
    const arena = await host.createRoom({ type: "match" });
    const c = await host.room(arena.id).connect({ type: "match" });
    expect([c.client.type, c.client.schema.hash]).toEqual(["match", matchSchema.hash]);
    const err = await host.room(arena.id).connect().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: CloseCode.RoomTypeMismatch });
  });
});
