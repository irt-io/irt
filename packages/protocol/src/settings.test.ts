import { describe, expect, it } from "vitest";
import { isRoomTypeName, resolveData, resolveSettings, retentionMs, SettingsError, validateRoomType, validateSettings, viewsCollection } from "./index.js";

describe("project settings", () => {
  it("accept the RFC's settings and fill in defaults", () => {
    const s = validateSettings({
      players: { guests: false },
      voice: { enabled: true, maxSpeakers: 8 },
      rooms: { size: "extra-large", retention: "90d", buildUpdate: "restart" },
    });
    expect(resolveSettings(s)).toEqual({
      players: { guests: false, createRooms: true, listPublic: true, quickJoin: false, listPublicWithoutToken: false, readLeaderboardsWithoutToken: false },
      voice: { enabled: true, maxSpeakers: 8 },
      rooms: { size: "extra-large", retention: "90d", buildUpdate: "restart", rollbackOnCrashLoop: true },
    });
  });

  it("default voice.maxSpeakers to its maximum, so rooms keep their own cap", () => {
    expect(resolveSettings(validateSettings({})).voice.maxSpeakers).toBe(64);
  });

  it("name the bad field and what it allows", () => {
    const bad = (v: unknown) => () => validateSettings(v);
    expect(bad({ rooms: { size: "huge" } })).toThrow('settings.rooms.size is "huge"; it must be "standard", "large", "extra-large"');
    expect(bad({ rooms: { retention: "366d" } })).toThrow(
      'settings.rooms.retention is "366d"; it must be "none", a number of hours or days such as "12h" or "7d" up to 365 days, or "forever"',
    );
    expect(bad({ voice: { maxSpeakers: 0 } })).toThrow("settings.voice.maxSpeakers is 0; it must be an integer from 1 to 64");
    expect(bad({ players: { guest: true } })).toThrow("settings.players.guest isn't a setting; settings.players has guests, createRooms, listPublic, quickJoin, listPublicWithoutToken, readLeaderboardsWithoutToken");
    expect(bad({ players: { quickJoin: "yes" } })).toThrow("settings.players.quickJoin must be true or false");
    expect(bad({ rooms: { rollbackOnCrashLoop: "no" } })).toThrow("settings.rooms.rollbackOnCrashLoop must be true or false");
    expect(resolveSettings(validateSettings({ rooms: { rollbackOnCrashLoop: false } })).rooms.rollbackOnCrashLoop).toBe(false);
    expect(bad({ limits: { maxRooms: 5 } })).toThrow("settings.limits can't be set from code; the account owner sets it in the dashboard");
    expect(bad({ webhookUrl: "https://x" })).toThrow(SettingsError);
    expect(bad({ rooms: { replayRetention: "7d" } })).toThrow("settings.rooms.replayRetention isn't a setting");
  });

  it("parse retention into milliseconds", () => {
    expect(["none", "1h", "7d", "365d", "8760h", "forever"].map(retentionMs)).toEqual([0, 3600_000, 7 * 86_400_000, 365 * 86_400_000, 365 * 86_400_000, Infinity]);
    expect(["0h", "8761h", "1w", "07d", ""].map(retentionMs)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("accept the RFC's data settings and fill in their defaults", () => {
    const s = validateSettings({
      data: {
        player: { clientWrite: ["settings", "cosmetics"] },
        collections: {
          levels: { clientRead: true, clientWrite: "own", maxOwn: 50, files: { data: {}, thumb: { maxBytes: 65536, public: true } } },
          highscores: { clientRead: true, leaderboard: { order: "desc", keep: "best", periods: ["all", "week"] } },
          notes: {},
          games: { clientRead: "own" },
          inventory: { scope: "player", clientRead: "own", clientWrite: "own" },
          chunks: { scope: "room" },
        },
      },
    });
    expect(resolveData(s.data)).toEqual({
      player: { clientWrite: ["settings", "cosmetics"] },
      collections: {
        levels: { scope: "global", clientRead: true, clientWrite: "own", maxOwn: 50, files: { data: { maxBytes: 33554432, public: false }, thumb: { maxBytes: 65536, public: true } }, leaderboard: null },
        highscores: { scope: "global", clientRead: true, clientWrite: null, maxOwn: 100, files: {}, leaderboard: { order: "desc", keep: "best", periods: ["all", "week"] } },
        notes: { scope: "global", clientRead: false, clientWrite: null, maxOwn: 100, files: {}, leaderboard: null },
        games: { scope: "global", clientRead: "own", clientWrite: null, maxOwn: 100, files: {}, leaderboard: null },
        inventory: { scope: "player", clientRead: "own", clientWrite: "own", maxOwn: 100, files: {}, leaderboard: null },
        chunks: { scope: "room", clientRead: false, clientWrite: null, maxOwn: 100, files: {}, leaderboard: null },
      },
    });
    expect(resolveData({ collections: { b: { leaderboard: {} } } }).collections.b!.leaderboard).toEqual({ order: "desc", keep: "best", periods: ["all"] });
    expect(resolveData(undefined)).toEqual({ player: { clientWrite: [] }, collections: {} });
  });

  it("finds the collection flagged for views", () => {
    expect(viewsCollection({ collections: { games: {}, open: { views: true } } })).toBe("open");
    expect(viewsCollection({ collections: { rooms: {} } })).toBeUndefined();
    expect(viewsCollection(undefined)).toBeUndefined();
  });

  it("name the bad data setting and what it allows", () => {
    const bad = (data: unknown) => () => validateSettings({ data });
    expect(bad({ player: { clientWrite: "settings" } })).toThrow('settings.data.player.clientWrite must be an array of player data keys, such as ["settings"]');
    expect(bad({ player: { clientWrite: ["has space"] } })).toThrow('settings.data.player.clientWrite has "has space"; a key is 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -');
    expect(bad({ collections: { Levels: {} } })).toThrow('settings.data.collections has "Levels"; a collection name is 1 to 32 characters of a-z, 0-9, _ and -, starting with a letter');
    expect(bad({ collections: { ["a".repeat(33)]: {} } })).toThrow(SettingsError);
    expect(bad({ collections: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`c${i}`, {}])) })).toThrow("settings.data.collections has 65 collections; a project has at most 64");
    expect(bad({ collections: { levels: { clientWrite: "all" } } })).toThrow('settings.data.collections.levels.clientWrite is "all"; it must be "own", or left out so clients can\'t write');
    expect(bad({ collections: { levels: { clientRead: "all" } } })).toThrow('settings.data.collections.levels.clientRead must be true, false or "own"');
    expect(bad({ collections: { levels: { clientRead: 1 } } })).toThrow(SettingsError);
    expect(bad({ collections: { scores: { clientRead: "own", leaderboard: {} } } })).toThrow(
      'settings.data.collections.scores.clientRead is "own"; a leaderboard\'s clientRead must be true or false',
    );
    expect(bad({ collections: { levels: { maxOwn: 0 } } })).toThrow("settings.data.collections.levels.maxOwn is 0; it must be an integer from 1 to 10000");
    expect(bad({ collections: { levels: { public: true } } })).toThrow("settings.data.collections.levels.public isn't a setting; settings.data.collections.levels has scope, clientRead, clientWrite, maxOwn, files, leaderboard, views");
    expect(bad({ collections: { levels: { scope: "world" } } })).toThrow('settings.data.collections.levels.scope is "world"; it must be "global", "player", "room"');
    expect(bad({ collections: { chunks: { scope: "room", clientRead: true } } })).toThrow(
      "settings.data.collections.chunks.clientRead is set, but chunks is room-scoped: only its room reads and writes it, and the server API reads it",
    );
    expect(bad({ collections: { chunks: { scope: "room", clientWrite: "own" } } })).toThrow(SettingsError);
    expect(bad({ collections: { chunks: { scope: "room", maxOwn: 5 } } })).toThrow(SettingsError);
    expect(bad({ collections: { bag: { scope: "player", maxOwn: 5 } } })).toThrow(
      "settings.data.collections.bag.maxOwn is set, but bag is player-scoped: a player's entries are their own, up to 1,000,000 of them",
    );
    expect(bad({ collections: { best: { scope: "player", leaderboard: {} } } })).toThrow("settings.data.collections.best.leaderboard is set, but best is player-scoped; a leaderboard is global");
    expect(bad({ collections: { scores: { leaderboard: { keep: "max" } } } })).toThrow('settings.data.collections.scores.leaderboard.keep is "max"; it must be "best", "latest", "sum"');
    expect(bad({ collections: { scores: { leaderboard: { periods: ["year"] } } } })).toThrow(
      'settings.data.collections.scores.leaderboard.periods is ["year"]; it must be a non-empty array of distinct "all", "day", "week" and "month"',
    );
    expect(bad({ collections: { scores: { leaderboard: { periods: [] } } } })).toThrow(SettingsError);
    expect(bad({ collections: { scores: { leaderboard: { periods: ["week", "week"] } } } })).toThrow(SettingsError);
    expect(bad({ collections: { scores: { leaderboard: true } } })).toThrow("settings.data.collections.scores.leaderboard must be an object");
    expect(bad({ collections: { rooms: { views: true, clientRead: true, clientWrite: "own" } } })).toThrow(
      "settings.data.collections.rooms.clientWrite is set, but rooms holds the rooms' published views, which only their rooms write: it takes only clientRead",
    );
    expect(bad({ collections: { rooms: { views: true, leaderboard: {} } } })).toThrow(SettingsError);
    expect(bad({ collections: { rooms: { views: true, files: { data: {} } } } })).toThrow(SettingsError);
    expect(bad({ collections: { rooms: { views: true, maxOwn: 5 } } })).toThrow(SettingsError);
    expect(bad({ collections: { rooms: { views: true, scope: "room" } } })).toThrow("settings.data.collections.rooms.scope is set, but rooms holds");
    expect(bad({ collections: { rooms: { views: "yes" } } })).toThrow('settings.data.collections.rooms.views is "yes"; it must be true or false');
    expect(bad({ collections: { a: { views: true }, b: { views: true } } })).toThrow("settings.data.collections has views in a and b; a project has one collection of views at most");
    expect(bad({ collections: { rooms: { views: true, scope: "global", clientRead: "own" } } })).not.toThrow();
    // Without the flag, a collection named rooms is any collection.
    expect(bad({ collections: { rooms: { clientWrite: "own", maxOwn: 5 } } })).not.toThrow();
    expect(bad({ collections: { maps: { files: [] } } })).toThrow("settings.data.collections.maps.files must be an object of file fields by name");
    expect(bad({ collections: { maps: { files: { a: {}, b: {}, c: {}, d: {}, e: {} } } } })).toThrow("settings.data.collections.maps.files has 5 file fields; a collection has at most 4");
    expect(bad({ collections: { maps: { files: { "1st": {} } } } })).toThrow('settings.data.collections.maps.files has "1st"; a file field\'s name is a letter, then up to 31 letters, digits and _');
    expect(bad({ collections: { maps: { files: { data: { maxBytes: 33554433 } } } } })).toThrow("settings.data.collections.maps.files.data.maxBytes is 33554433; it must be an integer from 1 to 33554432 (32 MiB)");
    expect(bad({ collections: { maps: { files: { data: { type: "image/png" } } } } })).toThrow(SettingsError);
    expect(bad({ collections: { maps: { files: { thumb: { public: "yes" } } } } })).toThrow('settings.data.collections.maps.files.thumb.public is "yes"; it must be true or false');
    expect(bad({ collections: { shots: { scope: "room", files: { thumb: { public: true } } } } })).toThrow(
      "settings.data.collections.shots.files.thumb.public is true, but the collection is room-scoped; public files are in global and player collections",
    );
    expect(() => validateSettings({ data: { collections: { shots: { scope: "room", files: { thumb: { public: false } } }, avatars: { scope: "player", files: { image: { public: true } } } } } })).not.toThrow();
    expect(bad({ collections: { scores: { files: { data: {} }, leaderboard: {} } } })).toThrow("settings.data.collections.scores.files is set, but scores is a leaderboard, whose entries are scores");
  });
});

