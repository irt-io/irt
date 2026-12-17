import { describe, expect, it } from "vitest";
import { checkLobbies, type LobbyCheckType, lobbySize, resolveLobby, resolveLobbyType, SettingsError } from "./index.js";

describe("lobby settings", () => {
  it("fill in the defaults", () => {
    expect(resolveLobby({ maxPlayers: 4, to: { type: "match" } }, "rooms.lobby.lobby")).toEqual({
      minPlayers: 1,
      maxPlayers: 4,
      start: "allReady",
      countdown: 5,
      to: { type: "match", quickJoin: false },
      stay: false,
      bots: null,
    });
    expect(resolveLobby({ maxPlayers: 4, minPlayers: 2, to: { type: "match" }, bots: { behaviour: "racer" } }, "l").bots).toEqual({ wait: 20, upTo: "min", behaviour: "racer" });
  });

  it("name the bad field", () => {
    const bad = (v: unknown, size?: "small") => () => resolveLobby(v, "rooms.lobby.lobby", size);
    expect(bad({ to: { type: "match" } })).toThrow("rooms.lobby.lobby.maxPlayers is undefined; it must be an integer from 1 to 256");
    expect(bad({ maxPlayers: 33, to: { type: "match" } }, "small")).toThrow("maxPlayers is 33; it must be an integer from 1 to 32");
    expect(bad({ maxPlayers: 4, stay: true, to: { type: "match", quickJoin: true }, bots: { behaviour: "racer" } })).toThrow("bots can't go with to.quickJoin");
    expect(bad({ maxPlayers: 4, minPlayers: 5, to: { type: "match" } })).toThrow("minPlayers is 5; it must be an integer from 1 to 4");
    expect(bad({ maxPlayers: 4, countdown: 61, to: { type: "match" } })).toThrow("countdown is 61");
    expect(bad({ maxPlayers: 4, start: "now", to: { type: "match" } })).toThrow('start is "now"');
    expect(bad({ maxPlayers: 4, to: {} })).toThrow("to.type must name a room type");
    expect(bad({ maxPlayers: 4, to: { type: "match", quickJoin: true } })).toThrow("to.quickJoin needs stay: true");
    expect(bad({ maxPlayers: 4, start: "full", to: { type: "match" }, bots: { behaviour: "racer" } })).toThrow('upTo is "min" with start "full"');
    expect(bad({ maxPlayers: 4, to: { type: "match" }, colour: 1 })).toThrow("rooms.lobby.lobby.colour isn't a setting here");
    expect(bad({ maxPlayers: 4, to: { type: "match" } })).not.toThrow();
    expect(bad({ maxPlayers: 4, stay: true, to: { type: "match", quickJoin: true } })).not.toThrow();
  });

  it("check each lobby against the build's other types", () => {
    const lobby = resolveLobby({ maxPlayers: 4, to: { type: "match" }, bots: { behaviour: "racer" } }, "l");
    const check = (types: Record<string, LobbyCheckType>) => () => checkLobbies(types, "rooms");
    expect(check({ lobby: { native: true, lobby }, match: { behaviours: ["racer"] } })).not.toThrow();
    expect(check({ lobby: { lobby }, match: {} })).toThrow("only a native room type has lobby settings");
    expect(check({ lobby: { native: true, maxPlayers: 4, lobby }, match: {} })).toThrow("sets both maxPlayers and lobby.maxPlayers");
    expect(check({ lobby: { native: true, lobby } })).toThrow('rooms.lobby.lobby.to.type is "match", which isn\'t a room type of the build');
    expect(check({ lobby: { native: true, lobby }, match: { maxPlayers: 3 } })).toThrow("maxPlayers is 4, more than room type match seats (3)");
    expect(check({ lobby: { native: true, lobby }, match: { native: true } })).toThrow('to.type is "match", a lobby or party type; a lobby or party hands off to a room type with room code');
    const big = resolveLobby({ maxPlayers: 200, to: { type: "chat" } }, "l");
    expect(check({ lobby: { native: true, lobby: big }, chat: { size: "standard" } })).toThrow("maxPlayers is 200, more than room type chat seats (64)");
    expect(check({ lobby: { native: true, lobby: big }, chat: {} })).not.toThrow();
    expect(check({ lobby: { native: true, lobby }, match: { behaviours: ["walker"] } })).toThrow('"racer", which room type match doesn\'t declare');
    expect(check({ lobby: { native: true, lobby }, match: { behaviours: [] } })).toThrow(SettingsError);
  });

  it("resolve a lobby or party type from irt.config.ts at the smallest size that seats it", () => {
    expect(resolveLobbyType("lobby", { maxPlayers: 32, to: { type: "match" }, bots: { behaviour: "racer" } }, "l")).toEqual({
      size: "small",
      lobby: { minPlayers: 1, maxPlayers: 32, start: "allReady", countdown: 5, to: { type: "match", quickJoin: false }, stay: false, bots: { wait: 20, upTo: "min", behaviour: "racer" } },
    });
    expect(resolveLobbyType("party", { maxPlayers: 33, to: { type: "match", quickJoin: true } }, "p")).toMatchObject({ size: "standard", lobby: { stay: true, to: { quickJoin: true }, bots: null } });
    expect(lobbySize(64)).toBe("standard");
    expect(lobbySize(65)).toBe("large");
    expect(lobbySize(256)).toBe("extra-large");
    expect(() => resolveLobbyType("lobby", { maxPlayers: 257, to: { type: "m" } }, "l")).toThrow("l.maxPlayers is 257; it must be an integer from 1 to 256");
    expect(() => resolveLobbyType("lobby", { maxPlayers: 4, stay: true, to: { type: "m" } }, "l")).toThrow("l.stay isn't a setting here");
    expect(() => resolveLobbyType("lobby", { maxPlayers: 4, to: { type: "m", quickJoin: true } }, "l")).toThrow("l.to.quickJoin isn't a setting here");
    expect(() => resolveLobbyType("party", { maxPlayers: 4, to: { type: "m" }, bots: { behaviour: "racer" } }, "p")).toThrow("p.bots isn't a setting here");
  });
});
