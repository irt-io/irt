import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchFile } from "./index.js";

const HELLO = { size: 5, sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" };

function serve(status: number, body: string): void {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(status === 204 ? null : body, { status }));
}

describe("fetchFile", () => {
  afterEach(() => vi.restoreAllMocks());

  it("gives a file whose size and SHA-256 match what the room sent", async () => {
    serve(200, "hello");
    expect(new TextDecoder().decode(await fetchFile("https://bucket.example/k", HELLO))).toBe("hello");
  });

  it("rejects other bytes, an expired URL, a file that's gone and a failed download", async () => {
    serve(200, "hellO");
    await expect(fetchFile("https://bucket.example/k", HELLO)).rejects.toMatchObject({ code: "E_UNAVAILABLE" });
    serve(200, "hello!");
    await expect(fetchFile("https://bucket.example/k", HELLO)).rejects.toMatchObject({ code: "E_UNAVAILABLE" });
    serve(403, "");
    await expect(fetchFile("https://bucket.example/k", HELLO)).rejects.toMatchObject({ code: "E_UNAVAILABLE", message: expect.stringContaining("fresh one") });
    serve(404, "");
    await expect(fetchFile("https://bucket.example/k", HELLO)).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    await expect(fetchFile("https://bucket.example/k", HELLO)).rejects.toMatchObject({ code: "E_UNAVAILABLE" });
  });
});
