import { describe, expect, it } from "vitest";
import { verifyToken, voiceToken } from "./local.js";

describe("voice tokens", () => {
  it("grant the player microphone publishing and subscribing in the IRT room's LiveKit room", () => {
    const livekit = { url: "ws://127.0.0.1:7880", apiKey: "devkey", apiSecret: "secret" };
    const claims = verifyToken("secret", voiceToken(livekit, "space-race", "plaza", "alice", 1_800_000_000));
    expect(claims).toEqual({
      iss: "devkey",
      sub: "alice",
      nbf: 1_799_999_990,
      exp: 1_800_086_400,
      video: {
        room: "space-race/plaza",
        roomJoin: true,
        canPublish: true,
        canPublishSources: ["microphone"],
        canSubscribe: true,
        canPublishData: false,
        canUpdateOwnMetadata: false,
      },
    });
  });
});
