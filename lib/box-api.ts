import { forbidInTest } from "./test-mode";

// Runner only. The slice of Upstash Box's REST API the factory uses, over fetch: no SDK, so nothing here
// loads at import time and a regression hands in a fake `fetch`. The API is the one @upstash/box 0.8.x
// calls (/v2/box); Upstash documents the SDK, not the wire format, so BOX_SDK_PIN names what it was read from.

export const BOX_SDK_PIN = "@upstash/box 0.8.4";
export const BOX_BASE_URL = "https://us-east-1.box.upstash.com";

/** Every box the factory makes carries this label, so a reaper can tell its boxes from anyone else's. */
export const BOX_LABEL = "projecthub-factory";

export type BoxInfo = { id: string; status: string; labels: string[]; createdAtMs: number | null };

export type BoxSpec = {
  labels: string[];
  size?: "small" | "medium" | "large";
  runtime?: string;
  /** Environment variables of the box. Visible to anyone who can open the box, so only the subscription token goes here. */
  env?: Record<string, string>;
};

export type BoxExecResult = { output: string; error: string; exitCode: number };

export class BoxApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type BoxApi = {
  /** Creates a box and waits until it can run commands. */
  create(spec: BoxSpec): Promise<BoxInfo>;
  /** Null when the box does not exist. */
  get(id: string): Promise<BoxInfo | null>;
  /** The boxes carrying `label`. */
  list(label: string): Promise<BoxInfo[]>;
  exec(id: string, argv: string[], timeoutMs?: number): Promise<BoxExecResult>;
  /** Writes a file at an absolute path, creating its parent directories. */
  writeFile(id: string, path: string, content: string): Promise<void>;
  /** Null when the file does not exist. */
  readFile(id: string, path: string): Promise<string | null>;
  /** Deletes the box; one already gone counts as deleted. */
  delete(id: string): Promise<void>;
};

export type BoxApiOptions = {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** How long create waits for the box to leave "creating". */
  createTimeoutMs?: number;
  /** Pause between polls of a box that is still being created. */
  pollMs?: number;
};

type RawBox = { id: string; status?: string; labels?: string[] | null; created_at?: number };

const toInfo = (raw: RawBox): BoxInfo => ({
  id: raw.id,
  status: raw.status ?? "unknown",
  labels: raw.labels ?? [],
  // Unix seconds or milliseconds: a value this small cannot be milliseconds since 1970.
  createdAtMs: typeof raw.created_at === "number" ? (raw.created_at < 1e11 ? raw.created_at * 1000 : raw.created_at) : null,
});

export function boxApi({ apiKey, baseUrl = BOX_BASE_URL, fetch: fetcher, createTimeoutMs = 120_000, pollMs = 1000 }: BoxApiOptions): BoxApi {
  const base = baseUrl.replace(/\/$/, "");
  const send: typeof fetch = fetcher ?? ((input, init) => (forbidInTest("Upstash Box"), fetch(input, init)));

  async function request(method: string, path: string, body?: unknown, timeoutMs?: number) {
    const response = await send(`${base}${path}`, {
      method,
      headers: { "X-Box-Api-Key": apiKey, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(timeoutMs !== undefined && { signal: AbortSignal.timeout(timeoutMs) }),
    });
    const text = await response.text();
    if (!response.ok) throw new BoxApiError(`${method} ${path} answered ${response.status}: ${text.slice(0, 200)}`, response.status);
    return text ? (JSON.parse(text) as unknown) : undefined;
  }

  const notFound = (error: unknown) => error instanceof BoxApiError && error.status === 404;

  const get = async (id: string) => {
    try {
      return toInfo((await request("GET", `/v2/box/${encodeURIComponent(id)}`)) as RawBox);
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  };

  return {
    async create({ labels, size, runtime = "node", env }) {
      const created = toInfo((await request("POST", "/v2/box", { labels, runtime, ...(size && { size }), ...(env && Object.keys(env).length > 0 && { env_vars: env }) })) as RawBox);
      const deadline = Date.now() + createTimeoutMs;
      let box = created;
      while (box.status === "creating") {
        if (Date.now() > deadline) throw new Error(`Box ${created.id} did not leave "creating" within ${createTimeoutMs / 1000} s`);
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        box = (await get(created.id)) ?? box;
      }
      if (box.status === "error") throw new Error(`Box ${created.id} failed to start`);
      return box;
    },
    get,
    async list(label) {
      const raw = (await request("GET", `/v2/box?label=${encodeURIComponent(label)}`)) as RawBox[] | { boxes?: RawBox[] | null } | undefined;
      return (Array.isArray(raw) ? raw : (raw?.boxes ?? [])).map(toInfo);
    },
    async exec(id, argv, timeoutMs) {
      const raw = (await request("POST", `/v2/box/${encodeURIComponent(id)}/exec`, { command: argv }, timeoutMs)) as { output?: string; error?: string; exit_code?: number };
      return { output: raw.output ?? "", error: raw.error ?? "", exitCode: raw.exit_code ?? 0 };
    },
    async writeFile(id, path, content) {
      await request("POST", `/v2/box/${encodeURIComponent(id)}/files/write`, { path, content });
    },
    async readFile(id, path) {
      try {
        return ((await request("GET", `/v2/box/${encodeURIComponent(id)}/files/read?path=${encodeURIComponent(path)}`)) as { content?: string }).content ?? "";
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async delete(id) {
      try {
        await request("DELETE", `/v2/box/${encodeURIComponent(id)}`);
      } catch (error) {
        if (!notFound(error)) throw error;
      }
    },
  };
}
