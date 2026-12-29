// Tool arguments must be plain JSON objects, never arrays or class instances.
export function record(value: unknown): value is Record<string,unknown> {
  return typeof value==='object' && value!==null && Object.getPrototypeOf(value)===Object.prototype;
}
