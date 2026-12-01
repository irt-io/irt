// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { IrtError } from "../client.js";
import { FakeClient, part } from "./fakes.js";
import { JoinLoader } from "./join-loader.js";

function mount(client: FakeClient): JoinLoader {
  const el = document.createElement("irt-join-loader");
  el.client = client.asClient();
  document.body.append(el);
  return el;
}

// A page with no language is formatted in the machine's, and "1.4 sec" is "1.4 secs" in en-GB.
document.documentElement.lang = "en-US";

const state = (el: JoinLoader) => [part(el, "frame").dataset.state, part(el, "text").textContent];

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("<irt-join-loader>", () => {
  it("animates while joining, then says how long it took and fades", async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const el = mount(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(state(el)).toEqual(["joining", "Joining…"]);
    client.waking();
    await vi.advanceTimersByTimeAsync(0);
    expect(state(el)).toEqual(["joining", "Starting the room…"]);
    client.joinTime = { ms: 1420, started: true };
    client.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(state(el)).toEqual(["joined", "Room started in 1.4 sec"]);
    expect(part(el, "text").getAttribute("role")).toBe("status");
    await vi.advanceTimersByTimeAsync(3000);
    expect(state(el)[0]).toBe("faded");
  });

  it("says joined after a reconnect, in milliseconds under a second", async () => {
    const client = new FakeClient();
    client.joinTime = { ms: 2000, started: false };
    client.open();
    const el = mount(client);
    client.drop();
    await vi.waitFor(() => expect(state(el)).toEqual(["joining", "Reconnecting…"]));
        client.joinTime = { ms: 180, started: false };
    client.reopen();
    await vi.waitFor(() => expect(state(el)).toEqual(["joined", "Joined in 180 ms"]));
  });

  it("goes away when the client fails, rather than spinning on", async () => {
    const client = new FakeClient();
    const el = mount(client);
    el.labels = { connecting: "Connexion…" };
    await vi.waitFor(() => expect(state(el)).toEqual(["joining", "Connexion…"]));
    client.fail(new IrtError(4002, "no such room"));
    await vi.waitFor(() => expect(state(el)[0]).toBe("idle"));
  });
});
