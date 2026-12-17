import { expectTypeOf } from "expect-type";
import { describe, it } from "vitest";
import {
  type Aim,
  type PointerPosition,
  aim,
  createInputs,
  gamepadAxis,
  gamepadButton,
  key,
  keyAxis,
  mouseButton,
} from "./index.js";

enum Actions {
  Fire = "fire",
  Jump = "jump",
}
enum Axes {
  MoveX = "moveX",
}

describe("action and axis name inference", () => {
  it("infers the lookup records from the config keys", () => {
    const inputs = createInputs({
      devices: [],
      actions: {
        [Actions.Fire]: [mouseButton(0), key("Space"), gamepadButton(7)],
        [Actions.Jump]: [key("KeyW")],
      },
      axes: { [Axes.MoveX]: [keyAxis("KeyA", "KeyD"), gamepadAxis(0)] },
    });

    expectTypeOf(inputs.wasPressed).toEqualTypeOf<Readonly<Record<"fire" | "jump", boolean>>>();
    expectTypeOf(inputs.wasReleased).toEqualTypeOf<Readonly<Record<"fire" | "jump", boolean>>>();
    expectTypeOf(inputs.wasCanceled).toEqualTypeOf<Readonly<Record<"fire" | "jump", boolean>>>();
    expectTypeOf(inputs.isDown).toEqualTypeOf<Readonly<Record<"fire" | "jump", boolean>>>();
    expectTypeOf(inputs.axis).toEqualTypeOf<Readonly<Record<"moveX", number>>>();
    expectTypeOf(inputs.wasPressed[Actions.Fire]).toBeBoolean();
    expectTypeOf(inputs.axis[Axes.MoveX]).toBeNumber();
    expectTypeOf(inputs.pointerDelta).toEqualTypeOf<Readonly<{ x: number; y: number }>>();

    // @ts-expect-error unknown action names are not readable
    inputs.wasPressed.sprint;
    // @ts-expect-error unknown axis names are not readable
    inputs.axis.moveY;
    // @ts-expect-error unknown action names cannot be rebound
    inputs.addActionBinding("sprint", key("KeyQ"));
    // @ts-expect-error an axis binding is not an action binding
    inputs.addActionBinding(Actions.Fire, keyAxis("KeyA", "KeyD"));
    // @ts-expect-error an action binding is not an axis binding
    inputs.addAxisBinding(Axes.MoveX, key("KeyA"));
  });

  it("infers aim names and types the pointer", () => {
    const inputs = createInputs({
      devices: [],
      actions: { fire: [mouseButton(0)] },
      aims: { facing: aim({ stick: "right" }) },
    });
    expectTypeOf(inputs.aim).toEqualTypeOf<Readonly<Record<"facing", Readonly<Aim>>>>();
    expectTypeOf(inputs.aim.facing.from).toEqualTypeOf<"pointer" | "stick" | null>();
    expectTypeOf(inputs.aimNames).toEqualTypeOf<readonly "facing"[]>();
    expectTypeOf(inputs.pointer).toEqualTypeOf<Readonly<PointerPosition> | undefined>();

    // @ts-expect-error unknown aim names are not readable
    inputs.aim.move;
    // @ts-expect-error an axis binding is not an aim binding
    inputs.replaceAimBinding("facing", gamepadAxis(2));
    // @ts-expect-error a stick is named, not given as axes
    aim({ stickX: 2 });
  });

  it("allows a button-only game with no axes", () => {
    const inputs = createInputs({ devices: [], actions: { fire: [key("Space")] } });
    expectTypeOf(inputs.axis).toEqualTypeOf<Readonly<Record<never, number>>>();
    expectTypeOf(inputs.actionNames).toEqualTypeOf<readonly "fire"[]>();
    expectTypeOf(inputs.aim).toEqualTypeOf<Readonly<Record<never, Readonly<Aim>>>>();
  });
});
