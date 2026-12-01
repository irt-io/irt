// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { IrtError } from "../client.js";
import { FakeClient, part, settle, stubDialog } from "./fakes.js";
import { NetworkIndicator, signalBars } from "./network.js";

function mount(): NetworkIndicator {
  const el = document.createElement("irt-network");
  document.body.append(el);
  return el;
}

const lit = (el: Element) => el.shadowRoot!.querySelectorAll('[part~="lit"]').length;

beforeAll(stubDialog);
afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("<irt-network>", () => {
  it("draws bars from the round trip", () => {
    expect([79, 80, 149, 150, 249, 250, 900].map(signalBars)).toEqual([4, 3, 3, 2, 2, 1, 1]);
  });

  it("shows the bars and round trip, and none while reconnecting", async () => {
    const el = mount();
    const client = new FakeClient();
    client.rtt = 120;
    el.client = client.asClient();
    await settle();
    expect(lit(el)).toBe(0);
    expect(part(el, "indicator").getAttribute("aria-label")).toBe("Reconnecting");
    client.open();
    await settle();
    expect(lit(el)).toBe(3);
    expect(part(el, "indicator").dataset.signal).toBe("3");
    expect(part(el, "indicator").getAttribute("aria-label")).toBe("Connection 3 of 4");
    expect(part(el, "rtt-short").textContent).toBe("120 ms");
    client.drop();
    await settle();
    expect(lit(el)).toBe(0);
    client.closed();
    await settle();
    expect(part(el, "rtt-short").textContent).toBe("");
  });

  it("opens its details in a popover, with the transport, jitter and traffic per second", async () => {
    vi.useFakeTimers();
    const el = mount();
    const client = new FakeClient();
    client.rtt = 40;
    client.jitter = 3.4;
    client.transportKind = "webtransport";
    client.open();
    el.client = client.asClient();
    client.stats.bytesIn = 4000;
    client.stats.bytesOut = 1500;
    await vi.advanceTimersByTimeAsync(1000);
    part(el, "indicator").click();
    expect(part(el, "details").dataset.popoverOpen).toBe("");
    expect(part(el, "transport").textContent).toBe("WebTransport");
    expect(part(el, "rtt").textContent).toBe("40 ms");
    expect(part(el, "jitter").textContent).toBe("3 ms");
    expect(part(el, "in").textContent).toBe("4 kB/s");
    expect(part(el, "out").textContent).toBe("1.5 kB/s");
    expect(el.shadowRoot!.querySelector('[part~="details"] [part~="link"]')).not.toBeNull();
    part(el, "close").click();
    expect(part(el, "details").dataset.popoverOpen).toBeUndefined();
  });

  it("opens its details beside the indicator, inside the window", () => {
    const el = mount();
    const rect = (left: number, top: number, width: number, height: number) => () => ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
    const details = part(el, "details");
    details.getBoundingClientRect = rect(0, 0, 200, 150);
    const toggle = () => details.dispatchEvent(Object.assign(new Event("toggle"), { newState: "open" }));
    part(el, "indicator").getBoundingClientRect = rect(900, 10, 60, 32);
    toggle();
    expect([details.style.top, details.style.left]).toEqual(["46px", "760px"]);
    part(el, "indicator").getBoundingClientRect = rect(4, innerHeight - 40, 60, 32);
    toggle();
    expect([details.style.top, details.style.left]).toEqual([`${innerHeight - 194}px`, "8px"]);
  });

  it("closes its details when the indicator is clicked again", () => {
    const el = mount();
    part(el, "indicator").click();
    expect(part(el, "details").dataset.popoverOpen).toBe("");
    part(el, "indicator").click();
    expect(part(el, "details").dataset.popoverOpen).toBeUndefined();
  });

  it("stops following its client while out of the page, and catches up when back", async () => {
    const el = mount();
    const client = new FakeClient();
    client.open();
    el.client = client.asClient();
    await settle();
    el.remove();
    expect(client.listenerCount()).toBe(0);
    client.drop();
    client.rtt = 40;
        client.reopen();
    document.body.append(el);
    expect(client.listenerCount()).toBe(4);
    await settle();
    expect(part(el, "rtt-short").textContent).toBe("40 ms");
  });

  it("takes labels and formats numbers in the page's language", async () => {
    document.documentElement.lang = "de";
    const el = mount();
    el.labels = { rtt: "Umlaufzeit", kinds: { websocket: "WebSocket (TCP)" } };
    const client = new FakeClient();
    client.rtt = 1234;
    client.open();
    el.client = client.asClient();
    await settle();
    expect(part(el, "transport").textContent).toBe("WebSocket (TCP)");
    expect(el.shadowRoot!.querySelector("dt:nth-of-type(2)")!.textContent).toBe("Umlaufzeit");
    expect(part(el, "rtt").textContent).toBe("1.234 ms");
    document.documentElement.lang = "";
  });
});
