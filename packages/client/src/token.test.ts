import { verifyToken } from "@irtio/room/host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TOKEN_LIFETIME, playerToken } from "./token.js";

const key = "sk_test_secret";

describe("playerToken", () => {
  afterEach(() => vi.useRealTimers());

  it("signs the claims the router checks", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_500 });
    const token = await playerToken({ key, project: "tag", player: "p_81f2", room: "lobby", meta: { team: "red" }, lifetime: 3600 });
    expect(verifyToken(key, token)).toEqual({ sub: "p_81f2", aud: "tag", prj: "tag", iat: 1_800_000_000, exp: 1_800_003_600, room: "lobby", meta: { team: "red" } });
    expect(verifyToken("another key", token)).toBeUndefined();
  });

  it("names its signing key in kid when given its ID", async () => {
    const token = await playerToken({ key, keyId: "k_1", project: "tag", player: "p" });
    expect(JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT", kid: "k_1" });
    expect(verifyToken(key, token, "k_1")).toBeDefined();
    expect(verifyToken(key, token, "k_2")).toBeUndefined();
    const unnamed = await playerToken({ key, project: "tag", player: "p" });
    expect(JSON.parse(Buffer.from(unnamed.split(".")[0]!, "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" });
    expect(verifyToken(key, unnamed, "k_2")).toBeDefined();
  });

  it("lasts a day and leaves out unset claims by default", async () => {
    const claims = verifyToken(key, await playerToken({ key, project: "tag", player: "é".repeat(64) }));
    expect(claims && Object.keys(claims).sort()).toEqual(["aud", "exp", "iat", "prj", "sub"]);
    expect(Number(claims?.exp) - Number(claims?.iat)).toBe(MAX_TOKEN_LIFETIME);
  });

  it("refuses claims the router would refuse", async () => {
    await expect(playerToken({ key, project: "tag", player: "" })).rejects.toThrow(TypeError);
    await expect(playerToken({ key, project: "tag", player: "é".repeat(65) })).rejects.toThrow("1 to 128 bytes");
    await expect(playerToken({ key, project: "tag", player: "guest:abc" })).rejects.toThrow("guest:");
    await expect(playerToken({ key, project: "tag", player: "p", lifetime: MAX_TOKEN_LIFETIME + 1 })).rejects.toThrow("lifetime");
    await expect(playerToken({ key, project: "tag", player: "p", meta: "x".repeat(1100) })).rejects.toThrow("meta");
  });
});
