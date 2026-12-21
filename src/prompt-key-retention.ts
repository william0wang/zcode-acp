const KEYS_PER_SESSION = 200;

// JSON objects enumerate array-index names first, in numeric order. The other
// names (including "07") already round-trip in the order they were accepted.
function isArrayIndex(key: string): boolean {
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < 2 ** 32 - 1 && String(n) === key;
}

// No name is reserved. A real answer at the hint's name moves it on the next write.
function hintName(keys: Map<string, unknown>): string {
  let name = "$order";
  while (keys.has(name)) name += "$";
  return name;
}

/** Legacy files and invalid hints fall back to the store's enumeration order. */
export function readPromptKeys<T>(
  raw: object,
  isAnswer: (value: unknown) => value is T,
): Map<string, T> {
  const keys = new Map<string, T>();
  for (const [key, value] of Object.entries(raw)) {
    if (isAnswer(value)) keys.set(key, value);
  }
  if (keys.size > KEYS_PER_SESSION) return keys;
  const name = hintName(keys);
  if (!Object.hasOwn(raw, name)) return keys;
  const hint = (raw as Record<string, unknown>)[name];
  if (!hint || typeof hint !== "object" || Array.isArray(hint)) return keys;

  const order = [...keys.keys()].filter((key) => !isArrayIndex(key));
  const slots = Object.entries(hint);
  if (slots.length + order.length !== keys.size) return keys;
  // The hint's own indices enumerate in ascending order, so each insertion
  // restores one numeric key at its final position among the ordinary keys.
  for (const [slot, key] of slots) {
    if (
      !isArrayIndex(slot) ||
      Number(slot) > order.length ||
      typeof key !== "string" ||
      !isArrayIndex(key) ||
      !keys.has(key)
    ) {
      return keys;
    }
    order.splice(Number(slot), 0, key);
  }
  if (new Set(order).size !== keys.size) return keys;
  return new Map(order.map((key) => [key, keys.get(key)!]));
}

export function retainPromptKey<T>(keys: Map<string, T>, key: string, answer: T): void {
  keys.set(key, answer);
  for (const oldest of keys.keys()) {
    if (keys.size <= KEYS_PER_SESSION) break;
    keys.delete(oldest);
  }
}

export function serializePromptKeys<T>(table: Record<string, Map<string, T>>): string {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [scope, keys] of Object.entries(table)) {
    const answers: Record<string, unknown> = Object.fromEntries(keys);
    out[scope] = answers;
    // An untouched legacy scope needs no hint until a write changes its order.
    const order = [...keys.keys()];
    if (Object.keys(answers).every((key, i) => key === order[i])) continue;

    // A slot -> key object is neither a message id nor a Relay response, so
    // old readers skip it and still find every answer under its original key.
    const slots: Record<number, string> = {};
    for (const [slot, key] of order.entries()) {
      if (isArrayIndex(key)) slots[slot] = key;
    }
    answers[hintName(keys)] = slots;
  }
  return JSON.stringify(out, null, 2);
}
