import { mouseSource } from "../bindings.js";
import type { DeviceFactory } from "../core.js";

export interface PointerOptions {
  /** Element that owns gameplay pointer input. Defaults to the whole document. */
  target?: HTMLElement | null;
  document?: Document;
}

/**
 * Mouse buttons, relative movement and position. Pointer lock acquisition stays with the game;
 * while it is held, `movementX/Y` keeps arriving and feeds `pointerDelta`, and there is no position.
 */
export function pointerDevice(options: PointerOptions = {}): DeviceFactory {
  return (host) => {
    const doc = options.document ?? (globalThis as { document?: Document }).document;
    const target: EventTarget | undefined = options.target ?? doc;
    const view = doc?.defaultView ?? undefined;
    const held = new Set<string>();
    let client: { x: number; y: number } | undefined;
    if (!target) return { dispose() {} };

    const onDown = (event: Event) => {
      const e = event as MouseEvent;
      const source = mouseSource(e.button);
      if (!host.isBound(source)) return;
      if (held.has(source)) return;
      held.add(source);
      host.press(source);
      e.preventDefault();
    };

    // Release listens on the window: a button let go outside the canvas is still a release.
    const onUp = (event: Event) => {
      const e = event as MouseEvent;
      const source = mouseSource(e.button);
      if (!held.delete(source)) return;
      host.release(source);
    };

    const onMove = (event: Event) => {
      const e = event as MouseEvent;
      host.addPointerDelta(e.movementX ?? 0, e.movementY ?? 0);
    };

    // Position is kept in client coordinates and measured against the target only when the core
    // asks, so a target that scrolls or resizes stays right and a game that never aims never
    // measures. Touch is left out: the compatibility events after a tap would take over the aim.
    const pointerDoc = options.target?.ownerDocument ?? doc;
    const pointerView = pointerDoc?.defaultView ?? undefined;

    const onPosition = (event: Event) => {
      const e = event as PointerEvent;
      if (e.pointerType !== "mouse" && e.pointerType !== "pen") return;
      client = { x: e.clientX, y: e.clientY };
      if (!pointerDoc?.pointerLockElement) host.pointerMoved?.();
    };

    const onOut = (event: Event) => {
      if ((event as MouseEvent).relatedTarget === null) client = undefined;
    };

    function measure() {
      if (!client || pointerDoc?.pointerLockElement) return undefined;
      const rect = options.target
        ? options.target.getBoundingClientRect()
        : { left: 0, top: 0, width: pointerView?.innerWidth ?? 0, height: pointerView?.innerHeight ?? 0 };
      const x = client.x - rect.left;
      const y = client.y - rect.top;
      const inside = x >= 0 && y >= 0 && x < rect.width && y < rect.height;
      return inside ? { x, y, width: rect.width, height: rect.height } : undefined;
    }
    host.trackPointer?.(measure);

    const onContextMenu = (event: Event) => {
      if (host.isBound(mouseSource(2))) event.preventDefault();
    };

    const onLost = () => {
      if (held.size > 0) host.cancel([...held], false);
      held.clear();
      host.cancel([], false);
      client = undefined;
    };

    const onVisibility = () => {
      if (doc?.visibilityState === "hidden") onLost();
    };

    target.addEventListener("mousedown", onDown);
    target.addEventListener("mousemove", onMove);
    target.addEventListener("contextmenu", onContextMenu);
    (view ?? target).addEventListener("mouseup", onUp);
    (pointerView ?? target).addEventListener("pointermove", onPosition);
    pointerDoc?.addEventListener("mouseout", onOut);
    view?.addEventListener("blur", onLost);
    doc?.addEventListener("visibilitychange", onVisibility);

    return {
      dispose() {
        onLost();
        target.removeEventListener("mousedown", onDown);
        target.removeEventListener("mousemove", onMove);
        target.removeEventListener("contextmenu", onContextMenu);
        (view ?? target).removeEventListener("mouseup", onUp);
        (pointerView ?? target).removeEventListener("pointermove", onPosition);
        pointerDoc?.removeEventListener("mouseout", onOut);
        view?.removeEventListener("blur", onLost);
        doc?.removeEventListener("visibilitychange", onVisibility);
      },
    };
  };
}
