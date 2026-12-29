import "./test-guard";
import assert from "node:assert/strict";
import { machineProblems } from "../components/panel/machine-problems";
import { ONLINE_WINDOW_MS, UNINSTALL_WINDOW_MS } from "../lib/machine";

const NOW = Date.UTC(2026, 0, 1);
const repo = (name: string) => ({ path: `/home/ann/${name}`, origin: `acme/${name}` });
const project = (name: string) => ({ id: name, title: name, path: `/home/ann/${name}` });
const t3 = { up: true, version: "0.1.17", environmentId: null };
const disk = (freeBytes: number) => ({ cpu: "unknown", memory: "unknown", capacity: "unknown", disk: { freeBytes, totalBytes: 100 } });
const inventory = { runnerSha: "abc", t3, connect: "linked", projects: { source: "sqlite", items: [project("web")] }, repos: [repo("web")] };
const healthy = { last_seen_at: new Date(NOW - 1000), heartbeat: disk(50) as unknown, inventory: inventory as unknown, uninstall_asked_at: null as Date | null, uninstalled_at: null as Date | null };
const labels = (change: Partial<typeof healthy> = {}, keyed = true) => machineProblems({ ...healthy, ...change }, keyed, NOW).map((p) => p.label);

assert.deepEqual(labels(), [], "a healthy machine has no problem");
assert.deepEqual(labels({}, false), ["No key"]);
assert.deepEqual(labels({ inventory: { ...inventory, t3: { ...t3, up: false } } }), ["T3 down"]);
assert.deepEqual(labels({ heartbeat: disk(9) }), ["Disk low"]);
assert.deepEqual(labels({ heartbeat: disk(10) }), [], "a tenth free is enough");

const missing = (...names: string[]) => ({ ...inventory, repos: [repo("web"), ...names.map(repo)] });
assert.equal(machineProblems({ ...healthy, inventory: missing("api") }, true, NOW)[0]?.title, "acme/api isn't in T3");
assert.equal(machineProblems({ ...healthy, inventory: missing("api", "app") }, true, NOW)[0]?.title, "2 repositories aren't in T3");
assert.deepEqual(labels({ inventory: { ...missing("api"), projects: { source: "unknown" } } }), [], "nothing is missing from projects nobody could read");
assert.deepEqual(labels({ inventory: { ...inventory, t3: "unknown" }, heartbeat: {} }), [], "what the runner could not read is no problem");
assert.deepEqual(labels({ inventory: null }), [], "a runner that has not reported its inventory yet");

const broken = { heartbeat: disk(1), inventory: { ...missing("api"), t3: { ...t3, up: false } } };
assert.deepEqual(labels(broken, false), ["No key", "T3 down", "Not in T3", "Disk low"], "the worst comes first");
assert.deepEqual(labels({ ...broken, last_seen_at: new Date(NOW - ONLINE_WINDOW_MS) }), ["T3 down", "Not in T3", "Disk low"], "online to the end of the window");
assert.deepEqual(labels({ ...broken, last_seen_at: new Date(NOW - ONLINE_WINDOW_MS - 1) }), ["Offline"], "offline, its old numbers say nothing");
assert.deepEqual(labels({ ...broken, last_seen_at: new Date(0) }), ["Not started"], "a machine that never reported in is not merely offline");
assert.deepEqual(labels({ last_seen_at: new Date(0) }, false), ["No key", "Not started"]);

const askedAgo = (ms: number) => ({ uninstall_asked_at: new Date(NOW - ms) });
assert.deepEqual(labels(askedAgo(UNINSTALL_WINDOW_MS)), [], "its runner may still answer");
assert.deepEqual(labels(askedAgo(UNINSTALL_WINDOW_MS + 1)), ["Still installed"]);
assert.deepEqual(labels({ ...askedAgo(UNINSTALL_WINDOW_MS + 1), last_seen_at: new Date(NOW - ONLINE_WINDOW_MS - 1) }), ["Offline"], "it may have been uninstalled there since");
assert.deepEqual(labels(askedAgo(86_400_000)), [], "an order from yesterday is old news");
const gone = { last_seen_at: new Date(NOW - ONLINE_WINDOW_MS - 1), uninstalled_at: new Date(NOW - ONLINE_WINDOW_MS) };
assert.deepEqual(labels(gone, false), [], "a machine uninstalled on purpose has no problem");
assert.deepEqual(labels({ ...gone, last_seen_at: new Date(NOW) }, false), ["No key"], "one that reports in again is back");

console.log("machine-problems regressions passed");
