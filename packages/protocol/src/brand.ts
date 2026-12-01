/**
 * Makes `instanceof cls` true for instances from any copy of the package that brands its class
 * with the same `key`, such as an error made by the room host's copy of the SDK and checked by
 * the copy a room's bundle holds. A subclass of `cls` keeps the ordinary check.
 */
export function brand(cls: abstract new (...args: never[]) => object, key: string): void {
  const mark = Symbol.for(key);
  Object.defineProperty(cls.prototype, mark, { value: true });
  Object.defineProperty(cls, Symbol.hasInstance, {
    value(this: unknown, v: unknown): boolean {
      if (Function.prototype[Symbol.hasInstance].call(this, v)) return true;
      return this === cls && typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[mark] === true;
    },
  });
}