describe("room types", () => {
  it("take names of a-z, 0-9 and - up to 32 characters, starting with a letter", () => {
    for (const ok of ["default", "a", "match-2", "x".repeat(32)]) expect(isRoomTypeName(ok)).toBe(true);
    for (const bad of ["", "2v2", "-lobby", "Lobby", "lob_by", "x".repeat(33)]) expect(isRoomTypeName(bad)).toBe(false);
  });

  it("check size, maxPlayers and retention, keeping small for native types", () => {
    expect(() => validateRoomType("match", { size: "large", maxPlayers: 256, retention: "1d" }, false, "rooms.match")).not.toThrow();
    expect(() => validateRoomType("chat", { size: "small", maxPlayers: 64 }, true, "rooms.chat")).not.toThrow();
    expect(() => validateRoomType("match", { size: "small" }, false, "rooms.match")).toThrow(/rooms\.match\.size is "small".*only for native types/);
    expect(() => validateRoomType("match", { size: "large", maxPlayers: 257 }, false, "rooms.match")).toThrow(/maxPlayers is 257; it must be an integer from 1 to 256, the large size's/);
    expect(() => validateRoomType("match", { maxPlayers: 0 }, false, "rooms.match")).toThrow(SettingsError);
    expect(() => validateRoomType("match", { retention: "2y" as "1d" }, false, "rooms.match")).toThrow(/rooms\.match\.retention is "2y"/);
    expect(() => validateRoomType("Match", {}, false, "rooms.Match")).toThrow(/a type name is 1 to 32 characters/);
  });

  it("check a join code length of 4 to 8", () => {
    for (const length of [4, 8]) expect(() => validateRoomType("party", { joinCode: { length } }, false, "rooms.party")).not.toThrow();
    for (const length of [3, 9, 4.5, "6"]) {
      expect(() => validateRoomType("party", { joinCode: { length } as { length: number } }, false, "rooms.party")).toThrow(`rooms.party.joinCode.length is ${JSON.stringify(length)}; it must be an integer from 4 to 8`);
    }
    expect(() => validateRoomType("party", { joinCode: 4 as unknown as { length: number } }, false, "rooms.party")).toThrow("rooms.party.joinCode must be an object");
    expect(() => validateRoomType("party", { joinCode: { length: 4 } }, true, "rooms.party")).toThrow("rooms.party.joinCode is only for a room type with room code");
  });

  it("let only createRoom() make rooms with createRooms \"createRoom\"", () => {
    expect(resolveSettings(validateSettings({ players: { createRooms: "createRoom" } })).players.createRooms).toBe("createRoom");
    expect(() => validateSettings({ players: { createRooms: "connect" } })).toThrow('settings.players.createRooms is "connect"; it must be true, false or "createRoom"');
  });
});
