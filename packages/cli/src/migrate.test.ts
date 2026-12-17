import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SchemaChange } from "./build.js";
import { migrationStep, roomStateBase, roomStateChanges } from "./migrate.js";

// The control server's schema check of one change of each sort, which its own test,
// structured_changes_match_the_cli_fixture in crates/control/src/schema.rs, checks it still returns.
const fixture = JSON.parse(readFileSync(new URL("../../../tests/vectors/schema-check.json", import.meta.url), "utf8")) as {
  live: string;
  new: string;
  check: { fromVersion: number; changes: SchemaChange[] };
  cases: { live: string; new: string; changes: SchemaChange[] }[];
};

/**
 * The fixture's kinds, as the control server's test parses them: `name{field:type,...};...`,
 * a type being followed by `(8)` for a string's bound, `!` for a writable field and `=` with a
 * json field's initial value.
 */
function kindsOf(text: string) {
  return text.split(";").map((k) => {
    const [, name, body] = /^([^{]+)\{(.*)\}$/.exec(k)!;
    const fields = body!
      .split(",")
      .filter(Boolean)
      .map((f) => {
        const [, field, type, max, marks, initial] = /^([^:]+):([a-z0-9]+)(?:\((\d+)\))?([!^]*)(?:=(.*))?$/.exec(f)!;
        return { name: field!, type: type!, writable: marks!.includes("!"), ownerOnly: marks!.includes("^"), ...(max ? { max: Number(max) } : {}), ...(initial ? { initial } : {}) };
      });
    return { name: name!, fields };
  });
}

/** Kinds as room state stores them: each field's name and type. */
function storedOf(text: string) {
  return kindsOf(text).map((k) => ({ name: k.name, fields: k.fields.map((f) => ({ name: f.name, type: f.type as never })) }));
}

/** Runs a printed step on `data`, as defineRoom's `migrations` would. */
function runStep(step: string, data: unknown): unknown {
  const migrations = new Function(`return {\n${step}\n};`)() as Record<number, (d: unknown) => unknown>;
  const [only] = Object.values(migrations);
  return only!(structuredClone(data));
}

describe("irt migrate create", () => {
  const step = migrationStep("tidy", fixture.check.fromVersion, fixture.check.changes);

  it("quotes the changes a migration acts on and drops what the new build can't load", () => {
    expect(step).toBe(
      [
        "// tidy: room state from version 4 to 5.",
        "// Compared with the live build's:",
        "//   changed state.round from u8 to i8, so its stored values won't load",
        "//   changed state.title's most characters from 8 to 4, so longer stored values won't load",
        "//   removed private.hand (json), so room state that has it won't load",
        "//   removed entity kind wall, so room state with wall entities won't load",
        "//   removed token.my-tag (u8), so room state that has it won't load",
        "//   added token.label (string); room state without it loads with its default value",
        "//   added entity kind barrier",
        "// A rename shows as a removal plus an addition: move the old values to the new name before deleting them.",
        "5: (data) => {",
        "  // state.round changed from u8 to i8: convert data.state.round so it fits, or delete it.",
        "  // state.title changed from string(8) to string(4): convert data.state.title so it fits, or delete it.",
        "  for (const values of Object.values(data.private)) {",
        "    delete values.hand;",
        "  }",
        '  data.entities = data.entities.filter((e) => e.kind !== "wall");',
        "  for (const e of data.entities) {",
        '    if (e.kind === "token") {',
        '      delete e.values["my-tag"];',
        "    }",
        "  }",
        "  return data;",
        "},",
      ].join("\n"),
    );
  });

  it("prints a step that runs on room state as printed", () => {
    const before = {
      state: { round: 3, title: "abc" },
      private: { ada: { hand: [1], gold: 2 }, bo: { hand: [], gold: 0 } },
      entities: [
        { id: 1, kind: "wall", values: { hp: 9 } },
        { id: 2, kind: "token", values: { x: 1, owner: "ada", "my-tag": 4 }, owner: "ada" },
      ],
    };
    expect(runStep(step, before)).toEqual({
      state: { round: 3, title: "abc" },
      private: { ada: { gold: 2 }, bo: { gold: 0 } },
      entities: [{ id: 2, kind: "token", values: { x: 1, owner: "ada" }, owner: "ada" }],
    });
  });

  it("says when the schema's room state didn't change", () => {
    const writable: SchemaChange = { change: "writable_changed", scope: "entity", kind: "token", field: "x", breaking: false, message: "token.x is now writable by its owner; room state is unaffected" };
    expect(migrationStep("values", 2, [writable])).toBe(
      ["// values: room state from version 2 to 3.", "// The schema's room state is the same as the live build's, so this step only changes values.", "3: (data) => {", "  return data;", "},"].join("\n"),
    );
  });

  it("finds in room state's kinds the changes the control server finds, apart from a string's bound", () => {
    expect(roomStateChanges(storedOf(fixture.live), kindsOf(fixture.new))).toEqual(fixture.check.changes.filter((c) => !(c.kind === "state" && c.field === "title")));
    for (const c of fixture.cases) expect(roomStateChanges(storedOf(c.live), kindsOf(c.new)), c.new).toEqual(c.changes);
  });

  it("takes an irt dev saved state's base, or a base on its own", () => {
    const saved = new Uint8Array([3, 0, 0, 0, 9, 1, 2, 2, 0, 0, 0, 7, 7]);
    expect([...roomStateBase(saved)]).toEqual([9, 1, 2]);
    const base = new Uint8Array([9, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2]);
    expect(roomStateBase(base)).toBe(base);
  });
});
