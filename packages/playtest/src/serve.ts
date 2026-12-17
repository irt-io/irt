import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, serveWakes } from "./mcp.js";
import { MAX_WAIT, type Runner } from "./runner.js";

/** Where `serve` writes its address under the project's root, for `call` to find. */
export const SERVE_FILE = join(".irt", "playtest", "serve.json");
/** Where `call` saves screenshots, under the project's root. */
export const SHOTS_DIR = join(".irt", "playtest", "screenshots");
/** How long `call` waits for a tool; the longest, play_do and play_listen, return within MAX_WAIT. */
const CALL_TIMEOUT = MAX_WAIT + 60_000;

/** A tool's result as `call` gives it: the tool's JSON, with the paths of its screenshots. */
export interface CallOutput {
  result: Record<string, unknown>;
  isError: boolean;
}

/**
 * Serves the play tools over HTTP on 127.0.0.1, at `port` or any free port, until `signal` aborts,
 * then closes Chromium. A random token in every path keeps a page in a browser on the same machine
 * from calling them. Writes the address to `SERVE_FILE` under `root`, removed on closing, and
 * resolves with it once serving.
 */
export async function serveHttp(runner: Runner, root: string, port: number, signal: AbortSignal): Promise<{ url: string; closed: Promise<void> }> {
  const running = servedFrom(join(root, SERVE_FILE));
  if (running && alive(running.pid)) throw new Error(`irt-playtest serve is already running for this project, as process ${running.pid}; call its tools, or stop it first`);
  const wakes = await serveWakes(runner);
  const server = createServer(runner, wakes.command);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "irt-playtest call", version: "0" });
  await client.connect(clientSide);
  const token = randomBytes(12).toString("hex");

  const http = createHttpServer(async (req, res) => {
    const [, got, what] = (req.url ?? "").split("/");
    const reply = (status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(`${JSON.stringify(body)}\n`);
    if (got !== token) return reply(404, { error: `no such address; use the one in ${SERVE_FILE}` });
    try {
      if (req.method === "GET" && what === "tools") {
        const { tools } = await client.listTools();
        return reply(200, {
          instructions: client.getInstructions(),
          tools: tools.map((t) => ({ name: t.name, description: t.description, arguments: t.inputSchema.properties ?? {} })),
        });
      }
      if (req.method !== "POST" || what !== "call") return reply(404, { error: "POST /<token>/call or GET /<token>/tools" });
      let body = "";
      for await (const chunk of req) body += chunk;
      const got = JSON.parse(body) as { tool?: unknown; arguments?: Record<string, unknown> } | null;
      if (typeof got?.tool !== "string") return reply(400, { error: 'the body is { "tool": name, "arguments": {...} }' });
      reply(200, await client.callTool({ name: got.tool, arguments: got.arguments ?? {} }, undefined, { timeout: CALL_TIMEOUT }));
    } catch (e) {
      reply(400, { error: e instanceof Error ? e.message : String(e) });
    }
  });
  try {
    await new Promise<void>((done, fail) => {
      http.once("error", fail);
      http.listen(port, "127.0.0.1", done);
    });
  } catch (e) {
    await client.close();
    wakes.http.close();
    throw new Error(`can't serve the play tools on port ${port}: ${(e as Error).message}`);
  }
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/${token}`;
  const file = join(root, SERVE_FILE);
  mkdirSync(dirname(file), { recursive: true });
  // Only this user may read the token: it drives a browser that runs code sent to it.
  writeFileSync(file, `${JSON.stringify({ url, pid: process.pid })}\n`, { mode: 0o600 });

  const closed = new Promise<void>((done) => {
    const close = async () => {
      if (servedFrom(file)?.url === url) rmSync(file, { force: true });
      http.closeAllConnections();
      http.close();
      wakes.http.closeAllConnections();
      wakes.http.close();
      await client.close();
      await runner.close();
      await server.close();
      done();
    };
    if (signal.aborted) void close();
    else signal.addEventListener("abort", () => void close(), { once: true });
  });
  return { url, closed };
}

/** What a serve file says, or undefined when there's none or it can't be read. */
function servedFrom(file: string): { url: string; pid: number } | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as { url: string; pid: number };
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The address of the `serve` running for the project at or above `dir`, from its serve file. */
export function findServe(dir: string): { url: string; root: string } {
  for (let at = resolve(dir); ; at = dirname(at)) {
    const file = join(at, SERVE_FILE);
    if (existsSync(file)) {
      const served = servedFrom(file);
      if (served && alive(served.pid)) return { url: served.url, root: at };
      break;
    }
    if (dirname(at) === at) break;
  }
  throw new Error("no irt-playtest serve is running for this directory: start `npx @irtio/playtest serve` in the project's directory first");
}

/** Sends a request to `serve` and parses its JSON answer. */
function send(url: string, method: string, body?: string): Promise<unknown> {
  return new Promise((done, fail) => {
    const req = request(url, { method, headers: body === undefined ? {} : { "content-type": "application/json" } }, (res) => {
      let got = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (got += c));
      res.on("end", () => {
        try {
          done(JSON.parse(got));
        } catch {
          fail(new Error(`what answered at ${new URL(url).host} isn't irt-playtest serve; start it again`));
        }
      });
    });
    req.on("error", (e) => fail(new Error(`irt-playtest serve isn't answering at ${new URL(url).host} (${e.message}); start it again`)));
    req.end(body);
  });
}

/** The tools `serve` offers, with their descriptions and arguments. */
export async function listTools(url: string): Promise<unknown> {
  return await send(`${url}/tools`, "GET");
}

/**
 * Calls a tool on the running `serve`. Screenshots are saved as JPEG files under `dir`, and the
 * result lists their paths as `screenshots`.
 */
export async function callTool(url: string, tool: string, args: Record<string, unknown>, dir: string): Promise<CallOutput> {
  const got = (await send(`${url}/call`, "POST", JSON.stringify({ tool, arguments: args }))) as CallToolResult | { error: string };
  if ("error" in got) return { result: { error: got.error }, isError: true };
  const text = got.content.find((c) => c.type === "text");
  let result: Record<string, unknown>;
  try {
    result = (text ? JSON.parse(text.text) : {}) as Record<string, unknown>;
  } catch {
    // The MCP server's own errors, such as for an unknown tool or arguments its schema refuses, are plain text.
    result = { error: text!.text };
  }
  const images = got.content.filter((c) => c.type === "image");
  if (images.length > 0) {
    mkdirSync(dir, { recursive: true });
    const stamp = Date.now();
    result.screenshots = images.map((image, i) => {
      const path = join(dir, `${stamp}-${i}.jpg`);
      writeFileSync(path, Buffer.from(image.data, "base64"));
      return path;
    });
  }
  return { result, isError: got.isError === true };
}
