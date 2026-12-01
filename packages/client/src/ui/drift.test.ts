// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomClient } from "../client.js";
import type { Drift } from "../drift.js";
import { DriftPanel } from "../dev.js";
import { part } from "./fakes.js";

const matched: Drift = { rate: 0, average: 0, peak: 0, last: 0, fields: [], verdict: "matched" };

function fakePrediction(drift: Drift, entity?: { id: number; kind: { name: string } }, mispredictions = 0) {
  return { drift, entity, mispredictions };
}

function mount(predictions: unknown[]): DriftPanel {
  const el = document.createElement("irt-drift");
  el.client = { predictions: new Set(predictions) } as unknown as RoomClient;
  document.body.append(el);
  return el;
}

const rows = (el: Element) => Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>('[part~="row"]'));

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("<irt-drift>", () => {
  it("shows a row per prediction with its verdict, numbers and what it usually means", async () => {
    vi.useFakeTimers();
    const diverging: Drift = { rate: 0.83, average: 0.12, peak: 0.15, last: 0.15, fields: ["x", "y"], verdict: "diverging" };
    const el = mount([fakePrediction(matched, { id: 7, kind: { name: "runner" } }), fakePrediction(diverging, undefined, 1234)]);
    await vi.advanceTimersByTimeAsync(0);
    const [a, b] = rows(el);
    expect(a!.dataset.verdict).toBe("matched");
    expect(a!.querySelector('[part~="verdict"]')!.textContent).toBe("Matched");
    expect(a!.querySelector('[part~="entity"]')!.textContent).toBe(" runner 7");
    expect(a!.querySelector('[part~="hint"]')).toBeNull();
    expect(b!.dataset.verdict).toBe("diverging");
    expect(b!.querySelector('[part~="entity"]')!.textContent).toBe(" Waiting for the entity");
    expect(b!.querySelector('[part~="rate"]')!.textContent).toBe("83%");
    expect(b!.querySelector('[part~="last"]')!.textContent).toBe("0.15 (x, y)");
    expect(b!.querySelector('[part~="mispredictions"]')!.textContent).toBe("1,234");
    expect(b!.querySelector('[part~="hint"]')!.textContent).toMatch(/stepper and the room disagree/);
  });

  it("says when the client has no predictions", async () => {
    const el = mount([]);
    await Promise.resolve();
    expect(part(el, "none").textContent).toBe("No predictions");
  });

  it("refreshes four times a second while in the page, and stops when removed", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const p = {
      get drift() {
        reads++;
        return matched;
      },
      entity: undefined,
      mispredictions: 0,
    };
    const el = mount([p]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(reads).toBeLessThanOrEqual(5);
    el.remove();
    const before = reads;
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toBe(before);
  });
});
