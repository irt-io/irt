// The fixture game's page, which the tests bundle into web/main.js. It connects to the room
// ?room names. With ?menu it waits for a name and a click before it connects, as a game with a
// menu does; with ?hop it moves on to the same room's URL without ?hop; with ?dev it adds the
// dev panel.
import { connect, expose } from "@irtio/client";
import { joinVoice } from "@irtio/client/voice";
import { Crate, Hero, schema } from "./src/schema.js";

const params = new URLSearchParams(location.search);
// Every trusted key event, so the tests can see that each key pressed is released.
const keyLog: string[] = ((window as { keyLog?: string[] }).keyLog = []);
addEventListener("keydown", (e) => e.isTrusted && keyLog.push(`d${e.key}${e.repeat ? "*" : ""}`));
addEventListener("keyup", (e) => e.isTrusted && keyLog.push(`u${e.key}`));

const canvas = document.querySelector("canvas")!;
const draw = canvas.getContext("2d")!;
const swatch = document.querySelector<HTMLElement>("#swatch")!;

// As a page that sends the player on to another URL before it connects.
if (params.has("hop")) {
  setTimeout(() => (location.href = `${location.pathname}?room=${params.get("room")}`), 300);
  await new Promise(() => {});
}

if (params.has("menu")) {
  const menu = document.createElement("div");
  menu.id = "menu";
  menu.innerHTML = '<input id="name"><button id="play">Play</button>';
  document.body.append(menu);
  await new Promise<void>((done) => menu.querySelector("#play")!.addEventListener("click", () => done()));
  (window as { playerName?: string }).playerName = menu.querySelector<HTMLInputElement>("#name")!.value;
  menu.remove();
}

// irt dev serves the page beside the project's rooms, so the room URL is on the page's own origin.
const room = await connect(new URL(`/playtest-fixture/${params.get("room") ?? "main"}`, location.href).href, { schema });
expose("swatch", swatch);
// With ?voice it joins voice chat, and with ?mic it turns the microphone on as well.
if (params.has("voice")) {
  const voice = joinVoice(room);
  expose("voice", voice);
  if (params.has("mic")) void voice.enableMic().catch(() => {});
}

// With ?dev it adds the dev panel, with a control and a button.
if (params.has("dev")) {
  const dev = (await import("@irtio/client/dev")).devPanel();
  dev.client = room;
  dev.slider("Speed", { min: 0, max: 10, value: 2 });
  dev.menu("Cheats").button("Turn the swatch red", { text: "Paint", onClick: () => void (swatch.style.background = "rgb(255, 0, 0)") });
}

const moves: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const held = new Set<string>();
addEventListener("keydown", (e) => {
  if (!e.isTrusted) return;
  if (moves[e.key]) held.add(e.key);
  if (e.key === "t") void room.calls.toggle();
  if (e.key === "c") swatch.style.background = swatch.style.background === "rgb(255, 0, 0)" ? "rgb(0, 0, 255)" : "rgb(255, 0, 0)";
});
addEventListener("keyup", (e) => held.delete(e.key));
setInterval(() => {
  for (const k of held) void room.calls.move({ dx: moves[k]![0], dy: moves[k]![1] }).catch(() => {});
}, 50);

function frame() {
  draw.fillStyle = "#202020";
  draw.fillRect(0, 0, canvas.width, canvas.height);
  for (const c of room.entities.all(Crate)) {
    draw.fillStyle = c.open ? "#8f8" : "#a63";
    draw.fillRect(c.x - 15, c.y - 15, 30, 30);
  }
  for (const h of room.entities.all(Hero)) {
    draw.fillStyle = h.owner === room.player ? "#fff" : "#f80";
    draw.fillRect(h.x - 8, h.y - 8, 16, 16);
  }
  requestAnimationFrame(frame);
}
frame();
