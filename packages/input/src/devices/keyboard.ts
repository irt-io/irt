import { keySource } from "../bindings.js";
import type { DeviceFactory } from "../core.js";

export interface KeyboardOptions {
  /**
   * Element that owns gameplay keyboard input. Make it focusable (`tabindex="0"`); events are only
   * read while it, or something inside it, has focus. Defaults to the whole document.
   */
  target?: HTMLElement | null;
  /** Document to listen on when no target is given. Defaults to `globalThis.document`. */
  document?: Document;
}

/** Text fields and editors keep their keystrokes; gameplay never reads them. */
function isEditable(node: EventTarget | null): boolean {
  const element = node as HTMLElement | null;
  if (!element || typeof element.tagName !== "string") return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function keyboardDevice(options: KeyboardOptions = {}): DeviceFactory {
  return (host) => {
    const doc = options.document ?? (globalThis as { document?: Document }).document;
    const target: EventTarget | undefined = options.target ?? doc;
    const view = doc?.defaultView ?? undefined;
    const held = new Set<string>();
    if (!target) return { dispose() {} };

    const onKeyDown = (event: Event) => {
      const e = event as KeyboardEvent;
      if (isEditable(e.target)) return;
      const source = keySource(e.code);
      if (!host.isBound(source)) return;
      // Auto-repeat is the same press continuing. It never produces a new edge.
      if (e.repeat || held.has(source)) {
        e.preventDefault();
        return;
      }
      held.add(source);
      host.press(source);
      e.preventDefault();
    };

    const onKeyUp = (event: Event) => {
      const e = event as KeyboardEvent;
      const source = keySource(e.code);
      if (!held.delete(source)) return;
      host.release(source);
      if (host.isBound(source)) e.preventDefault();
    };

    /**
     * Focus loss stops key events reaching us, so held keys are cancel-released and forgotten.
     * The browser's `repeat` flag is what keeps a key held across the gap from re-triggering: a
     * genuinely still-held key only produces repeats, which are ignored.
     */
    const onLost = () => {
      if (held.size === 0) return;
      host.cancel([...held], false);
      held.clear();
    };

    const onVisibility = () => {
      if (doc?.visibilityState === "hidden") onLost();
    };

    target.addEventListener("keydown", onKeyDown);
    target.addEventListener("keyup", onKeyUp);
    view?.addEventListener("blur", onLost);
    if (options.target) options.target.addEventListener("blur", onLost);
    doc?.addEventListener("visibilitychange", onVisibility);

    return {
      dispose() {
        onLost();
        target.removeEventListener("keydown", onKeyDown);
        target.removeEventListener("keyup", onKeyUp);
        view?.removeEventListener("blur", onLost);
        if (options.target) options.target.removeEventListener("blur", onLost);
        doc?.removeEventListener("visibilitychange", onVisibility);
      },
    };
  };
}
