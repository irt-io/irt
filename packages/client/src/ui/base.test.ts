// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { frame, IrtElement, open } from "./base.js";
import { stubDialog } from "./fakes.js";

interface GreetingLabels {
  close: string;
  hello: string;
  failed: { a: string; b: string };
}

class Greeting extends IrtElement<GreetingLabels> {
  renders = 0;
  constructor() {
    super("", frame(`<p part="hello" data-label="hello"></p>`), { close: "Close", hello: "Hello", failed: { a: "A", b: "B" } });
    this.renderNow();
  }
  protected render(): void {
    this.renders++;
  }
}
customElements.define("irt-greeting", Greeting);

declare global {
  interface HTMLElementTagNameMap {
    "irt-greeting": Greeting;
  }
}

const part = <T extends Element = HTMLElement>(el: Element, name: string) => el.shadowRoot!.querySelector(`[part~="${name}"]`) as T;
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeAll(stubDialog);
afterEach(() => document.body.replaceChildren());

describe("IrtElement", () => {
  it("renders inline with the irt.io link and no close button", () => {
    const el = document.createElement("irt-greeting");
    document.body.append(el);
    expect(part(el, "hello").textContent).toBe("Hello");
    expect(el.shadowRoot!.querySelector("dialog")).toBeNull();
    expect(part(el, "close").hidden).toBe(true);
    const link = part<HTMLAnchorElement>(el, "link");
    expect([link.href, link.target, link.rel, link.textContent]).toEqual(["https://irt.io/", "_blank", "noopener", "irt.io"]);
  });

  it("merges labels by key, nested groups included, and renders once for several changes", async () => {
    const el = document.createElement("irt-greeting");
    const before = el.renders;
    el.labels = { hello: "Bonjour" };
    el.labels = { hello: "Salut", failed: { a: "Ah" } };
    await settle();
    expect(el.renders).toBe(before + 1);
    expect(el.labels).toEqual({ close: "Close", hello: "Salut", failed: { a: "Ah", b: "B" } });
    expect(part(el, "hello").textContent).toBe("Salut");
  });

  it("with the dialog attribute, shows modally, closes, fires close and gives focus back", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const el = document.createElement("irt-greeting");
    el.setAttribute("dialog", "");
    document.body.append(el);
    const dialog = el.shadowRoot!.querySelector("dialog")!;
    expect(dialog.open).toBe(false);
    expect(dialog.contains(part(el, "frame"))).toBe(true);
    expect(part(el, "close").getAttribute("aria-label")).toBe("Close");
    el.show();
    expect(dialog.open).toBe(true);
    part(el, "close").focus();
    let closes = 0;
    el.addEventListener("close", () => closes++);
    part(el, "close").click();
    expect(dialog.open).toBe(false);
    expect(closes).toBe(1);
    expect(document.activeElement).toBe(opener);
  });

  it("goes back inline when the dialog attribute is removed", () => {
    const el = document.createElement("irt-greeting");
    el.setAttribute("dialog", "");
    el.removeAttribute("dialog");
    expect(el.shadowRoot!.querySelector("dialog")).toBeNull();
    expect(part(el, "frame").parentNode).toBe(el.shadowRoot);
  });

  it("open() appends a dialog with props, shows it and removes it on close", () => {
    const el = open("irt-greeting", { title: "hi" });
    expect(el.parentNode).toBe(document.body);
    expect(el.title).toBe("hi");
    expect(el.shadowRoot!.querySelector("dialog")!.open).toBe(true);
    el.close();
    expect(el.isConnected).toBe(false);
  });
});
