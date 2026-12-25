import { createHash, randomBytes } from "node:crypto";

// The key a machine's runner signs in to the panel with, and what is derived from it. Pure, so the
// runner, the panel and the ingest function share it. Who may issue one is in lib/machine-keys.ts.

const KEY = /^pfm_[\w-]{43}$/;
const REPORT = /^pfr_[0-9a-f]{64}$/;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export const newMachineKey = () => `pfm_${randomBytes(32).toString("base64url")}`;
export const isMachineKey = (text: string) => KEY.test(text);

/**
 * What the machine's hooks, MCP servers and sandboxes post events to ingest with. It can't be turned
 * back into the key, so an agent that reads it can report, but not act as the runner.
 */
export const reportToken = (key: string) => `pfr_${sha256(`report:${key}`)}`;
export const isReportToken = (text: string) => REPORT.test(text);

/** How a key or a report token is stored. Both are long and random, so a plain hash is enough. */
export const hashOf = (secret: string) => sha256(secret);

/** The credential in an Authorization header. */
export const bearer = (headers: Headers) => /^Bearer (\S+)$/.exec(headers.get("authorization") ?? "")?.[1] ?? "";

/** The runner names its machine beside the key, so a config copied to another machine is refused instead of acting as this one. */
export const MACHINE_HEADER = "x-factory-machine";
