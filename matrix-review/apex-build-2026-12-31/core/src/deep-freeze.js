/**
 * Deep clone + deep freeze for plain domain data.
 *
 * Domain objects (quotes, decision state, holds) must be immutable all the
 * way down: a shallow freeze lets a caller mutate `quote.lines[0].ratePence`
 * after creation while the stored total/completeness stay stale (Matrix D3).
 * Cloning first means freezing never freezes the caller's own objects.
 */

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function deepClone(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const copy = [];
    seen.set(value, copy);
    for (const item of value) copy.push(deepClone(item, seen));
    return copy;
  }
  if (isPlainObject(value)) {
    const copy = {};
    seen.set(value, copy);
    for (const [key, item] of Object.entries(value)) {
      copy[key] = deepClone(item, seen);
    }
    return copy;
  }
  // Non-plain objects (Date, class instances) are not domain data here;
  // return them untouched rather than freezing the caller's object.
  return value;
}

export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value) || isPlainObject(value)) {
    for (const item of Object.values(value)) deepFreeze(item, seen);
    Object.freeze(value);
  }
  return value;
}

/** Clone plain data, then freeze the clone deeply. Input is never mutated. */
export function frozenClone(value) {
  return deepFreeze(deepClone(value));
}
