import { vi } from "vitest";

// Every physics test again with accurate contacts, which must change nothing they check.
vi.mock("./rapier2d.js", async (importOriginal) => {
  const P = await importOriginal<typeof import("./rapier2d.js")>();
  return { ...P, physics: (options: Parameters<typeof P.physics>[0]) => P.physics({ ...options, contacts: options.contacts === "auto" ? "auto" : "accurate" }) };
});
vi.mock("./rapier3d.js", async (importOriginal) => {
  const P = await importOriginal<typeof import("./rapier3d.js")>();
  return { ...P, physics: (options: Parameters<typeof P.physics>[0]) => P.physics({ ...options, contacts: options.contacts === "auto" ? "auto" : "accurate" }) };
});

await import("./physics.test.js");
await import("./voxels.test.js");
