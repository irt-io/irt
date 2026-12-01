export const MAX_PLAYER_ID_BYTES = 128;
export const MAX_TOKEN_LIFETIME = 24 * 60 * 60;
export const MAX_META_BYTES = 1024;

export interface PlayerTokenOptions {
  /** A signing key's secret, from the dashboard. */
  key: string;
  /**
   * The signing key's ID, from the dashboard, put in the token's `kid` so the router checks it
   * against that key alone. Leave it out for a self-hosted room host, whose keys have no IDs.
   */
  keyId?: string;
  /** The project's slug, the token's `aud`. */
  project: string;
  /** The player ID other players in the room see, so not an email address or account ID. */
  player: string;
  /** The only room the token can join. */
  room?: string;
  /** JSON passed to the room's `onJoin`. */
  meta?: unknown;
  /** Seconds until the token expires, at most a day. The client reconnects with the same token. */
  lifetime?: number;
}

const utf8 = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Signs a player token for the client to connect with. WebCrypto keeps it working outside Node,
 * in Deno, Bun and edge workers. Throws a TypeError for a claim the router would refuse.
 */
export async function playerToken(opts: PlayerTokenOptions): Promise<string> {
  const { key, keyId, project, player, room, meta, lifetime = MAX_TOKEN_LIFETIME } = opts;
  const playerBytes = utf8.encode(player).length;
  if (playerBytes < 1 || playerBytes > MAX_PLAYER_ID_BYTES) {
    throw new TypeError(`playerToken: the player ID must be 1 to ${MAX_PLAYER_ID_BYTES} bytes`);
  }
  if (player.startsWith("guest:")) {
    throw new TypeError("playerToken: player IDs starting with guest: are the router's own");
  }
  if (player.startsWith("bot:")) {
    throw new TypeError("playerToken: player IDs starting with bot: are rooms' bots");
  }
  if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > MAX_TOKEN_LIFETIME) {
    throw new TypeError(`playerToken: lifetime must be 1 to ${MAX_TOKEN_LIFETIME} seconds`);
  }
  if (meta !== undefined && utf8.encode(JSON.stringify(meta)).length > MAX_META_BYTES) {
    throw new TypeError(`playerToken: meta must be at most ${MAX_META_BYTES} bytes of JSON`);
  }
  const iat = Math.floor(Date.now() / 1000);
  // `prj` too, for a router or room host from before `aud`.
  const claims = { sub: player, aud: project, prj: project, iat, exp: iat + lifetime, ...(room === undefined ? {} : { room }), ...(meta === undefined ? {} : { meta }) };
  const header = { alg: "HS256", typ: "JWT", ...(keyId === undefined ? {} : { kid: keyId }) };
  const head = `${b64url(utf8.encode(JSON.stringify(header)))}.${b64url(utf8.encode(JSON.stringify(claims)))}`;
  const hmac = await crypto.subtle.importKey("raw", utf8.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${head}.${b64url(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, utf8.encode(head))))}`;
}
