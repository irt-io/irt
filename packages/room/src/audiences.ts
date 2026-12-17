import type { Kind } from "@irtio/protocol";
import type { KeysOf } from "./interest.js";
import type { Connection, HookContext, Room } from "./room.js";

export type AudienceKey = string | number;

/**
 * Decides who besides an entity's owner gets its restricted fields: a connection gets them when
 * it shares a key with the entity. The keys are the same kind as interest's, and a room may use
 * the same strings in both, such as a team's. Every function takes what it is asked about first
 * and the hook context last, as hooks do.
 */
export interface Audiences<R = Room<any, any, any>, E extends Kind<any> = any> {
  /**
   * The audience keys of an entity of a kind with restricted fields, from one function or one per
   * kind by kind name. Runs when the entity is created, restored, changed or given to another owner.
   */
  keysOf: KeysOf<R, E, AudienceKey>;
  /** The audience keys a connection holds. Runs for every connection each tick, and before a connection's first update. */
  subscriptionsOf(connection: Connection, context: HookContext<R>): Iterable<AudienceKey>;
}

/** Whether a connection holding `held` shares one of `keys`. */
export function shares(keys: readonly AudienceKey[] | undefined, held: ReadonlySet<AudienceKey>): boolean {
  if (!keys || held.size === 0) return false;
  for (const k of keys) if (held.has(k)) return true;
  return false;
}
