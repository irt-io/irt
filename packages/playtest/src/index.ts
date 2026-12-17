import type { ClientEntity, Kind, ReadyRoomClient, Schema } from "@irtio/client";

type AnySchema = Schema<any, any, any, any>;

/** The client a schema's page connects: its state, private entity and calls typed. */
type RoomOf<Sc> = Sc extends Schema<infer S, infer P, infer C, any> ? ReadyRoomClient<S, P, C> : never;

type ArgType = "number" | "string" | "boolean";
type ArgValue<T> = T extends "number" | "number?" ? number : T extends "string" | "string?" ? string : boolean;

/** A command's or reflex's arguments: a flat object of types, each optional when followed by `?`. */
export type ArgSpec = Record<string, ArgType | `${ArgType}?`>;

export type Args<A> = A extends ArgSpec ? ArgsOf<A> : Record<string, never>;

type ArgsOf<A extends ArgSpec> = { [K in keyof A as A[K] extends `${string}?` ? never : K]: ArgValue<A[K]> } & {
  [K in keyof A as A[K] extends `${string}?` ? K : never]?: ArgValue<A[K]>;
};

export interface Command<A = ArgSpec, Sc extends AnySchema = AnySchema> {
  /** What the coding agent reads to choose the command. */
  description: string;
  args?: A & ArgSpec;
  run(ctx: PlaytestContext<Sc>, args: Args<A>): unknown;
}

export interface Reflex<A = ArgSpec, Sc extends AnySchema = AnySchema> {
  /** What the coding agent reads to choose the reflex. */
  description: string;
  args?: A & ArgSpec;
  /** Sets the reflex up, with ctx.everyFrame, ctx.on or ctx.watch; it runs until it's turned off. */
  start(ctx: PlaytestContext<Sc>, args: Args<A>): unknown;
}

export interface PlaytestDefinition<
  C extends Record<string, unknown> = Record<string, ArgSpec>,
  R extends Record<string, unknown> = Record<string, ArgSpec>,
  Sc extends AnySchema = AnySchema,
> {
  /** The schema the room and the page use, which types ctx.room; the runner doesn't read it. */
  schema?: Sc;
  /** Takes the page from its first load to a joined room through the game's own menus. */
  join?(ctx: PlaytestContext<Sc>, opts: { name: string }): unknown;
  /** What this player sees, as JSON. */
  describe?(ctx: PlaytestContext<Sc>): unknown;
  /** Labels in CSS pixels, drawn over a screenshot when the coding agent asks for them. */
  labels?(ctx: PlaytestContext<Sc>): { x: number; y: number; text: string }[];
  commands?: { [K in keyof C]: Command<C[K], Sc> };
  reflexes?: { [K in keyof R]: Reflex<R[K], Sc> };
  /** Runs after each join, to subscribe to what the game wants reported with ctx.emit. */
  events?(ctx: PlaytestContext<Sc>): unknown;
  /** Sends `text` in the game's own text chat, which play_say uses while the game isn't on voice. */
  chat?(ctx: PlaytestContext<Sc>, text: string): unknown;
  /** Makes play_say use `chat` even when the game is on voice. */
  chatAlways?: boolean;
}

/** Declares a playtest module, as its default export. */
export function definePlaytest<const C extends Record<string, unknown>, const R extends Record<string, unknown>, Sc extends AnySchema = AnySchema>(
  definition: PlaytestDefinition<C, R, Sc>,
): PlaytestDefinition<C, R, Sc> {
  return definition;
}

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What one entity's field went from and to, in a change ctx.watch reports. */
export interface FieldChange {
  before: unknown;
  after: unknown;
}

export interface WatchChanges {
  entered: { id: number; kind: string; values: Record<string, unknown> }[];
  left: { id: number; kind: string; values: Record<string, unknown> }[];
  changed: { id: number; kind: string; fields: Record<string, FieldChange> }[];
}

export interface WatchOptions {
  /** Milliseconds with nothing changing before onChange is called; 500 by default. */
  settle?: number;
  /** Fields not to count, such as an animation timer. */
  ignore?: string[];
  onChange(changes: WatchChanges): void;
}

export interface ScreenWatchOptions {
  /** In the page's CSS pixels; the whole viewport by default. */
  region?: Region;
  /** Milliseconds between captures, at least 50; 250 by default. */
  every?: number;
  /** Runs on each capture with the one before it; anything truthy is a match. */
  test(now: ImageData, before: ImageData | undefined): unknown;
  onMatch(result: unknown, now: ImageData): void;
  /** Milliseconds with no match after a match before onMatch can run again; 0 by default. */
  settle?: number;
}

export interface Pixels {
  /** The fraction of pixels whose colour differs by more than `threshold` (16 by default) in any channel. */
  changed(a: ImageData, b: ImageData, opts?: { threshold?: number }): number;
  /** Mean luminance, 0 to 1. */
  brightness(image: ImageData): number;
  meanColour(image: ImageData): { r: number; g: number; b: number };
  count(image: ImageData, fn: (r: number, g: number, b: number, a: number) => boolean): number;
}

/** Input through the runner, so the game gets trusted events, as from a person. */
export interface PageInput {
  /** Clicks an element by selector, or a point in CSS pixels. */
  click(target: string | { x: number; y: number }): Promise<void>;
  fill(selector: string, text: string): Promise<void>;
  press(key: string): Promise<void>;
  type(text: string): Promise<void>;
  /** Holds keys down for `ms`; returns early, interrupted, when a reflex's claim takes the input. */
  hold(keys: string | string[], ms: number): Promise<{ interrupted: boolean }>;
  move(x: number, y: number): Promise<void>;
  mouseDown(button?: "left" | "right" | "middle"): Promise<void>;
  mouseUp(button?: "left" | "right" | "middle"): Promise<void>;
}

export interface PlaytestContext<Sc extends AnySchema = AnySchema> {
  /** The page's newest connected RoomClient; undefined until the page has connected. */
  readonly room: RoomOf<Sc>;
  /** Every RoomClient the page has connected that isn't closed, oldest first. */
  readonly rooms: RoomOf<Sc>[];
  /** The page schema's entity kind by name. */
  kind(name: string): Kind<any>;
  /** What the game passed to expose(). */
  readonly exposed: Record<string, unknown>;
  readonly page: PageInput;
  hold(keys: string | string[], ms: number): Promise<{ interrupted: boolean }>;
  /** Runs one of the module's commands inside this code, without replacing the player's command. */
  run(command: string, args?: Record<string, unknown>): Promise<unknown>;
  frame(): Promise<number>;
  wait(ms: number): Promise<void>;
  /** Waits until `test` returns something truthy, checked every frame; throws after `ms`, 10 s by default. */
  until(test: () => unknown, ms?: number): Promise<void>;
  everyFrame(fn: (time: number) => void): void;
  on(event: string, fn: (data: unknown) => void): void;
  /** Takes the player's input while `fn` runs, up to 5 s; false at once when another reflex has it. */
  claim(fn: () => unknown): Promise<boolean>;
  say(text: string, opts?: { gap?: number }): void;
  notify(text: string, data?: unknown, opts?: { look?: boolean; gap?: number }): void;
  watch(select: () => Iterable<ClientEntity>, opts: WatchOptions): void;
  watchScreen(opts: ScreenWatchOptions): void;
  readonly pixels: Pixels;
  emit(name: string, data?: unknown): void;
  /** Reports a line of the game's text chat that player `from` sent, as a speech event. */
  heard(text: string, from: string): void;
  readonly signal: AbortSignal;
}
