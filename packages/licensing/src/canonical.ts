/**
 * Deterministic canonical JSON: recursively sorted object keys, no whitespace, integers only.
 * The licence signature is computed over these bytes (PLAN §14.4), and the Rust verifier
 * (`apps/desktop/src-tauri/src/licence.rs`) must produce byte-identical output, so keep this
 * function and its golden vectors in step with it. (`@dawa/core` has the same function for the
 * op hash chain; `@dawa/core` depends on this package, so it is repeated here, and a test in core
 * asserts the two agree.)
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isSafeInteger(value as number)) {
      throw new TypeError(`Licence JSON allows only safe integers, got: ${String(value)}`);
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => {
        if (item === undefined) throw new TypeError('Cannot canonicalize undefined inside array');
        return canonicalJson(item);
      })
      .join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  throw new TypeError(`Cannot canonicalize value of type ${t}`);
}
