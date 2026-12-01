import type { RoomClient } from "./client.js";

/**
 * What the playtest runner defines on a page it opens, before the page's scripts run. The name
 * and shape are the contract with @irtio/playtest's runner, which defines the same object.
 */
interface PlaytestHook {
  expose(name: string, value: unknown): void;
  room(client: RoomClient<any, any, any>): void;
  /** A Voice as it's constructed, so the runner can tell why a playtest player's line wasn't heard. */
  voice(voice: object): void;
  /** A speaker's audio as it's subscribed, and null when it's unsubscribed. */
  speaker(player: string, track: MediaStreamTrack | null): void;
}

function hook(): PlaytestHook | undefined {
  return (globalThis as { __irtPlaytest?: PlaytestHook }).__irtPlaytest;
}

/**
 * Hands `value` to the playtest module as `ctx.exposed[name]`, such as the game's camera. Does
 * nothing in a page the playtest runner didn't open.
 */
export function expose(name: string, value: unknown): void {
  hook()?.expose(name, value);
}

/** Whether the playtest runner opened this page, so the player is a playtest player. */
export function isPlaytest(): boolean {
  return hook() !== undefined;
}

/** @internal Called by each RoomClient as it's constructed, so `ctx.room` needs nothing from the game. */
export function registerRoom(client: RoomClient<any, any, any>): void {
  hook()?.room(client);
}

/** @internal Called by each Voice as it's constructed. */
export function registerVoice(voice: object): void {
  hook()?.voice(voice);
}

/** @internal Called by Voice as a speaker's audio is subscribed, and with null as it's unsubscribed. */
export function tapSpeaker(player: string, track: MediaStreamTrack | null): void {
  hook()?.speaker(player, track);
}
