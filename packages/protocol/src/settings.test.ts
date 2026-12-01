import { describe, expect, it } from "vitest";
import { isRoomTypeName, resolveData, resolveSettings, retentionMs, SettingsError, validateRoomType, validateSettings } from "./index.js";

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
      rooms: { size: "extra-large", retention: "90d", buildUpdate: "restart", rollbackOnCrashLoop: true, replayRetention: "7d" },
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
    expect(bad({ rooms: { replayRetention: "31d" } })).toThrow(
      'settings.rooms.replayRetention is "31d"; it must be a number of hours or days such as "12h" or "7d" up to 30 days',
    );
    expect(bad({ rooms: { replayRetention: "forever" } })).toThrow(SettingsError);
    expect(validateSettings({ rooms: { replayRetention: "720h" } })).toEqual({ rooms: { replayRetention: "720h" } });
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
          levels: { clientRead: true, clientWrite: "own", maxOwn: 50 },
          highscores: { clientRead: true, leaderboard: { order: "desc", keep: "best", periods: ["all", "week"] } },
          notes: {},
          games: { clientRead: "own" },
        },
      },
    });
    expect(resolveData(s.data)).toEqual({
      player: { clientWrite: ["settings", "cosmetics"] },
      collections: {
        levels: { clientRead: true, clientWrite: "own", maxOwn: 50, leaderboard: null },
        highscores: { clientRead: true, clientWrite: null, maxOwn: 100, leaderboard: { order: "desc", keep: "best", periods: ["all", "week"] } },
        notes: { clientRead: false, clientWrite: null, maxOwn: 100, leaderboard: null },
        games: { clientRead: "own", clientWrite: null, maxOwn: 100, leaderboard: null },
      },
    });
    expect(resolveData({ collections: { b: { leaderboard: {} } } }).collections.b!.leaderboard).toEqual({ order: "desc", keep: "best", periods: ["all"] });
    expect(resolveData(undefined)).toEqual({ player: { clientWrite: [] }, collections: {} });
  });

  it("name the bad data setting and what it allows", () => {
    const bad = (data: unknown) => () => validateSettings({ data });
    expect(bad({ player: { clientWrite: "settings" } })).toThrow('settings.data.player.clientWrite must be an array of player data keys, such as ["settings"]');
    expect(bad({ player: { clientWrite: ["has space"] } })).toThrow('settings.data.player.clientWrite has "has space"; a key is 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -');
    expect(bad({ collections: { Levels: {} } })).toThrow('settings.data.collections has "Levels"; a collection name is 1 to 32 characters of a-z, 0-9, _ and -, starting with a letter');
    expect(bad({ collections: { ["a".repeat(33)]: {} } })).toThrow(SettingsError);
    expect(bad({ collections: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`c${i}`, {}])) })).toThrow("settings.data.collections has 33 collections; a project has at most 32");
    expect(bad({ collections: { levels: { clientWrite: "all" } } })).toThrow('settings.data.collections.levels.clientWrite is "all"; it must be "own", or left out so clients can\'t write');
    expect(bad({ collections: { levels: { clientRead: "all" } } })).toThrow('settings.data.collections.levels.clientRead must be true, false or "own"');
    expect(bad({ collections: { levels: { clientRead: 1 } } })).toThrow(SettingsError);
    expect(bad({ collections: { scores: { clientRead: "own", leaderboard: {} } } })).toThrow(
      'settings.data.collections.scores.clientRead is "own"; a leaderboard\'s clientRead must be true or false',
    );
    expect(bad({ collections: { levels: { maxOwn: 0 } } })).toThrow("settings.data.collections.levels.maxOwn is 0; it must be an integer from 1 to 10000");
    expect(bad({ collections: { levels: { public: true } } })).toThrow("settings.data.collections.levels.public isn't a setting; settings.data.collections.levels has clientRead, clientWrite, maxOwn, leaderboard");
    expect(bad({ collections: { scores: { leaderboard: { keep: "max" } } } })).toThrow('settings.data.collections.scores.leaderboard.keep is "max"; it must be "best", "latest", "sum"');
    expect(bad({ collections: { scores: { leaderboard: { periods: ["year"] } } } })).toThrow(
      'settings.data.collections.scores.leaderboard.periods is ["year"]; it must be a non-empty array of distinct "all", "day", "week" and "month"',
    );
    expect(bad({ collections: { scores: { leaderboard: { periods: [] } } } })).toThrow(SettingsError);
    expect(bad({ collections: { scores: { leaderboard: { periods: ["week", "week"] } } } })).toThrow(SettingsError);
    expect(bad({ collections: { scores: { leaderboard: true } } })).toThrow("settings.data.collections.scores.leaderboard must be an object");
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
});
