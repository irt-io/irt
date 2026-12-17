// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomClient } from "../client.js";
import type { Drift } from "../drift.js";
import { DriftPanel } from "../dev.js";
import { part } from "./fakes.js";

const matched: Drift = { rate: 0, average: 0, peak: 0, last: 0, fields: [], verdict: "matched" };

function fakePrediction(drift: Drift, entity?: { id: number; kind: { name: string } }, mispredictions = 0, stepperStatus?: string) {
  return { drift, entity, mispredictions, stepperStatus };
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

  it("shows the stepper's status line under a prediction that has one", async () => {
    vi.useFakeTimers();
    const el = mount([fakePrediction(matched, { id: 1, kind: { name: "car" } }, 0, "contacts: fast (auto switched: over time budget)"), fakePrediction(matched)]);
    await vi.advanceTimersByTimeAsync(0);
    const [a, b] = rows(el);
    expect(a!.querySelector('[part~="stepper"]')!.textContent).toBe("contacts: fast (auto switched: over time budget)");
    expect(b!.querySelector('[part~="stepper"]')).toBeNull();
  });

  it("shows a line on each prediction's bubble", async () => {
    vi.useFakeTimers();
    const p = { ...fakePrediction(matched, { id: 1, kind: { name: "hero" } }), bubbleDrift: { ...matched, rate: 0.25, peak: 0.08, verdict: "diverging", members: 3, membersPeak: 5 } };
    const el = mount([p]);
    await vi.advanceTimersByTimeAsync(0);
    const line = rows(el)[0]!.querySelector<HTMLElement>('[part~="bubble"]')!;
    expect(line.textContent).toBe("Bubble: 3 members (peak 5), Diverging, 25% moved, peak 0.08");
    expect(line.dataset.verdict).toBe("diverging");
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
