import { describe, expect, it } from "vitest";
import { checkLobbies, type LobbyCheckType, resolveLobby, SettingsError } from "./index.js";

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
    expect(bad({ maxPlayers: 4, to: { type: "match" }, colour: 1 })).toThrow("colour isn't a lobby setting");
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
    expect(check({ lobby: { native: true, lobby }, match: { native: true } })).toThrow("bots needs a standard to.type");
    const big = resolveLobby({ maxPlayers: 200, to: { type: "chat" } }, "l");
    expect(check({ lobby: { native: true, lobby: big }, chat: { native: true, size: "large" } })).toThrow("maxPlayers is 200, more than room type chat seats (128)");
    expect(check({ lobby: { native: true, lobby: big }, chat: { native: true } })).not.toThrow();
    expect(check({ lobby: { native: true, lobby }, match: { behaviours: ["walker"] } })).toThrow('"racer", which room type match doesn\'t declare');
    expect(check({ lobby: { native: true, lobby }, match: { behaviours: [] } })).toThrow(SettingsError);
  });
});
