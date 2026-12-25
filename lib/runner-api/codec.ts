// JSON that keeps dates and bytes, so a row reads the same on the runner as where it was queried.

type Tagged = { $date: string } | { $bytes: string } | { $object: unknown };

const TAGS = ["$date", "$bytes", "$object"];
const isTagged = (value: object) => {
  const keys = Object.keys(value);
  return keys.length === 1 && TAGS.includes(keys[0]!);
};

function pack(value: unknown): unknown {
  if (value instanceof Date) return { $date: value.toISOString() } satisfies Tagged;
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("base64") } satisfies Tagged;
  if (Array.isArray(value)) return value.map(pack);
  if (value === null || typeof value !== "object") return value;
  const packed = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pack(v)]));
  // Stored JSON that happens to look like a tag stays what it is.
  return isTagged(value) ? ({ $object: packed } satisfies Tagged) : packed;
}

function unpack(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unpack);
  if (value === null || typeof value !== "object") return value;
  if (isTagged(value)) {
    const tagged = value as Tagged;
    if ("$date" in tagged) return new Date(tagged.$date);
    if ("$bytes" in tagged) return new Uint8Array(Buffer.from(tagged.$bytes, "base64"));
    return entries(tagged.$object as object);
  }
  return entries(value);
}

// fromEntries defines each key as its own, so a `__proto__` in the text never becomes a prototype.
const entries = (value: object) => Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unpack(v)]));

export const encode = (value: unknown) => JSON.stringify(pack(value) ?? null);
export const decode = (text: string): unknown => unpack(JSON.parse(text));
