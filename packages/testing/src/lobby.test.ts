import { type Handoff, IrtError, type ReadyRoomClient } from "@irtio/client";
import { CloseCode, decodeServer, defineCalls, defineSchema, encodeClient, entity, FLAG_JSON, HANDOFF_DEADLINE, type LobbySettings, PROTOCOL_VERSION, type ServerMessage } from "@irtio/protocol";
import { defineRoom, HandoffFailed, type Room } from "@irtio/room";
import { type HostFrame, NativeHost } from "@irtio/room/host";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { createTestHost, type TestClient, TestClock, type TestHost } from "./index.js";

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

function lobbyHost(lobby: LobbySettings, log: string[] = [], matchRoom: ReturnType<typeof defineRoom> = match(log)) {
  const host = createTestHost({ native: true, size: "small", lobby }, { types: { match: matchRoom } });
  hosts.push(host);
  return host;
}

const phase = (c: TestClient<any, any, any>) => c.client.lobby?.phase;
const moved = (c: TestClient<any, any, any>): Handoff => {
  expect(c.handoffs).toHaveLength(1);
  return c.handoffs[0]!;
};

describe("a lobby", () => {
  it("counts down once everyone is ready, then moves its people into a new room", async () => {
    const log: string[] = [];
    const host = lobbyHost({ minPlayers: 2, maxPlayers: 4, countdown: 3, to: { type: "match" } }, log);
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
    expectTypeOf(next).toEqualTypeOf<ReadyRoomClient<typeof Score, typeof matchSchema.private, typeof matchSchema.calls>>();
    expect(next).toBe(to.client);
    expect(() => to.as(defineSchema({ state: Hall }))).toThrow(/room .* of type match has schema hash 0x[0-9a-f]{16}, not 0x[0-9a-f]{16}.*pass the schema targets gives match/);
    // An IrtError with 4004 would read as the live build changing, which reloads the page.
    expect(() => to.as(defineSchema({ state: Hall }))).toThrow(expect.not.objectContaining({ name: "IrtError" }));
    expect(next.readyState).toBe("open");
    expect(next.state.points).toBe(0);
    expect(next.schema.hash).toBe(matchSchema.hash);
    expect([next.id, next.type]).toEqual([to.room, "match"]);
    expect(next.url).toBe(to.url);
    expect([ada.client.id, ada.client.type]).toEqual(["lobby", "default"]);
    expect(log).toEqual(["create from lobby with no bots"]);
    const target = host.runtime(to.room)! as unknown as Room;
    expect(target.from).toEqual({ lobby: "lobby", players: [expect.objectContaining({ id: "ada" }), expect.objectContaining({ id: "bob" })], bots: [] });
    expect(target.maxPlayers).toBe(2);
    expect(host.storage.record("test", to.room)).toMatchObject({ type: "match", public: false, maxPlayers: 2 });
  });

  it("lets the leader start under any rule, and keeps the countdown when someone un-readies under another", async () => {
    for (const start of ["allReady", "full"] as const) {
      const host = lobbyHost({ minPlayers: 2, maxPlayers: 4, start, countdown: 10, to: { type: "match" } });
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

  it("keeps a person whose client couldn't reach the new room as a full member", async () => {
    const turnedAway = defineRoom({ tickRate: 20, schema: matchSchema, onJoin: (conn, { room }) => room.kick(conn, "not today") });
    const host = lobbyHost({ maxPlayers: 4, countdown: 0, to: { type: "match" } }, [], turnedAway);
    const ada = await host.room("lobby").connect({ player: "ada" });
    await ada.client.setLobbyReady(true);
    await host.tick(4);
    expect(ada.handoffs).toHaveLength(1);
    expect(ada.handoffs[0]!.error?.code).toBe(4006);
    expect(() => ada.handoffs[0]!.as(matchSchema)).toThrow(ada.handoffs[0]!.error);
    expect(ada.client.readyState).toBe("open");
    expect(ada.client.lobby).toMatchObject({ phase: "waiting", ready: [] });
    await ada.client.setLobbyReady(true);
    await host.tick(4);
    expect(ada.handoffs).toHaveLength(2);
    expect(ada.handoffs[1]!.error?.code).toBe(4006);
  });

  it("accepts a token bound to the lobby at the room it handed off to, after the seat's hold", async () => {
    const host = lobbyHost({ maxPlayers: 4, countdown: 0, to: { type: "match" } });
    const ada = await host.room("lobby").connect({ player: "ada" });
    await ada.client.setLobbyReady(true);
    await host.tick(4);
    const to = moved(ada).room;
    moved(ada).client!.close();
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
    const host = lobbyHost({ minPlayers: 2, maxPlayers: 4, start: "leader", countdown: 10, to: { type: "match" } });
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
    const host = lobbyHost({ minPlayers: 2, maxPlayers: 4, countdown: 10, to: { type: "match" } });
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
    const host = lobbyHost({ minPlayers: 2, maxPlayers: 3, start: "full", countdown: 1, to: { type: "match" }, bots: { wait: 2, upTo: "max", behaviour: "racer" } }, log);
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
    const host = lobbyHost({ maxPlayers: 4, countdown: 0, to: { type: "nowhere" } });
    const ada = await host.room("lobby").connect({ player: "ada" });
    await ada.client.setLobbyReady(true);
    await host.tick(2);
    expect(ada.client.lobby).toMatchObject({ phase: "waiting", ready: [], failed: "unavailable" });
    expect(ada.handoffs).toEqual([]);
    expect(ada.client.readyState).toBe("open");
  });

  it("keeps a party's people connected and back at waiting", async () => {
    const host = lobbyHost({ maxPlayers: 4, countdown: 0, stay: true, to: { type: "match" } });
    const ada = await host.room("party").connect({ player: "ada" });
    await ada.client.setLobbyReady(true);
    await host.tick(4);
    const to = moved(ada);
    expect(to.client?.readyState).toBe("open");
    expect(ada.client.readyState).toBe("open");
    expect(ada.client.lobby).toMatchObject({ phase: "waiting", ready: [], failed: null });
  });

  it("takes a party into a public room whose meta matches, with space for all of it", async () => {
    const host = lobbyHost({ maxPlayers: 2, countdown: 0, stay: true, to: { type: "match", quickJoin: true } });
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

  it("sends nothing of the lobby to a native room without lobby settings", async () => {
    const host = createTestHost({ native: true });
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
      rooms: { match: { room: "match.ts", maxPlayers: 4 }, lobby: { native: true as const, size: "small" as const } },
    };
    const host = createTestHost(match(), {
      config,
      type: "match",
      types: { lobby: { native: true, size: "small", lobby: { maxPlayers: 2, start: "full", countdown: 0, to: { type: "match" } } } },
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

  it("moves a player at most 6 times a minute, refused handoffs not counted, and names who is over", async () => {
    const { host, room } = caller();
    await host.room("hall").connect({ player: "ada" });
    await host.room("hall").connect({ player: "bob" });
    const results: string[] = [];
    const failures: HandoffFailed[] = [];
    for (let i = 0; i < 8; i++) {
      room().handoff({ players: ["ada"], to: { type: i === 0 ? "nowhere" : "match" }, stay: true }).then(
        () => results.push("ok"),
        (e: HandoffFailed) => {
          results.push(e.reason);
          failures.push(e);
        },
      );
    }
    await host.tick(4);
    expect(results).toEqual(["invalid", "ok", "ok", "ok", "ok", "ok", "ok", "limit"]);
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
